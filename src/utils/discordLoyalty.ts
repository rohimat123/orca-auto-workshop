import crypto from 'node:crypto';
import { formatUSD } from './calculator.js';
import {
  isValidDiscordSnowflake,
  sanitizeOrderBuyerName,
  type DiscordUserProfile,
} from './discordOrder.js';
import {
  BONUS_POINTS_PER_STEP,
  BONUS_POINTS_STEP_USD,
  POINT_USD_VALUE,
  calculateBonusPoints,
  calculateDiscountedOrder,
  type DiscountCalculation,
  type LoyaltyTransaction,
} from './loyaltyMath.js';

export {
  BONUS_POINTS_PER_STEP,
  BONUS_POINTS_STEP_USD,
  POINT_USD_VALUE,
  calculateBonusPoints,
  calculateDiscountedOrder,
  type DiscountCalculation,
  type LoyaltyTransaction,
};

export const INTERACTION_CUSTOM_ID = {
  ACC: 'orca_acc',
  EDIT: 'orca_edit',
  CANCEL: 'orca_cancel',
  REMOVE_PREFIX: 'orca_rm:',
} as const;

export type OrderStatus = 'pending' | 'accepted' | 'cancelled';

export interface OrderLineSnapshot {
  label: string;
  price: number;
}

export interface ParsedDiscordOrderState {
  orderId: string;
  status: OrderStatus;
  buyerName: string;
  buyerId: string;
  buyerUsername: string;
  vehicleLabel: string;
  roleId: string | null;
  mechanicRoleId: string | null;
  items: OrderLineSnapshot[];
  subtotal: number;
  discountPoints: number;
  totalPayable: number;
  bonusPoints: number;
  handledById?: string;
}

export interface UserPointsRecord {
  balance: number;
  totalEarned: number;
  totalRedeemed: number;
  updatedAt: string;
  history: LoyaltyTransaction[];
}

export interface OrderLedgerEntry {
  orderId: string;
  buyerId: string;
  redeemedPoints: number;
  creditedPoints: number;
  refundedPoints: number;
  status: OrderStatus;
  updatedAt: string;
}

export interface LoyaltyLedgerData {
  version: 1;
  updatedAt: string;
  users: Record<string, UserPointsRecord>;
  orders: Record<string, OrderLedgerEntry>;
}

export interface DiscordInteractionMember {
  roles?: string[];
  permissions?: string;
  user?: {
    id?: string;
    username?: string;
    global_name?: string | null;
  };
}

export interface DiscordInteractionPayload {
  id?: string;
  type?: number;
  token?: string;
  guild_id?: string;
  channel_id?: string;
  member?: DiscordInteractionMember;
  user?: {
    id?: string;
    username?: string;
  };
  data?: {
    custom_id?: string;
    component_type?: number;
    values?: string[];
  };
  message?: {
    id?: string;
    channel_id?: string;
    content?: string;
    author?: { id?: string; bot?: boolean };
    embeds?: Array<{
      title?: string;
      description?: string;
      color?: number;
      fields?: Array<{ name?: string; value?: string; inline?: boolean }>;
      footer?: { text?: string };
      timestamp?: string;
    }>;
    components?: unknown[];
  };
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const ADMIN_PERMISSION_BIT = 0x8n;
const MANAGE_GUILD_PERMISSION_BIT = 0x20n;
const MAX_HISTORY_PER_USER = 15;
const MAX_LEDGER_ORDERS = 500;

export function createEmptyLedger(): LoyaltyLedgerData {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    users: {},
    orders: {},
  };
}

function getOrCreateUserRecord(
  ledger: LoyaltyLedgerData,
  userId: string,
  nowIso: string
): UserPointsRecord {
  const existing = ledger.users[userId];
  if (existing) return existing;
  const created: UserPointsRecord = {
    balance: 0,
    totalEarned: 0,
    totalRedeemed: 0,
    updatedAt: nowIso,
    history: [],
  };
  ledger.users[userId] = created;
  return created;
}

