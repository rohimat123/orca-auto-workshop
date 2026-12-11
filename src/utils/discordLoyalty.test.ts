import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  INTERACTION_CUSTOM_ID,
  applyLedgerCredit,
  applyLedgerRedeem,
  applyLedgerRefund,
  buildOrderMessageWithButtons,
  buildRemoveItemsMenuResponse,
  calculateBonusPoints,
  calculateDiscountedOrder,
  createEmptyLedger,
  getUserPointsBalance,
  isAuthorizedMechanic,
  parseOrderStateFromMessage,
  verifyDiscordInteractionSignature,
  type DiscordInteractionPayload,
} from './discordLoyalty.js';

test('calculateBonusPoints enforces $2,000 minimum & +100 points per $2,000 step', () => {
  assert.equal(calculateBonusPoints(0), 0);
  assert.equal(calculateBonusPoints(-100), 0);
  assert.equal(calculateBonusPoints(88), 0);
  assert.equal(calculateBonusPoints(1999.99), 0);
  assert.equal(calculateBonusPoints(2000), 100);
  assert.equal(calculateBonusPoints(3000), 100);
  assert.equal(calculateBonusPoints(3315), 100);
  assert.equal(calculateBonusPoints(3999.99), 100);
  assert.equal(calculateBonusPoints(4000), 200);
  assert.equal(calculateBonusPoints(5999.99), 200);
  assert.equal(calculateBonusPoints(6000), 300);
});

test('calculateDiscountedOrder applies $0.50/point discount and $2,000 step bonus', () => {
  const res = calculateDiscountedOrder({
    subtotal: 2100,
    availablePoints: 200,
    requestedPoints: 500, // exceeds available -> clamped to 200 ($100.00 discount)
  });
  assert.equal(res.maxRedeemable, 200);
  assert.equal(res.discountPoints, 200);
  assert.equal(res.discountUsd, 100);
  assert.equal(res.totalPayable, 2000);
  assert.equal(res.bonusPoints, 100);

  // If discount brings net payable below $2,000, bonus drops to 0
  const belowMinAfterDiscount = calculateDiscountedOrder({
    subtotal: 2050,
    availablePoints: 200,
    requestedPoints: 200, // -$100 -> $1,950 payable -> 0 bonus points
  });
  assert.equal(belowMinAfterDiscount.totalPayable, 1950);
  assert.equal(belowMinAfterDiscount.bonusPoints, 0);

  // Discount cannot exceed order subtotal ($200 subtotal / $0.50 = max 400 points)
  const cappedBySubtotal = calculateDiscountedOrder({
    subtotal: 200,
    availablePoints: 500,
    requestedPoints: 500,
  });
  assert.equal(cappedBySubtotal.maxRedeemable, 400);
  assert.equal(cappedBySubtotal.discountPoints, 400);
  assert.equal(cappedBySubtotal.discountUsd, 200);
  assert.equal(cappedBySubtotal.totalPayable, 0);
  assert.equal(cappedBySubtotal.bonusPoints, 0);
});

test('verifyDiscordInteractionSignature validates real Ed25519 signatures and rejects tampering', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
  const rawPubKeyHex = spkiDer.subarray(spkiDer.length - 32).toString('hex');

  const timestamp = '1733800000';
  const rawBody = Buffer.from(JSON.stringify({ type: 1 }), 'utf8');
  const signatureHex = crypto
    .sign(null, Buffer.concat([Buffer.from(timestamp, 'utf8'), rawBody]), privateKey)
    .toString('hex');

  assert.equal(
    verifyDiscordInteractionSignature({
      publicKeyHex: rawPubKeyHex,
      signatureHex,
      timestamp,
      rawBody,
    }),
    true
  );

  // Tampered body must fail
  assert.equal(
    verifyDiscordInteractionSignature({
      publicKeyHex: rawPubKeyHex,
      signatureHex,
      timestamp,
      rawBody: Buffer.from(JSON.stringify({ type: 3 }), 'utf8'),
    }),
    false
  );

  // Wrong timestamp must fail
  assert.equal(
    verifyDiscordInteractionSignature({
      publicKeyHex: rawPubKeyHex,
      signatureHex,
      timestamp: '1733800001',
      rawBody,
    }),
    false
  );

  // Empty/malformed signature must fail
  assert.equal(
    verifyDiscordInteractionSignature({
      publicKeyHex: rawPubKeyHex,
      signatureHex: 'deadbeef',
      timestamp,
      rawBody,
    }),
    false
  );
});

