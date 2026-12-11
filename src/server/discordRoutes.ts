import crypto from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { calculateOrder, formatUSD, type OrderInput } from '../utils/calculator.js';
import {
  DISCORD_API_BASE,
  DISCORD_CALLBACK_PATH,
  MAX_BUYER_NAME_LENGTH,
  MIN_BUYER_NAME_LENGTH,
  ORDER_SUBMIT_COOLDOWN_MS,
  buildDiscordAuthorizeUrl,
  buildDiscordAvatarUrl,
  getDiscordRedirectUri,
  isValidDiscordSnowflake,
  joinGuildAndAssignRole,
  renderOAuthPopupHtml,
  sanitizeOrderBuyerName,
  sendDiscordChannelMessage,
  validateDiscordServerConfig,
  type DiscordUserProfile,
} from '../utils/discordOrder.js';
import {
  INTERACTION_CUSTOM_ID,
  POINT_USD_VALUE,
  applyLedgerCredit,
  applyLedgerRedeem,
  applyLedgerRefund,
  buildOrderMessageWithButtons,
  buildRemoveItemsMenuResponse,
  calculateBonusPoints,
  generateOrderCode,
  getUserPointsBalance,
  getUserPointsHistory,
  isAuthorizedMechanic,
  parseOrderStateFromMessage,
  verifyDiscordInteractionSignature,
  type DiscordInteractionPayload,
} from '../utils/discordLoyalty.js';
import { mutateLoyaltyLedger, readLoyaltyLedger } from './pointsLedgerStore.js';

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;

export interface SignedOAuthStatePayload {
  n: string;
  r: string;
  exp: number;
}

export interface SignedDiscordSessionPayload {
  u: DiscordUserProfile;
  j: boolean;
  a: boolean;
  r: boolean;
  exp: number;
}

// Best-effort in-memory guards for warm instances (stateless HMAC tokens remain valid across serverless invocations)
const consumedStateNonces = new Map<string, number>();
const revokedSessionHashes = new Map<string, number>();
const lastOrderByUserId = new Map<string, number>();

function pruneInMemoryGuards(): void {
  const now = Date.now();
  for (const [nonce, exp] of consumedStateNonces.entries()) {
    if (now > exp) consumedStateNonces.delete(nonce);
  }
  for (const [hash, exp] of revokedSessionHashes.entries()) {
    if (now > exp) revokedSessionHashes.delete(hash);
  }
  for (const [uid, ts] of lastOrderByUserId.entries()) {
    if (now - ts > ORDER_SUBMIT_COOLDOWN_MS * 2) lastOrderByUserId.delete(uid);
  }
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function signStatelessToken<T extends { exp: number }>(
  payload: T,
  secret: string
): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', secret)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyStatelessToken<T extends { exp: number }>(
  token: string,
  secret: string,
  nowMs = Date.now()
): T | null {
  if (typeof token !== 'string' || !secret) return null;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0 || dotIdx !== token.lastIndexOf('.')) return null;

  const encoded = token.slice(0, dotIdx);
  const providedSig = token.slice(dotIdx + 1);
  if (!encoded || !providedSig) return null;

  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(encoded)
    .digest('base64url');

  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8')
    ) as T;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.exp !== 'number') {
      return null;
    }
    if (nowMs > parsed.exp) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Resolves the public OAuth redirect URI:
 * 1. Uses explicit `APP_URL` when configured (required in AI Studio / Cloud Run).
 * 2. Falls back to forwarded host headers / `VERCEL_URL` on serverless platforms like Vercel.
 */
export function resolveRequestRedirectUri(
  req: Request,
  env: NodeJS.ProcessEnv = process.env
): string {
  const rawAppUrl = (env.APP_URL ?? '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
  if (rawAppUrl && rawAppUrl !== 'MY_APP_URL') {
    return getDiscordRedirectUri(rawAppUrl);
  }

  const forwardedHost =
    (typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0]?.trim()
      : '') ||
    (typeof req.headers.host === 'string' ? req.headers.host.trim() : '');

  if (forwardedHost) {
    const forwardedProto =
      typeof req.headers['x-forwarded-proto'] === 'string'
        ? req.headers['x-forwarded-proto'].split(',')[0]?.trim()
        : '';
    const proto =
      forwardedProto === 'http' || forwardedProto === 'https'
        ? forwardedProto
        : forwardedHost.startsWith('localhost') || forwardedHost.startsWith('127.0.0.1')
          ? 'http'
          : 'https';
    return getDiscordRedirectUri(`${proto}://${forwardedHost}`);
  }

  const vercelUrl = (env.VERCEL_URL ?? '').trim();
  if (vercelUrl) {
    const withScheme = /^https?:\/\//i.test(vercelUrl)
      ? vercelUrl
      : `https://${vercelUrl}`;
    return getDiscordRedirectUri(withScheme);
  }

  return getDiscordRedirectUri(undefined);
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  const token = header.slice('Bearer '.length).trim();
  return token.length >= 32 ? token : null;
}

