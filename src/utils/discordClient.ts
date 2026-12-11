import type { OrderInput } from './calculator';
import type { LoyaltyTransaction } from './loyaltyMath';

export interface DiscordSessionUser {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  joinedGuild: boolean;
  alreadyMember: boolean;
  roleAssigned: boolean;
}

export interface DiscordProfileSuccess {
  ok: true;
  user: DiscordSessionUser;
  pointsBalance: number;
  pointsHistory: LoyaltyTransaction[];
}

export interface DiscordAuthUrlResult {
  ok: true;
  url: string;
  redirectUri: string;
}

export interface DiscordApiError {
  ok: false;
  code: string;
  error: string;
  missing?: string[];
  redirectUri?: string;
}

export interface DiscordOrderSubmitSuccess {
  ok: true;
  orderId: string;
  messageId: string;
  channelId: string;
  buyerName: string;
  subtotal: number;
  discountPointsUsed: number;
  totalPayable: number;
  estimatedBonusPoints: number;
  pointsBalance: number;
  user: DiscordSessionUser;
}

export type DiscordOrderSubmitResponse =
  | DiscordOrderSubmitSuccess
  | DiscordApiError;

interface RawErrorPayload {
  ok?: boolean;
  url?: string;
  redirectUri?: string;
  code?: unknown;
  error?: unknown;
  message?: unknown;
  missing?: unknown;
  orderId?: string;
  messageId?: string;
  channelId?: string;
  buyerName?: string;
  subtotal?: number;
  discountPointsUsed?: number;
  totalPayable?: number;
  estimatedBonusPoints?: number;
  pointsBalance?: number;
  pointsHistory?: LoyaltyTransaction[];
  user?: DiscordSessionUser;
}

/**
 * Normalizes API error payloads into a guaranteed plain string so that
 * structured proxy/hosting errors (e.g. Vercel's `{ error: { code, message } }`)
 * can never be rendered as a raw React child (which triggers React Error #31).
 */
export function extractApiErrorMessage(
  data: RawErrorPayload | null | undefined,
  fallback: string,
  httpStatus?: number
): string {
  const rawError = data?.error;

  if (typeof rawError === 'string' && rawError.trim().length > 0) {
    return rawError.trim();
  }

  if (rawError && typeof rawError === 'object') {
    const nested = rawError as { code?: unknown; message?: unknown };
    const nestedCode = typeof nested.code === 'string' ? nested.code.trim() : '';
    const nestedMsg = typeof nested.message === 'string' ? nested.message.trim() : '';

    if (httpStatus === 404 || nestedCode === 'NOT_FOUND') {
      return 'Endpoint server Discord (/api/discord/*) tidak ditemukan (HTTP 404). Pastikan backend API & environment variables Discord sudah ter-deploy di hosting Anda.';
    }
    if (nestedMsg) {
      return nestedMsg;
    }
  }

  if (typeof data?.message === 'string' && data.message.trim().length > 0) {
    return data.message.trim();
  }

  if (httpStatus === 404) {
    return 'Endpoint server Discord (/api/discord/*) tidak ditemukan (HTTP 404). Pastikan backend API & environment variables Discord sudah ter-deploy di hosting Anda.';
  }

  return fallback;
}

export function extractApiErrorCode(
  data: RawErrorPayload | null | undefined,
  fallbackCode: string
): string {
  if (typeof data?.code === 'string' && data.code.trim().length > 0) {
    return data.code.trim();
  }
  if (data?.error && typeof data.error === 'object') {
    const nestedCode = (data.error as { code?: unknown }).code;
    if (typeof nestedCode === 'string' && nestedCode.trim().length > 0) {
      return nestedCode.trim();
    }
  }
  return fallbackCode;
}

function extractMissingList(rawMissing: unknown): string[] | undefined {
  if (!Array.isArray(rawMissing)) return undefined;
  const items = rawMissing.filter((item): item is string => typeof item === 'string');
  return items.length > 0 ? items : undefined;
}

export async function requestDiscordAuthUrl(): Promise<
  DiscordAuthUrlResult | DiscordApiError