test('isAuthorizedMechanic enforces mechanic role or administrator permission', () => {
  const mechRoleId = '111111111111111111';

  // Authorized via Mechanic role
  assert.equal(
    isAuthorizedMechanic(
      { member: { roles: ['999999999999999999', mechRoleId], permissions: '0' } },
      mechRoleId
    ),
    true
  );

  // Authorized via Server Administrator permission bit (0x8)
  assert.equal(
    isAuthorizedMechanic({ member: { roles: [], permissions: '8' } }, mechRoleId),
    true
  );

  // Regular buyer without Mechanic role or Admin is rejected
  assert.equal(
    isAuthorizedMechanic(
      { member: { roles: ['222222222222222222'], permissions: '2048' } },
      mechRoleId
    ),
    false
  );
});

test('Order embed round-trip, item removal recalculation, and Catatan Belanja exclusion', () => {
  const buyerId = '123456789012345678';
  const roleId = '223456789012345678';
  const mechanicRoleId = '323456789012345678';

  const items = [
    { label: 'Change Color (ID 127)', price: 88 },
    { label: 'Upgrade Alarm', price: 400 },
    { label: '10x Nitro', price: 825 },
    { label: 'Alien Front Bumper', price: 396 },
    { label: 'Alien Rear Bumper', price: 484 },
    { label: 'Alien Side Skirts', price: 198 },
    { label: 'Alien Roof Vent', price: 176 },
    { label: 'Alien Exhaust', price: 374 },
    { label: 'Ahab Wheels', price: 374 },
  ];

  const payload = buildOrderMessageWithButtons({
    orderId: 'ORD-ABCDEF',
    buyerName: 'Emiliano_Manzanedo',
    user: { id: buyerId, username: 'indraprtm19' },
    vehicleLabel: 'Sultan (WAA)',
    items,
    discountPoints: 0,
    roleId,
    mechanicRoleId,
  }) as {
    content: string;
    embeds: NonNullable<DiscordInteractionPayload['message']>['embeds'];
    components: Array<{ components: Array<{ label: string; custom_id: string }> }>;
  };

  // Must NEVER include Catatan Belanja
  assert.equal(JSON.stringify(payload).includes('Catatan Belanja'), false);

  // Must include 3 interactive buttons for @Mechanic with +100 Poin on ACC button ($3,315 -> 100 pts)
  assert.equal(payload.components[0].components.length, 3);
  assert.equal(payload.components[0].components[0].label, 'ACC Selesai (+100 Poin)');
  assert.equal(payload.components[0].components[0].custom_id, INTERACTION_CUSTOM_ID.ACC);
  assert.equal(payload.components[0].components[1].custom_id, INTERACTION_CUSTOM_ID.EDIT);
  assert.equal(payload.components[0].components[2].custom_id, INTERACTION_CUSTOM_ID.CANCEL);

  // Parse state directly back from Discord message embed (stateless across Vercel cold starts)
  const parsed = parseOrderStateFromMessage({
    id: '999888777666555444',
    content: payload.content,
    embeds: payload.embeds,
  });
  assert.ok(parsed);
  assert.equal(parsed.orderId, 'ORD-ABCDEF');
  assert.equal(parsed.buyerId, buyerId);
  assert.equal(parsed.items.length, 9);
  assert.equal(parsed.totalPayable, 3315);
  assert.equal(parsed.bonusPoints, 100);
  assert.equal(parsed.status, 'pending');

  // Build ephemeral item-removal dropdown
  const menuRes = buildRemoveItemsMenuResponse({
    orderMessageId: '999888777666555444',
    order: parsed,
  }) as { type: number; data: { flags: number; components: Array<{ components: Array<{ custom_id: string; options: unknown[] }> }> } };
  assert.equal(menuRes.type, 4);
  assert.equal(menuRes.data.flags, 64);
  assert.equal(
    menuRes.data.components[0].components[0].custom_id,
    'orca_rm:999888777666555444'
  );
  assert.equal(menuRes.data.components[0].components[0].options.length, 9);

  // Simulate removing items to drop below $2,000 -> 0 points
  const smallItems = parsed.items.slice(0, 3); // $88 + $400 + $825 = $1,313
  const updatedPayload = buildOrderMessageWithButtons({
    orderId: parsed.orderId,
    buyerName: parsed.buyerName,
    user: { id: parsed.buyerId, username: parsed.buyerUsername },
    vehicleLabel: parsed.vehicleLabel,
    items: smallItems,
    discountPoints: parsed.discountPoints,
    roleId: parsed.roleId,
    mechanicRoleId: parsed.mechanicRoleId,
    editedById: '444444444444444444',
  }) as {
    content: string;
    embeds: NonNullable<DiscordInteractionPayload['message']>['embeds'];
    components: Array<{ components: Array<{ label: string }> }>;
  };

  assert.equal(updatedPayload.components[0].components[0].label, 'ACC Selesai (0 Poin)');
  const reparsed = parseOrderStateFromMessage({
    id: '999888777666555444',
    content: updatedPayload.content,
    embeds: updatedPayload.embeds,
  });
  assert.ok(reparsed);
  assert.equal(reparsed.totalPayable, 1313);
  assert.equal(reparsed.bonusPoints, 0);
});