function pruneOldOrders(ledger: LoyaltyLedgerData): void {
  const entries = Object.entries(ledger.orders);
  if (entries.length <= MAX_LEDGER_ORDERS) return;
  entries.sort(([, a], [, b]) => a.updatedAt.localeCompare(b.updatedAt));
  const toRemove = entries.length - MAX_LEDGER_ORDERS;
  for (let i = 0; i < toRemove; i++) {
    delete ledger.orders[entries[i][0]];
  }
}

export function getUserPointsBalance(ledger: LoyaltyLedgerData, userId: string): number {
  const rec = ledger.users[userId];
  if (!rec || !Number.isFinite(rec.balance) || rec.balance < 0) return 0;
  return Math.floor(rec.balance);
}

export function getUserPointsHistory(
  ledger: LoyaltyLedgerData,
  userId: string
): LoyaltyTransaction[] {
  const rec = ledger.users[userId];
  if (!rec || !Array.isArray(rec.history)) return [];
  return rec.history.slice(0, 8);
}

/**
 * Reserves/deducts points when a buyer places a new order with a point discount.
 * Idempotent per orderId.
 */
export function applyLedgerRedeem(
  ledger: LoyaltyLedgerData,
  params: {
    orderId: string;
    buyerId: string;
    requestedPoints: number;
    subtotal: number;
    nowIso?: string;
  }
): {
  ledger: LoyaltyLedgerData;
  redeemedPoints: number;
  remainingBalance: number;
} {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const next: LoyaltyLedgerData = structuredClone(ledger);
  const user = getOrCreateUserRecord(next, params.buyerId, nowIso);

  const existingOrder = next.orders[params.orderId];
  if (existingOrder) {
    return {
      ledger: next,
      redeemedPoints: existingOrder.redeemedPoints,
      remainingBalance: user.balance,
    };
  }

  const calc = calculateDiscountedOrder({
    subtotal: params.subtotal,
    availablePoints: user.balance,
    requestedPoints: params.requestedPoints,
  });

  if (calc.discountPoints > 0) {
    user.balance = Math.max(0, user.balance - calc.discountPoints);
    user.totalRedeemed += calc.discountPoints;
    user.updatedAt = nowIso;
    user.history.unshift({
      id: `red_${params.orderId}`,
      orderId: params.orderId,
      type: 'redeem',
      points: -calc.discountPoints,
      totalPayable: calc.totalPayable,
      note: `Dipakai sebagai diskon (-${formatUSD(calc.discountUsd)})`,
      at: nowIso,
    });
    user.history = user.history.slice(0, MAX_HISTORY_PER_USER);
  }

  next.orders[params.orderId] = {
    orderId: params.orderId,
    buyerId: params.buyerId,
    redeemedPoints: calc.discountPoints,
    creditedPoints: 0,
    refundedPoints: 0,
    status: 'pending',
    updatedAt: nowIso,
  };
  next.updatedAt = nowIso;
  pruneOldOrders(next);

  return {
    ledger: next,
    redeemedPoints: calc.discountPoints,
    remainingBalance: user.balance,
  };
}

/**
 * Credits bonus points when a Mechanic ACCs (completes) an order.
 * Strictly idempotent: calling twice for the same orderId will NOT double-credit.
 */