> {
  try {
    const res = await fetch('/api/discord/auth/url', {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    const data = (await res.json().catch(() => ({}))) as RawErrorPayload;

    if (!res.ok || typeof data.url !== 'string' || !data.url.trim()) {
      return {
        ok: false,
        code: extractApiErrorCode(data, res.status === 404 ? 'NOT_FOUND' : 'AUTH_URL_FAILED'),
        error: extractApiErrorMessage(
          data,
          'Gagal menyiapkan halaman otorisasi Discord. Periksa konfigurasi server.',
          res.status
        ),
        missing: extractMissingList(data.missing),
        redirectUri: typeof data.redirectUri === 'string' ? data.redirectUri : undefined,
      };
    }

    return {
      ok: true,
      url: data.url,
      redirectUri: typeof data.redirectUri === 'string' ? data.redirectUri : '',
    };
  } catch {
    return {
      ok: false,
      code: 'NETWORK_ERROR',
      error: 'Tidak dapat menghubungi server untuk otorisasi Discord.',
    };
  }
}

export async function fetchDiscordProfile(
  sessionToken: string
): Promise<DiscordProfileSuccess | DiscordApiError> {
  try {
    const res = await fetch('/api/discord/me', {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${sessionToken}`,
      },
    });
    const data = (await res.json().catch(() => ({}))) as RawErrorPayload;
    if (!res.ok || !data.ok || !data.user) {
      return {
        ok: false,
        code: extractApiErrorCode(data, res.status === 401 ? 'UNAUTHORIZED' : 'PROFILE_FAILED'),
        error: extractApiErrorMessage(
          data,
          'Gagal memuat saldo poin Discord Anda.',
          res.status
        ),
      };
    }

    return {
      ok: true,
      user: data.user,
      pointsBalance:
        typeof data.pointsBalance === 'number' && Number.isFinite(data.pointsBalance)
          ? Math.max(0, Math.floor(data.pointsBalance))
          : 0,
      pointsHistory: Array.isArray(data.pointsHistory) ? data.pointsHistory : [],
    };
  } catch {
    return {
      ok: false,
      code: 'NETWORK_ERROR',
      error: 'Gagal menghubungi server untuk menyegarkan saldo poin.',
    };
  }
}

export async function submitOrderViaDiscord(params: {
  sessionToken: string;
  buyerName: string;
  order: OrderInput;
  redeemPoints?: number;
}): Promise<DiscordOrderSubmitResponse> {
  try {
    const res = await fetch('/api/discord/order', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${params.sessionToken}`,
      },
      body: JSON.stringify({
        buyerName: params.buyerName,
        order: params.order,
        redeemPoints: params.redeemPoints ?? 0,
      }),
    });

    const data = (await res.json().catch(() => ({}))) as RawErrorPayload;

    if (!res.ok || !data.ok || !data.user) {
      return {
        ok: false,
        code: extractApiErrorCode(
          data,
          res.status === 401 ? 'UNAUTHORIZED' : res.status === 404 ? 'NOT_FOUND' : 'ORDER_FAILED'
        ),
        error: extractApiErrorMessage(
          data,
          'Gagal mengirim order ke channel Discord. Silakan coba lagi.',
          res.status
        ),
        missing: extractMissingList(data.missing),
      };
    }

    return {
      ok: true,
      orderId: typeof data.orderId === 'string' ? data.orderId : '',
      messageId: typeof data.messageId === 'string' ? data.messageId : 'sent',
      channelId: typeof data.channelId === 'string' ? data.channelId : '',
      buyerName: typeof data.buyerName === 'string' ? data.buyerName : params.buyerName,
      subtotal: typeof data.subtotal === 'number' ? data.subtotal : 0,
      discountPointsUsed:
        typeof data.discountPointsUsed === 'number' ? data.discountPointsUsed : 0,
      totalPayable: typeof data.totalPayable === 'number' ? data.totalPayable : 0,
      estimatedBonusPoints:
        typeof data.estimatedBonusPoints === 'number' ? data.estimatedBonusPoints : 0,
      pointsBalance:
        typeof data.pointsBalance === 'number' ? Math.max(0, Math.floor(data.pointsBalance)) : 0,
      user: data.user,
    };
  } catch {
    return {
      ok: false,
      code: 'NETWORK_ERROR',
      error: 'Koneksi gagal saat mengirim order ke Discord. Coba lagi.',
    };
  }
}

export async function logoutDiscordSession(sessionToken: string): Promise<void> {
  try {
    await fetch('/api/discord/logout', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sessionToken}`,
      },
    });
  } catch {
    // Best-effort server logout
  }
}