function getAuthenticatedSession(
  req: Request,
  signingSecret: string
): {
  token: string;
  session: SignedDiscordSessionPayload;
} | null {
  pruneInMemoryGuards();
  const token = extractBearerToken(req);
  if (!token) return null;
  if (revokedSessionHashes.has(hashToken(token))) return null;

  const session = verifyStatelessToken<SignedDiscordSessionPayload>(token, signingSecret);
  if (!session || !session.u || !isValidDiscordSnowflake(session.u.id)) {
    return null;
  }
  return { token, session };
}

function parseOrderInput(raw: unknown): OrderInput | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.vehicleId !== 'string' || !obj.vehicleId.trim()) return null;

  const bodyParts: Record<string, string> = {};
  if (obj.bodyParts && typeof obj.bodyParts === 'object') {
    for (const [slot, partId] of Object.entries(obj.bodyParts as Record<string, unknown>)) {
      if (typeof partId === 'string' && partId.trim()) {
        bodyParts[slot] = partId.trim();
      }
    }
  }

  const upgradeIds = Array.isArray(obj.upgradeIds)
    ? obj.upgradeIds.filter((id): id is string => typeof id === 'string')
    : [];

  const parseColorId = (val: unknown): number | null => {
    if (typeof val === 'number' && Number.isInteger(val) && val >= 0 && val <= 255) {
      return val;
    }
    return null;
  };

  return {
    vehicleId: obj.vehicleId.trim(),
    nitroId: typeof obj.nitroId === 'string' ? obj.nitroId.trim() : null,
    hydraulics: Boolean(obj.hydraulics),
    wheelId: typeof obj.wheelId === 'string' ? obj.wheelId.trim() : null,
    bodyParts: bodyParts as OrderInput['bodyParts'],
    upgradeIds: upgradeIds as OrderInput['upgradeIds'],
    paintjobId:
      typeof obj.paintjobId === 'number' && Number.isInteger(obj.paintjobId)
        ? obj.paintjobId
        : null,
    changeColor: Boolean(obj.changeColor),
    primaryColorId: parseColorId(obj.primaryColorId),
    secondaryColorId: parseColorId(obj.secondaryColorId),
  };
}