export function applyLedgerCredit(
  ledger: LoyaltyLedgerData,
  params: {
    orderId: string;
    buyerId: string;
    totalPayable: number;
    mechanicId: string;
    nowIso?: string;
  }
): {
  ledger: LoyaltyLedgerData;
  creditedPoints: number;
  newBalance: number;
  alreadyProcessed: boolean;
} {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const next: LoyaltyLedgerData = structuredClone(ledger);
  const user = getOrCreateUserRecord(next, params.buyerId, nowIso);
  const existing = next.orders[params.orderId];

  if (existing && (existing.status === 'accepted' || existing.status === 'cancelled')) {
    return {
      ledger: next,
      creditedPoints: existing.creditedPoints,
      newBalance: user.balance,
      alreadyProcessed: true,
    };
  }

  const bonusPoints = calculateBonusPoints(params.totalPayable);
  if (bonusPoints > 0) {
    user.balance += bonusPoints;
    user.totalEarned += bonusPoints;
    user.updatedAt = nowIso;
    user.history.unshift({
      id: `earn_${params.orderId}`,
      orderId: params.orderId,
      type: 'earn',
      points: bonusPoints,
      totalPayable: params.totalPayable,
      mechanicId: params.mechanicId,
      note: `Bonus ACC order (${formatUSD(params.totalPayable)})`,
      at: nowIso,
    });
    user.history = user.history.slice(0, MAX_HISTORY_PER_USER);
  }

  next.orders[params.orderId] = {
    orderId: params.orderId,
    buyerId: params.buyerId,
    redeemedPoints: existing?.redeemedPoints ?? 0,
    creditedPoints: bonusPoints,
    refundedPoints: existing?.refundedPoints ?? 0,
    status: 'accepted',
    updatedAt: nowIso,
  };
  next.updatedAt = nowIso;
  pruneOldOrders(next);

  return {
    ledger: next,
    creditedPoints: bonusPoints,
    newBalance: user.balance,
    alreadyProcessed: false,
  };
}

/**
 * Refunds redeemed points when a Mechanic cancels an order or reduces items below
 * the previously redeemed discount amount. Strictly idempotent.
 */
export function applyLedgerRefund(
  ledger: LoyaltyLedgerData,
  params: {
    orderId: string;
    buyerId: string;
    refundPoints: number;
    mechanicId: string;
    markCancelled: boolean;
    reason: string;
    nowIso?: string;
  }
): {
  ledger: LoyaltyLedgerData;
  refundedPoints: number;
  newBalance: number;
  alreadyProcessed: boolean;
} {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const next: LoyaltyLedgerData = structuredClone(ledger);
  const user = getOrCreateUserRecord(next, params.buyerId, nowIso);
  const existing = next.orders[params.orderId];

  if (existing && (existing.status === 'accepted' || existing.status === 'cancelled')) {
    return {
      ledger: next,
      refundedPoints: 0,
      newBalance: user.balance,
      alreadyProcessed: true,
    };
  }

  const maxRefundable = existing
    ? Math.max(0, existing.redeemedPoints - existing.refundedPoints)
    : Math.max(0, Math.floor(params.refundPoints));
  const actualRefund = Math.min(
    Math.max(0, Math.floor(params.refundPoints)),
    maxRefundable
  );

  if (actualRefund > 0) {
    user.balance += actualRefund;
    user.totalRedeemed = Math.max(0, user.totalRedeemed - actualRefund);
    user.updatedAt = nowIso;
    user.history.unshift({
      id: `ref_${params.orderId}_${Date.now()}`,
      orderId: params.orderId,
      type: 'refund',
      points: actualRefund,
      mechanicId: params.mechanicId,
      note: params.reason,
      at: nowIso,
    });
    user.history = user.history.slice(0, MAX_HISTORY_PER_USER);
  }

  next.orders[params.orderId] = {
    orderId: params.orderId,
    buyerId: params.buyerId,
    redeemedPoints: existing?.redeemedPoints ?? actualRefund,
    creditedPoints: existing?.creditedPoints ?? 0,
    refundedPoints: (existing?.refundedPoints ?? 0) + actualRefund,
    status: params.markCancelled ? 'cancelled' : 'pending',
    updatedAt: nowIso,
  };
  next.updatedAt = nowIso;
  pruneOldOrders(next);

  return {
    ledger: next,
    refundedPoints: actualRefund,
    newBalance: user.balance,
    alreadyProcessed: false,
  };
}

/**
 * Verifies Discord HTTP Interactions Ed25519 signature using Node's native node:crypto.
 */