test('Ledger enforces idempotent ACC credit, next-order discount redeem, and cancellation refund', () => {
  const buyerId = '123456789012345678';
  const mechId = '555555555555555555';
  let ledger = createEmptyLedger();

  // Order 1 ($4,000) ACC'd by mechanic -> +200 points
  const acc1 = applyLedgerCredit(ledger, {
    orderId: 'ORD-000001',
    buyerId,
    totalPayable: 4000,
    mechanicId: mechId,
  });
  ledger = acc1.ledger;
  assert.equal(acc1.alreadyProcessed, false);
  assert.equal(acc1.creditedPoints, 200);
  assert.equal(getUserPointsBalance(ledger, buyerId), 200);

  // Duplicate ACC click on Order 1 must NOT double-credit!
  const acc1Dup = applyLedgerCredit(ledger, {
    orderId: 'ORD-000001',
    buyerId,
    totalPayable: 4000,
    mechanicId: mechId,
  });
  assert.equal(acc1Dup.alreadyProcessed, true);
  assert.equal(getUserPointsBalance(acc1Dup.ledger, buyerId), 200);

  // Order 2 ($1,000) redeems 150 points ($75.00 discount) -> balance becomes 50
  const red2 = applyLedgerRedeem(ledger, {
    orderId: 'ORD-000002',
    buyerId,
    requestedPoints: 150,
    subtotal: 1000,
  });
  ledger = red2.ledger;
  assert.equal(red2.redeemedPoints, 150);
  assert.equal(getUserPointsBalance(ledger, buyerId), 50);

  // Mechanic cancels Order 2 -> 150 points automatically refunded -> balance back to 200
  const ref2 = applyLedgerRefund(ledger, {
    orderId: 'ORD-000002',
    buyerId,
    refundPoints: 150,
    mechanicId: mechId,
    markCancelled: true,
    reason: 'Dibatalkan oleh Mechanic',
  });
  ledger = ref2.ledger;
  assert.equal(ref2.refundedPoints, 150);
  assert.equal(getUserPointsBalance(ledger, buyerId), 200);

  // Duplicate cancel must NOT double-refund!
  const ref2Dup = applyLedgerRefund(ledger, {
    orderId: 'ORD-000002',
    buyerId,
    refundPoints: 150,
    mechanicId: mechId,
    markCancelled: true,
    reason: 'Dibatalkan ulang',
  });
  assert.equal(ref2Dup.alreadyProcessed, true);
  assert.equal(ref2Dup.refundedPoints, 0);
  assert.equal(getUserPointsBalance(ref2Dup.ledger, buyerId), 200);
});