export function registerDiscordRoutes(app: Express): void {
  // Public status endpoint (never exposes secrets)
  app.get('/api/discord/status', (req: Request, res: Response) => {
    const check = validateDiscordServerConfig(process.env);
    res.json({
      configured: check.ready,
      interactionsConfigured: Boolean(check.config?.publicKey),
      missing: check.missing,
      redirectUri: resolveRequestRedirectUri(req),
    });
  });

  // Step 1: Build direct Discord OAuth2 authorization URL (popup opens Discord directly)
  app.get('/api/discord/auth/url', (req: Request, res: Response) => {
    pruneInMemoryGuards();
    const check = validateDiscordServerConfig(process.env);
    const redirectUri = resolveRequestRedirectUri(req);

    if (!check.ready || !check.config) {
      res.status(503).json({
        ok: false,
        code: 'DISCORD_NOT_CONFIGURED',
        error: `Integrasi Discord OAuth belum dikonfigurasi di server. Lengkapi variabel: ${check.missing.join(', ')}.`,
        missing: check.missing,
        redirectUri,
      });
      return;
    }

    const state = signStatelessToken<SignedOAuthStatePayload>(
      {
        n: crypto.randomBytes(16).toString('hex'),
        r: redirectUri,
        exp: Date.now() + OAUTH_STATE_TTL_MS,
      },
      check.config.clientSecret
    );

    const url = buildDiscordAuthorizeUrl({
      clientId: check.config.clientId,
      redirectUri,
      state,
    });

    res.json({ ok: true, url, redirectUri });
  });

  // Step 2: Discord OAuth2 callback -> exchange code -> fetch user -> join guild + assign role
  const handleDiscordCallback = async (req: Request, res: Response) => {
    pruneInMemoryGuards();
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');

    const sendPopupError = (errorMessage: string, code = 'OAUTH_ERROR') => {
      res.status(400).send(
        renderOAuthPopupHtml({
          messagePayload: {
            type: 'DISCORD_OAUTH_ERROR',
            code,
            error: errorMessage,
          },
          heading: 'Otorisasi Discord Gagal',
          description: errorMessage,
          autoClose: false,
        })
      );
    };

    const oauthError = typeof req.query.error === 'string' ? req.query.error : '';
    if (oauthError) {
      const msg =
        oauthError === 'access_denied'
          ? 'Otorisasi Discord dibatalkan oleh pengguna.'
          : 'Discord menolak permintaan otorisasi.';
      sendPopupError(msg, 'ACCESS_DENIED');
      return;
    }

    const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
    const state = typeof req.query.state === 'string' ? req.query.state.trim() : '';

    if (!code || !state) {
      sendPopupError('Parameter otorisasi Discord tidak lengkap.', 'INVALID_CALLBACK');
      return;
    }

    const check = validateDiscordServerConfig(process.env);
    if (!check.ready || !check.config) {
      sendPopupError('Konfigurasi Discord di server belum lengkap.', 'DISCORD_NOT_CONFIGURED');
      return;
    }

    const verifiedState = verifyStatelessToken<SignedOAuthStatePayload>(
      state,
      check.config.clientSecret
    );
    if (
      !verifiedState ||
      typeof verifiedState.n !== 'string' ||
      typeof verifiedState.r !== 'string' ||
      consumedStateNonces.has(verifiedState.n)
    ) {
      sendPopupError('Sesi otorisasi Discord sudah kedaluwarsa. Silakan coba lagi.', 'EXPIRED_STATE');
      return;
    }
    consumedStateNonces.set(verifiedState.n, verifiedState.exp);

    try {
      // 1. Exchange authorization code for user's access token (server-side only)
      const tokenBody = new URLSearchParams({
        client_id: check.config.clientId,
        client_secret: check.config.clientSecret,
        grant_type: 'authorization_code',
        code,
        redirect_uri: verifiedState.r,
      });

      const tokenRes = await fetch(`${DISCORD_API_BASE}/oauth2/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: tokenBody.toString(),
      });

      if (!tokenRes.ok) {
        sendPopupError(
          `Gagal menukar kode otorisasi Discord (HTTP ${tokenRes.status}). Pastikan Redirect URI (${verifiedState.r}) cocok di Discord Developer Portal.`,
          'TOKEN_EXCHANGE_FAILED'
        );
        return;
      }

      const tokenJson = (await tokenRes.json()) as { access_token?: string };
      const userAccessToken = tokenJson.access_token;
      if (!userAccessToken) {
        sendPopupError('Token akses Discord tidak diterima.', 'MISSING_ACCESS_TOKEN');
        return;
      }

      // 2. Fetch Discord user identity
      const meRes = await fetch(`${DISCORD_API_BASE}/users/@me`, {
        headers: { Authorization: `Bearer ${userAccessToken}` },
      });

      if (!meRes.ok) {
        sendPopupError('Gagal membaca profil akun Discord Anda.', 'USER_FETCH_FAILED');
        return;
      }

      const meJson = (await meRes.json()) as {
        id?: string;
        username?: string;
        global_name?: string | null;
        avatar?: string | null;
      };

      if (!isValidDiscordSnowflake(meJson.id) || typeof meJson.username !== 'string') {
        sendPopupError('Data akun Discord tidak valid.', 'INVALID_USER');
        return;
      }

      const userProfile: DiscordUserProfile = {
        id: meJson.id,
        username: meJson.username,
        displayName:
          typeof meJson.global_name === 'string' && meJson.global_name.trim()
            ? meJson.global_name.trim()
            : meJson.username,
        avatarUrl: buildDiscordAvatarUrl(meJson.id, meJson.avatar),
      };

      // 3. Automatically add buyer to target Discord Server & assign configured Role
      const joinRoleResult = await joinGuildAndAssignRole({
        config: check.config,
        userId: userProfile.id,
        userAccessToken,
      });

      // 4. Read buyer's current loyalty points balance from persistent ledger
      const ledger = await readLoyaltyLedger(check.config);
      const pointsBalance = getUserPointsBalance(ledger, userProfile.id);
      const pointsHistory = getUserPointsHistory(ledger, userProfile.id);

      // 5. Create stateless HMAC-signed session token (Discord access_token is NEVER stored or sent to client)
      const sessionToken = signStatelessToken<SignedDiscordSessionPayload>(
        {
          u: userProfile,
          j: joinRoleResult.joinedGuild,
          a: joinRoleResult.alreadyMember,
          r: joinRoleResult.roleAssigned,
          exp: Date.now() + SESSION_TTL_MS,
        },
        check.config.clientSecret
      );

      res.status(200).send(
        renderOAuthPopupHtml({
          messagePayload: {
            type: 'DISCORD_OAUTH_SUCCESS',
            sessionToken,
            user: {
              ...userProfile,
              joinedGuild: joinRoleResult.joinedGuild,
              alreadyMember: joinRoleResult.alreadyMember,
              roleAssigned: joinRoleResult.roleAssigned,
            },
            pointsBalance,
            pointsHistory,
          },
          heading: 'Akun Discord Berhasil Terhubung',
          description:
            'Anda telah bergabung ke server ORCA Auto Workshop dan mendapatkan role otomatis. Saldo poin diskon Anda siap digunakan.',
          autoClose: true,
        })
      );
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : 'Terjadi kesalahan saat memproses otorisasi Discord.';
      sendPopupError(message, 'DISCORD_FLOW_ERROR');
    }
  };

  app.get(
    [DISCORD_CALLBACK_PATH, `${DISCORD_CALLBACK_PATH}/`, '/api/discord/callback'],
    handleDiscordCallback
  );

  // Verify active Discord session & return buyer's live loyalty points balance
  app.get('/api/discord/me', async (req: Request, res: Response) => {
    const check = validateDiscordServerConfig(process.env);
    if (!check.ready || !check.config) {
      res.status(503).json({
        ok: false,
        code: 'DISCORD_NOT_CONFIGURED',
        error: 'Konfigurasi Discord belum lengkap di server.',
      });
      return;
    }

    const auth = getAuthenticatedSession(req, check.config.clientSecret);
    if (!auth) {
      res.status(401).json({ ok: false, code: 'UNAUTHORIZED', error: 'Belum terhubung ke Discord.' });
      return;
    }

    const ledger = await readLoyaltyLedger(check.config);
    const pointsBalance = getUserPointsBalance(ledger, auth.session.u.id);
    const pointsHistory = getUserPointsHistory(ledger, auth.session.u.id);

    res.json({
      ok: true,
      user: {
        ...auth.session.u,
        joinedGuild: auth.session.j,
        alreadyMember: auth.session.a,
        roleAssigned: auth.session.r,
      },
      pointsBalance,
      pointsHistory,
    });
  });

  // Disconnect active Discord session
  app.post('/api/discord/logout', (req: Request, res: Response) => {
    const token = extractBearerToken(req);
    if (token) {
      revokedSessionHashes.set(hashToken(token), Date.now() + SESSION_TTL_MS);
    }
    res.json({ ok: true });
  });

  // Step 3: Authenticated order submission -> posts directly to dedicated Discord channel
  app.post('/api/discord/order', async (req: Request, res: Response) => {
    const check = validateDiscordServerConfig(process.env);
    if (!check.ready || !check.config) {
      res.status(503).json({
        ok: false,
        code: 'DISCORD_NOT_CONFIGURED',
        error: `Integrasi Discord belum lengkap di server: ${check.missing.join(', ')}.`,
        missing: check.missing,
      });
      return;
    }

    const auth = getAuthenticatedSession(req, check.config.clientSecret);
    if (!auth) {
      res.status(401).json({
        ok: false,
        code: 'UNAUTHORIZED',
        error: 'Sesi Discord Anda sudah berakhir. Hubungkan kembali akun Discord Anda.',
      });
      return;
    }

    const now = Date.now();
    const prevOrderAt = lastOrderByUserId.get(auth.session.u.id) ?? 0;
    if (now - prevOrderAt < ORDER_SUBMIT_COOLDOWN_MS) {
      res.status(429).json({
        ok: false,
        code: 'RATE_LIMITED',
        error: 'Tunggu beberapa detik sebelum mengirim pesanan lagi.',
      });
      return;
    }

    const body = req.body as {
      buyerName?: unknown;
      order?: unknown;
      redeemPoints?: unknown;
    };
    const cleanBuyerName = sanitizeOrderBuyerName(body?.buyerName);
    if (cleanBuyerName.length < MIN_BUYER_NAME_LENGTH) {
      res.status(400).json({
        ok: false,
        code: 'INVALID_BUYER_NAME',
        error: 'Nama pembeli wajib diisi minimal 2 karakter.',
      });
      return;
    }
    if (cleanBuyerName.length > MAX_BUYER_NAME_LENGTH) {
      res.status(400).json({
        ok: false,
        code: 'INVALID_BUYER_NAME',
        error: `Nama pembeli maksimal ${MAX_BUYER_NAME_LENGTH} karakter.`,
      });
      return;
    }

    const orderInput = parseOrderInput(body?.order);
    if (!orderInput) {
      res.status(400).json({
        ok: false,
        code: 'INVALID_ORDER',
        error: 'Data pesanan tidak valid.',
      });
      return;
    }

    // Recompute authoritative order totals & items server-side
    const breakdown = calculateOrder(orderInput);
    if (breakdown.itemCount === 0) {
      res.status(400).json({
        ok: false,
        code: 'EMPTY_ORDER',
        error: 'Pilih minimal satu modifikasi sebelum mengirim pesanan.',
      });
      return;
    }

    const requestedRedeem =
      typeof body?.redeemPoints === 'number' &&
      Number.isFinite(body.redeemPoints) &&
      body.redeemPoints > 0
        ? Math.floor(body.redeemPoints)
        : 0;

    const orderId = generateOrderCode();
    let redeemedPoints = 0;
    let remainingPoints = 0;

    try {
      // Authoritatively verify & deduct redeemed discount points if requested
      if (requestedRedeem > 0) {
        const redeemRes = await mutateLoyaltyLedger(check.config, (current) => {
          const applied = applyLedgerRedeem(current, {
            orderId,
            buyerId: auth.session.u.id,
            requestedPoints: requestedRedeem,
            subtotal: breakdown.total,
          });
          return {
            next: applied.ledger,
            result: {
              redeemedPoints: applied.redeemedPoints,
              remainingBalance: applied.remainingBalance,
            },
            shouldPersist: applied.redeemedPoints > 0,
          };
        });
        redeemedPoints = redeemRes.redeemedPoints;
        remainingPoints = redeemRes.remainingBalance;
      } else {
        const ledger = await readLoyaltyLedger(check.config);
        remainingPoints = getUserPointsBalance(ledger, auth.session.u.id);
      }

      const totalPayable = Math.max(
        0,
        Math.round((breakdown.total - redeemedPoints * POINT_USD_VALUE) * 100) / 100
      );
      const estimatedBonusPoints = calculateBonusPoints(totalPayable);

      const payload = buildOrderMessageWithButtons({
        orderId,
        buyerName: cleanBuyerName,
        user: auth.session.u,
        vehicleLabel: `${breakdown.vehicleName} (${breakdown.vehicleCategory})`,
        items: breakdown.items.map((item) => ({
          label: item.label,
          price: item.price,
        })),
        discountPoints: redeemedPoints,
        roleId: check.config.roleId,
        mechanicRoleId: check.config.mechanicRoleId,
        status: 'pending',
      });

      let sent;
      try {
        sent = await sendDiscordChannelMessage({
          config: check.config,
          payload,
        });
      } catch (sendErr) {
        // Rollback redeemed points if sending to Discord failed
        if (redeemedPoints > 0) {
          await mutateLoyaltyLedger(check.config, (current) => {
            const refunded = applyLedgerRefund(current, {
              orderId,
              buyerId: auth.session.u.id,
              refundPoints: redeemedPoints,
              mechanicId: check.config!.clientId,
              markCancelled: true,
              reason: 'Pengembalian otomatis karena gagal kirim ke channel Discord',
            });
            return {
              next: refunded.ledger,
              result: refunded,
              shouldPersist: refunded.refundedPoints > 0,
            };
          }).catch(() => {
            // Best-effort rollback
          });
        }
        throw sendErr;
      }

      lastOrderByUserId.set(auth.session.u.id, Date.now());

      res.json({
        ok: true,
        orderId,
        messageId: sent.messageId,
        channelId: sent.channelId,
        buyerName: cleanBuyerName,
        subtotal: breakdown.total,
        discountPointsUsed: redeemedPoints,
        totalPayable,
        estimatedBonusPoints,
        pointsBalance: remainingPoints,
        user: {
          ...auth.session.u,
          joinedGuild: auth.session.j,
          alreadyMember: auth.session.a,
          roleAssigned: auth.session.r,
        },
      });
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : 'Gagal mengirim pesanan ke channel Discord.';
      res.status(502).json({
        ok: false,
        code: 'DISCORD_SEND_FAILED',
        error: message,
      });
    }
  });

  // Step 4: Discord HTTP Interactions Endpoint (Ed25519 verified) for @Mechanic ACC / Edit / Cancel buttons
  app.post('/api/discord/interactions', async (req: Request, res: Response) => {
    const signatureHex =
      typeof req.headers['x-signature-ed25519'] === 'string'
        ? req.headers['x-signature-ed25519']
        : '';
    const timestamp =
      typeof req.headers['x-signature-timestamp'] === 'string'
        ? req.headers['x-signature-timestamp']
        : '';

    const rawBody =
      (req as Request & { rawBody?: Buffer }).rawBody ??
      Buffer.from(
        typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}),
        'utf8'
      );

    const outcome = await handleDiscordInteraction({
      rawBody,
      signatureHex,
      timestamp,
      parsedBody: req.body,
    });

    if (outcome.contentType === 'text/plain') {
      res.status(outcome.status).type('text/plain').send(outcome.body);
      return;
    }
    res.status(outcome.status).json(outcome.body);
  });
}

export interface DiscordInteractionOutcome {
  status: number;
  contentType: 'application/json' | 'text/plain';
  body: unknown;
}

/**
 * Shared Discord HTTP Interactions processor used by both Express (server.ts)
 * and the dedicated raw-body Vercel serverless function (api/discord/interactions.ts).
 */
export async function handleDiscordInteraction(params: {
  rawBody: Buffer;
  signatureHex: string;
  timestamp: string;
  parsedBody?: unknown;
  env?: NodeJS.ProcessEnv;
}): Promise<DiscordInteractionOutcome> {
  const env = params.env ?? process.env;
  const publicKeyHex = (env.DISCORD_PUBLIC_KEY ?? '').trim();

  if (
    !verifyDiscordInteractionSignature({
      publicKeyHex,
      signatureHex: params.signatureHex,
      timestamp: params.timestamp,
      rawBody: params.rawBody,
    })
  ) {
    return {
      status: 401,
      contentType: 'text/plain',
      body: 'Invalid request signature',
    };
  }

  let interaction: DiscordInteractionPayload = {};
  if (params.parsedBody && typeof params.parsedBody === 'object') {
    interaction = params.parsedBody as DiscordInteractionPayload;
  } else {
    try {
      interaction = JSON.parse(params.rawBody.toString('utf8')) as DiscordInteractionPayload;
    } catch {
      return {
        status: 400,
        contentType: 'text/plain',
        body: 'Invalid JSON payload',
      };
    }
  }

  // Type 1: Discord Endpoint Verification PING
  if (interaction.type === 1) {
    return {
      status: 200,
      contentType: 'application/json',
      body: { type: 1 },
    };
  }

  const ephemeral = (content: string): DiscordInteractionOutcome => ({
    status: 200,
    contentType: 'application/json',
    body: {
      type: 4,
      data: { flags: 64, content },
    },
  });

  // Only handle Message Component interactions (Type 3: buttons & select menus)
  if (interaction.type !== 3 || !interaction.data?.custom_id) {
    return ephemeral('Interaksi tidak dikenali.');
  }

  const check = validateDiscordServerConfig(env);
  if (!check.ready || !check.config) {
    return ephemeral('Konfigurasi bot Discord di server belum lengkap.');
  }

  // Verify interaction originates from our configured workshop guild
  if (interaction.guild_id && interaction.guild_id !== check.config.guildId) {
    return ephemeral('⛔ Interaksi ini hanya berlaku di server ORCA Auto Workshop.');
  }

  // Enforce @Mechanic role or server Administrator authorization
  if (!isAuthorizedMechanic(interaction, check.config.mechanicRoleId)) {
    const roleHint = check.config.mechanicRoleId
      ? `<@&${check.config.mechanicRoleId}>`
      : 'Mechanic';
    return ephemeral(
      `⛔ Hanya ${roleHint} yang dapat menekan tombol ACC, Kurangi Modifikasi, atau Batalkan pesanan.`
    );
  }

  const mechanicId =
    interaction.member?.user?.id ?? interaction.user?.id ?? check.config.clientId;
  const customId = interaction.data.custom_id;

  try {
    // 1) Button: ACC Selesai -> credit tiered bonus points (+100 per $2,000) & finalize message
    if (customId === INTERACTION_CUSTOM_ID.ACC) {
      if (
        interaction.message?.author?.id &&
        interaction.message.author.id !== check.config.clientId
      ) {
        return ephemeral('⛔ Pesan pesanan tidak valid.');
      }

      const parsed = parseOrderStateFromMessage(interaction.message);
      if (!parsed) {
        return ephemeral('⚠️ Format data pesanan tidak dapat dibaca.');
      }
      if (parsed.status !== 'pending') {
        return ephemeral(
          parsed.status === 'accepted'
            ? 'ℹ️ Pesanan ini sudah di-ACC sebelumnya.'
            : 'ℹ️ Pesanan ini sudah dibatalkan sebelumnya.'
        );
      }

      const creditResult = await mutateLoyaltyLedger(check.config, (current) => {
        const applied = applyLedgerCredit(current, {
          orderId: parsed.orderId,
          buyerId: parsed.buyerId,
          totalPayable: parsed.totalPayable,
          mechanicId,
        });
        return {
          next: applied.ledger,
          result: applied,
          shouldPersist: !applied.alreadyProcessed,
        };
      });

      const updatedPayload = buildOrderMessageWithButtons({
        orderId: parsed.orderId,
        buyerName: parsed.buyerName,
        user: { id: parsed.buyerId, username: parsed.buyerUsername },
        vehicleLabel: parsed.vehicleLabel,
        items: parsed.items,
        discountPoints: parsed.discountPoints,
        roleId: parsed.roleId ?? check.config.roleId,
        mechanicRoleId: parsed.mechanicRoleId ?? check.config.mechanicRoleId,
        status: 'accepted',
        handledById: mechanicId,
        buyerNewBalance: creditResult.newBalance,
      });

      return {
        status: 200,
        contentType: 'application/json',
        body: {
          type: 7, // UPDATE_MESSAGE
          data: updatedPayload,
        },
      };
    }

    // 2) Button: Kurangi Modifikasi -> show ephemeral Multi-Select menu to pick items to remove
    if (customId === INTERACTION_CUSTOM_ID.EDIT) {
      if (
        interaction.message?.author?.id &&
        interaction.message.author.id !== check.config.clientId
      ) {
        return ephemeral('⛔ Pesan pesanan tidak valid.');
      }

      const parsed = parseOrderStateFromMessage(interaction.message);
      const orderMessageId = interaction.message?.id ?? '';
      if (!parsed || !isValidDiscordSnowflake(orderMessageId)) {
        return ephemeral('⚠️ Format data pesanan tidak dapat dibaca.');
      }
      if (parsed.status !== 'pending') {
        return ephemeral('ℹ️ Pesanan yang sudah selesai atau dibatalkan tidak bisa diubah.');
      }

      return {
        status: 200,
        contentType: 'application/json',
        body: buildRemoveItemsMenuResponse({
          orderMessageId,
          order: parsed,
        }),
      };
    }

    // 3) Select Menu: Remove selected items from order & recalculate total + bonus points
    if (customId.startsWith(INTERACTION_CUSTOM_ID.REMOVE_PREFIX)) {
      const orderMessageId = customId.slice(INTERACTION_CUSTOM_ID.REMOVE_PREFIX.length);
      const channelId = interaction.channel_id ?? check.config.orderChannelId;

      if (!isValidDiscordSnowflake(orderMessageId) || !isValidDiscordSnowflake(channelId)) {
        return ephemeral('⚠️ ID pesan pesanan tidak valid.');
      }

      const msgRes = await fetch(
        `${DISCORD_API_BASE}/channels/${channelId}/messages/${orderMessageId}`,
        {
          headers: { Authorization: `Bot ${check.config.botToken}` },
        }
      );

      if (!msgRes.ok) {
        return ephemeral(
          `⚠️ Pesan pesanan tidak ditemukan (HTTP ${msgRes.status}). Pastikan Bot memiliki izin Read Message History.`
        );
      }

      const originalMsg = (await msgRes.json()) as DiscordInteractionPayload['message'];
      if (
        originalMsg?.author?.id &&
        originalMsg.author.id !== check.config.clientId
      ) {
        return ephemeral('⛔ Pesan target bukan berasal dari bot ORCA.');
      }

      const parsed = parseOrderStateFromMessage(originalMsg);
      if (!parsed) {
        return ephemeral('⚠️ Data pesanan tidak dapat dibaca.');
      }
      if (parsed.status !== 'pending') {
        return {
          status: 200,
          contentType: 'application/json',
          body: {
            type: 7,
            data: {
              content:
                'ℹ️ Pesanan sudah diselesaikan atau dibatalkan sehingga tidak dapat diubah.',
              components: [],
            },
          },
        };
      }

      const selectedIndices = new Set(
        (interaction.data.values ?? [])
          .map((v) => Number.parseInt(v, 10))
          .filter((n) => Number.isInteger(n) && n >= 0 && n < parsed.items.length)
      );

      const remainingItems = parsed.items.filter((_, idx) => !selectedIndices.has(idx));
      const removedItems = parsed.items.filter((_, idx) => selectedIndices.has(idx));

      if (removedItems.length === 0) {
        return {
          status: 200,
          contentType: 'application/json',
          body: {
            type: 7,
            data: { content: 'ℹ️ Tidak ada item yang dipilih untuk dihapus.', components: [] },
          },
        };
      }

      if (remainingItems.length === 0) {
        return {
          status: 200,
          contentType: 'application/json',
          body: {
            type: 7,
            data: {
              content:
                '⚠️ Minimal 1 item harus tetap ada. Jika ingin membatalkan seluruh pesanan, klik **❌ Batalkan** pada pesan pesanan.',
              components: [],
            },
          },
        };
      }

      const newSubtotal =
        Math.round(remainingItems.reduce((sum, i) => sum + i.price, 0) * 100) / 100;
      const cappedDiscount = Math.min(
        parsed.discountPoints,
        Math.floor(newSubtotal / POINT_USD_VALUE)
      );
      const excessDiscountRefund = Math.max(0, parsed.discountPoints - cappedDiscount);

      if (excessDiscountRefund > 0) {
        await mutateLoyaltyLedger(check.config, (current) => {
          const refunded = applyLedgerRefund(current, {
            orderId: parsed.orderId,
            buyerId: parsed.buyerId,
            refundPoints: excessDiscountRefund,
            mechanicId,
            markCancelled: false,
            reason: `Penyesuaian diskon karena item dikurangi (${excessDiscountRefund} poin dikembalikan)`,
          });
          return {
            next: refunded.ledger,
            result: refunded,
            shouldPersist: refunded.refundedPoints > 0,
          };
        });
      }

      const newTotalPayable = Math.max(
        0,
        Math.round((newSubtotal - cappedDiscount * POINT_USD_VALUE) * 100) / 100
      );
      const newBonusPoints = calculateBonusPoints(newTotalPayable);

      const updatedOrderPayload = buildOrderMessageWithButtons({
        orderId: parsed.orderId,
        buyerName: parsed.buyerName,
        user: { id: parsed.buyerId, username: parsed.buyerUsername },
        vehicleLabel: parsed.vehicleLabel,
        items: remainingItems,
        discountPoints: cappedDiscount,
        roleId: parsed.roleId ?? check.config.roleId,
        mechanicRoleId: parsed.mechanicRoleId ?? check.config.mechanicRoleId,
        status: 'pending',
        editedById: mechanicId,
      });

      const patchRes = await fetch(
        `${DISCORD_API_BASE}/channels/${channelId}/messages/${orderMessageId}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bot ${check.config.botToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(updatedOrderPayload),
        }
      );

      if (!patchRes.ok) {
        return ephemeral(`⚠️ Gagal memperbarui pesan pesanan (HTTP ${patchRes.status}).`);
      }

      const removedSummary = removedItems
        .map((i) => `• ${i.label} (${formatUSD(i.price)})`)
        .join('\n');
      const refundNote =
        excessDiscountRefund > 0
          ? `\n🔄 **${excessDiscountRefund} poin** diskon berlebih otomatis dikembalikan ke pembeli.`
          : '';

      return {
        status: 200,
        contentType: 'application/json',
        body: {
          type: 7, // Update the ephemeral selector message
          data: {
            content: `✅ **Daftar modifikasi berhasil dikurangi!**\nItem dihapus:\n${removedSummary}\n\nTotal baru: **${formatUSD(newTotalPayable)}** · Estimasi Bonus Poin baru: **+${newBonusPoints} poin**.${refundNote}`,
            components: [],
          },
        },
      };
    }

    // 4) Button: Batalkan -> refund any redeemed discount points & mark cancelled
    if (customId === INTERACTION_CUSTOM_ID.CANCEL) {
      if (
        interaction.message?.author?.id &&
        interaction.message.author.id !== check.config.clientId
      ) {
        return ephemeral('⛔ Pesan pesanan tidak valid.');
      }

      const parsed = parseOrderStateFromMessage(interaction.message);
      if (!parsed) {
        return ephemeral('⚠️ Format data pesanan tidak dapat dibaca.');
      }
      if (parsed.status !== 'pending') {
        return ephemeral('ℹ️ Pesanan ini sudah selesai atau dibatalkan sebelumnya.');
      }

      let refundedPoints = 0;
      if (parsed.discountPoints > 0) {
        const refundRes = await mutateLoyaltyLedger(check.config, (current) => {
          const applied = applyLedgerRefund(current, {
            orderId: parsed.orderId,
            buyerId: parsed.buyerId,
            refundPoints: parsed.discountPoints,
            mechanicId,
            markCancelled: true,
            reason: `Pesanan #${parsed.orderId} dibatalkan oleh Mechanic`,
          });
          return {
            next: applied.ledger,
            result: applied,
            shouldPersist: !applied.alreadyProcessed,
          };
        });
        refundedPoints = refundRes.refundedPoints;
      }

      const cancelledPayload = buildOrderMessageWithButtons({
        orderId: parsed.orderId,
        buyerName: parsed.buyerName,
        user: { id: parsed.buyerId, username: parsed.buyerUsername },
        vehicleLabel: parsed.vehicleLabel,
        items: parsed.items,
        discountPoints: parsed.discountPoints,
        roleId: parsed.roleId ?? check.config.roleId,
        mechanicRoleId: parsed.mechanicRoleId ?? check.config.mechanicRoleId,
        status: 'cancelled',
        handledById: mechanicId,
        refundedPoints,
      });

      return {
        status: 200,
        contentType: 'application/json',
        body: {
          type: 7, // UPDATE_MESSAGE
          data: cancelledPayload,
        },
      };
    }

    return ephemeral('Tombol tidak dikenali.');
  } catch (err) {
    const msg =
      err instanceof Error
        ? err.message
        : 'Terjadi kesalahan saat memproses tombol pesanan.';
    return ephemeral(`⚠️ ${msg}`);
  }
}