export function verifyDiscordInteractionSignature(params: {
  publicKeyHex: string;
  signatureHex: string;
  timestamp: string;
  rawBody: Buffer;
}): boolean {
  const pubHex = (params.publicKeyHex ?? '').trim();
  const sigHex = (params.signatureHex ?? '').trim();
  const ts = (params.timestamp ?? '').trim();

  if (!/^[0-9a-fA-F]{64}$/.test(pubHex)) return false;
  if (!/^[0-9a-fA-F]{128}$/.test(sigHex)) return false;
  if (!ts || !Buffer.isBuffer(params.rawBody)) return false;

  try {
    const publicKeyDer = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(pubHex, 'hex')]);
    const keyObject = crypto.createPublicKey({
      key: publicKeyDer,
      format: 'der',
      type: 'spki',
    });
    const message = Buffer.concat([Buffer.from(ts, 'utf8'), params.rawBody]);
    const signature = Buffer.from(sigHex, 'hex');
    return crypto.verify(null, message, keyObject, signature);
  } catch {
    return false;
  }
}

/**
 * Checks whether the Discord interaction clicker is an authorized Mechanic (has
 * DISCORD_MECHANIC_ROLE_ID) or server Administrator.
 */
export function isAuthorizedMechanic(
  interaction: DiscordInteractionPayload,
  mechanicRoleId?: string
): boolean {
  const member = interaction.member;
  if (!member) return false;

  const roles = Array.isArray(member.roles) ? member.roles : [];
  if (mechanicRoleId && isValidDiscordSnowflake(mechanicRoleId)) {
    if (roles.includes(mechanicRoleId)) return true;
  }

  if (typeof member.permissions === 'string' && /^\d+$/.test(member.permissions)) {
    try {
      const perms = BigInt(member.permissions);
      if ((perms & ADMIN_PERMISSION_BIT) !== 0n) return true;
      if (!mechanicRoleId && (perms & MANAGE_GUILD_PERMISSION_BIT) !== 0n) return true;
    } catch {
      return false;
    }
  }

  return false;
}

export function generateOrderCode(): string {
  return `ORD-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

/**
 * Builds the Discord order message payload (embed + interactive @Mechanic buttons).
 * Deliberately excludes [Catatan Belanja] per workshop specification.
 */
export function buildOrderMessageWithButtons(params: {
  orderId: string;
  buyerName: string;
  user: Pick<DiscordUserProfile, 'id' | 'username'>;
  vehicleLabel: string;
  items: OrderLineSnapshot[];
  discountPoints: number;
  roleId?: string | null;
  mechanicRoleId?: string | null;
  status?: OrderStatus;
  handledById?: string;
  editedById?: string;
  buyerNewBalance?: number;
  refundedPoints?: number;
}): Record<string, unknown> {
  const cleanBuyer = sanitizeOrderBuyerName(params.buyerName) || 'Pembeli';
  const status: OrderStatus = params.status ?? 'pending';
  const subtotal = Math.round(
    params.items.reduce((sum, item) => sum + item.price, 0) * 100
  ) / 100;
  const safeDiscount = Math.min(
    Math.max(0, Math.floor(params.discountPoints)),
    Math.floor(subtotal / POINT_USD_VALUE)
  );
  const totalPayable = Math.max(
    0,
    Math.round((subtotal - safeDiscount * POINT_USD_VALUE) * 100) / 100
  );
  const bonusPoints = calculateBonusPoints(totalPayable);

  const itemsLines = params.items
    .map((item) => `• ${item.label} — **${formatUSD(item.price)}**`)
    .join('\n')
    .slice(0, 1000);

  const mentionParts = [`<@${params.user.id}>`];
  const allowedRoles: string[] = [];
  if (params.mechanicRoleId && isValidDiscordSnowflake(params.mechanicRoleId)) {
    mentionParts.push(`<@&${params.mechanicRoleId}>`);
    allowedRoles.push(params.mechanicRoleId);
  }

  const fields: Array<{ name: string; value: string; inline: boolean }> = [
    {
      name: 'Nama Pembeli (IC / Discord)',
      value: cleanBuyer,
      inline: true,
    },
    {
      name: 'Akun Discord Terverifikasi',
      value: `<@${params.user.id}> (\`${params.user.username}\`)`,
      inline: true,
    },
    {
      name: 'Kendaraan',
      value: params.vehicleLabel,
      inline: false,
    },
    {
      name: `Daftar Modifikasi (${params.items.length} item)`,
      value: itemsLines || '-',
      inline: false,
    },
  ];

  if (safeDiscount > 0) {
    fields.push(
      {
        name: 'Subtotal Modifikasi',
        value: formatUSD(subtotal),
        inline: true,
      },
      {
        name: 'Diskon Poin Dipakai',
        value: `-${safeDiscount} poin (-${formatUSD(safeDiscount * POINT_USD_VALUE)})`,
        inline: true,
      }
    );
  }

  fields.push({
    name: 'Total Biaya Belanja',
    value: `**${formatUSD(totalPayable)}**`,
    inline: true,
  });

  if (status === 'accepted') {
    const balanceLine =
      typeof params.buyerNewBalance === 'number'
        ? `\nSaldo sekarang: **${params.buyerNewBalance} poin**`
        : '';
    fields.push({
      name: 'Bonus Poin Diterima',
      value:
        bonusPoints > 0
          ? `**+${bonusPoints} poin** (1 poin = ${formatUSD(POINT_USD_VALUE)} diskon)${balanceLine}`
          : `**0 poin** *(min. order ${formatUSD(BONUS_POINTS_STEP_USD)} untuk +${BONUS_POINTS_PER_STEP} poin)*${balanceLine}`,
      inline: true,
    });
  } else if (status === 'cancelled') {
    const refundText =
      params.refundedPoints && params.refundedPoints > 0
        ? `0 poin (${params.refundedPoints} poin diskon dikembalikan)`
        : '0 poin (pesanan dibatalkan)';
    fields.push({
      name: 'Bonus Poin',
      value: refundText,
      inline: true,
    });
  } else {
    fields.push({
      name: 'Estimasi Bonus Poin',
      value:
        bonusPoints > 0
          ? `**+${bonusPoints} poin** *(kelipatan ${formatUSD(BONUS_POINTS_STEP_USD)}, masuk setelah ACC)*`
          : `**0 poin** *(min. order ${formatUSD(BONUS_POINTS_STEP_USD)} untuk +${BONUS_POINTS_PER_STEP} poin)*`,
      inline: true,
    });
  }

  if (params.roleId && isValidDiscordSnowflake(params.roleId)) {
    fields.push({
      name: 'Role Otomatis',
      value: `<@&${params.roleId}>`,
      inline: true,
    });
  }

  let statusValue = '⏳ Menunggu ACC @Mechanic';
  if (status === 'pending' && params.editedById) {
    statusValue = `⏳ Menunggu ACC · Diedit oleh <@${params.editedById}>`;
  } else if (status === 'accepted') {
    statusValue = params.handledById
      ? `✅ Selesai — Di-ACC oleh <@${params.handledById}>`
      : '✅ Selesai (ACC)';
  } else if (status === 'cancelled') {
    statusValue = params.handledById
      ? `❌ Dibatalkan oleh <@${params.handledById}>`
      : '❌ Dibatalkan';
  }

  fields.push({
    name: 'Status Pesanan',
    value: statusValue,
    inline: false,
  });

  const embedColor =
    status === 'accepted' ? 0x16a34a : status === 'cancelled' ? 0x64748b : 0xd93025;
  const embedTitle =
    status === 'accepted'
      ? 'ORCA Auto Workshop — Pesanan Selesai (ACC)'
      : status === 'cancelled'
        ? 'ORCA Auto Workshop — Pesanan Dibatalkan'
        : 'ORCA Auto Workshop — Pesanan Modifikasi Baru';

  const statusTag =
    status === 'accepted' ? 'ACC' : status === 'cancelled' ? 'CANCELLED' : 'PENDING';

  const components =
    status === 'pending'
      ? [
          {
            type: 1,
            components: [
              {
                type: 2,
                style: 3, // Success (Green)
                label:
                  bonusPoints > 0
                    ? `ACC Selesai (+${bonusPoints} Poin)`
                    : 'ACC Selesai (0 Poin)',
                emoji: { name: '✅' },
                custom_id: INTERACTION_CUSTOM_ID.ACC,
              },
              {
                type: 2,
                style: 2, // Secondary
                label: 'Kurangi Modifikasi',
                emoji: { name: '✏️' },
                custom_id: INTERACTION_CUSTOM_ID.EDIT,
                disabled: params.items.length <= 1,
              },
              {
                type: 2,
                style: 4, // Danger (Red)
                label: 'Batalkan',
                emoji: { name: '❌' },
                custom_id: INTERACTION_CUSTOM_ID.CANCEL,
              },
            ],
          },
        ]
      : [
          {
            type: 1,
            components: [
              {
                type: 2,
                style: status === 'accepted' ? 3 : 2,
                label:
                  status === 'accepted'
                    ? bonusPoints > 0
                      ? `Pesanan Selesai · +${bonusPoints} Poin Masuk`
                      : 'Pesanan Selesai · 0 Poin'
                    : 'Pesanan Dibatalkan',
                emoji: { name: status === 'accepted' ? '✅' : '❌' },
                custom_id:
                  status === 'accepted'
                    ? 'orca_done_disabled'
                    : 'orca_cancel_disabled',
                disabled: true,
              },
            ],
          },
        ];

  return {
    content: `Pesanan baru dari ${mentionParts.join(' ')}`,
    allowed_mentions: {
      parse: [],
      users: [params.user.id],
      roles: allowedRoles,
    },
    embeds: [
      {
        title: embedTitle,
        color: embedColor,
        fields,
        footer: {
          text: `ORCA Auto Workshop · #${params.orderId} · ${statusTag}`,
        },
        timestamp: new Date().toISOString(),
      },
    ],
    components,
  };
}

function parseUsdAmount(text: string): number {
  const match = text.match(/\$([\d,]+(?:\.\d{1,2})?)/);
  if (!match) return 0;
  const num = Number(match[1].replace(/,/g, ''));
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

/**
 * Reconstructs canonical order state directly from a Discord Order Message embed
 * so serverless button clicks work statelessly across Vercel cold starts.
 */
export function parseOrderStateFromMessage(
  message: DiscordInteractionPayload['message']
): ParsedDiscordOrderState | null {
  const embed = message?.embeds?.[0];
  if (!embed || !Array.isArray(embed.fields)) return null;

  const findField = (prefix: string) =>
    embed.fields?.find(
      (f) => typeof f.name === 'string' && f.name.toLowerCase().startsWith(prefix.toLowerCase())
    );

  const buyerNameField = findField('Nama Pembeli');
  const buyerAccountField = findField('Akun Discord');
  const vehicleField = findField('Kendaraan');
  const itemsField = findField('Daftar Modifikasi');
  const discountField = findField('Diskon Poin');
  const roleField = findField('Role Otomatis');
  const statusField = findField('Status Pesanan');

  if (!buyerAccountField?.value || !itemsField?.value) return null;

  const userMatch = buyerAccountField.value.match(/<@(\d{17,22})>(?:\s*\(`([^`]+)`\))?/);
  if (!userMatch) return null;
  const buyerId = userMatch[1];
  const buyerUsername = userMatch[2] ?? 'discord';

  const items: OrderLineSnapshot[] = [];
  for (const rawLine of itemsField.value.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    // Matches: "• Alien Front Bumper — **$396.00**"
    const itemMatch = line.match(/^[•\-*]\s*(.+?)\s+[—-]\s+\*{0,2}\$([\d,]+(?:\.\d{1,2})?)\*{0,2}$/);
    if (itemMatch) {
      const label = itemMatch[1].trim();
      const price = Number(itemMatch[2].replace(/,/g, ''));
      if (label && Number.isFinite(price) && price >= 0) {
        items.push({ label, price });
      }
    }
  }
  if (items.length === 0) return null;

  let discountPoints = 0;
  if (discountField?.value) {
    const ptsMatch = discountField.value.match(/-?(\d+)\s*poin/i);
    if (ptsMatch) {
      discountPoints = Math.max(0, Number.parseInt(ptsMatch[1], 10) || 0);
    }
  }

  const roleMatch = roleField?.value?.match(/<@&(\d{17,22})>/);
  const roleId = roleMatch ? roleMatch[1] : null;

  const contentMechMatch = message?.content?.match(/<@&(\d{17,22})>/);
  const mechanicRoleId = contentMechMatch ? contentMechMatch[1] : null;

  const footerText = embed.footer?.text ?? '';
  const orderIdMatch = footerText.match(/#(ORD-[A-Z0-9]+)/i);
  const orderId = orderIdMatch
    ? orderIdMatch[1].toUpperCase()
    : message?.id
      ? `MSG-${message.id}`
      : 'ORD-UNKNOWN';

  let status: OrderStatus = 'pending';
  if (
    footerText.includes('· ACC') ||
    embed.title?.includes('(ACC)') ||
    statusField?.value?.includes('✅')
  ) {
    status = 'accepted';
  } else if (
    footerText.includes('· CANCELLED') ||
    embed.title?.includes('Dibatalkan') ||
    statusField?.value?.includes('❌')
  ) {
    status = 'cancelled';
  }

  const subtotal = Math.round(items.reduce((sum, i) => sum + i.price, 0) * 100) / 100;
  const safeDiscount = Math.min(discountPoints, Math.floor(subtotal / POINT_USD_VALUE));
  const totalPayable = Math.max(
    0,
    Math.round((subtotal - safeDiscount * POINT_USD_VALUE) * 100) / 100
  );
  const bonusPoints = calculateBonusPoints(totalPayable);

  return {
    orderId,
    status,
    buyerName: buyerNameField?.value?.trim() || buyerUsername,
    buyerId,
    buyerUsername,
    vehicleLabel: vehicleField?.value?.trim() || 'Kendaraan',
    roleId,
    mechanicRoleId,
    items,
    subtotal,
    discountPoints: safeDiscount,
    totalPayable,
    bonusPoints,
  };
}

/**
 * Builds an ephemeral Multi-Select dropdown response so @Mechanic can pick which
 * modification items to remove before ACC.
 */
export function buildRemoveItemsMenuResponse(params: {
  orderMessageId: string;
  order: ParsedDiscordOrderState;
}): Record<string, unknown> {
  if (params.order.items.length <= 1) {
    return {
      type: 4,
      data: {
        flags: 64,
        content:
          '⚠️ Pesanan ini hanya memiliki 1 item tersisa. Jika ingin membatalkan seluruh pesanan, klik tombol **❌ Batalkan**.',
      },
    };
  }

  const maxRemovable = Math.min(params.order.items.length - 1, 25);
  const options = params.order.items.slice(0, 25).map((item, idx) => ({
    label: item.label.slice(0, 95),
    description: `Hapus item ini (-${formatUSD(item.price)})`,
    value: String(idx),
  }));

  return {
    type: 4,
    data: {
      flags: 64,
      content: `✏️ **Kurangi Modifikasi — ${params.order.buyerName} (${params.order.vehicleLabel})**\nPilih item yang ingin **DIHAPUS** dari daftar pesanan (minimal 1 item tetap tersisa):`,
      components: [
        {
          type: 1,
          components: [
            {
              type: 3, // String Select Menu
              custom_id: `${INTERACTION_CUSTOM_ID.REMOVE_PREFIX}${params.orderMessageId}`,
              placeholder: 'Pilih 1 atau lebih item yang ingin dihapus...',
              min_values: 1,
              max_values: maxRemovable,
              options,
            },
          ],
        },
      ],
    },
  };
}

export function extractLegacyTotalFromEmbed(
  message: DiscordInteractionPayload['message']
): number {
  const totalField = message?.embeds?.[0]?.fields?.find((f) =>
    f.name?.toLowerCase().includes('total biaya')
  );
  return totalField?.value ? parseUsdAmount(totalField.value) : 0;
}
