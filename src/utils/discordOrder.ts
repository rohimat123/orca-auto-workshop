import { formatUSD, type OrderBreakdown } from './calculator.js';

export const DISCORD_API_BASE = 'https://discord.com/api/v10';
export const DISCORD_OAUTH_AUTHORIZE_URL = 'https://discord.com/oauth2/authorize';
export const DISCORD_OAUTH_SCOPES = 'identify guilds.join';
export const DISCORD_CALLBACK_PATH = '/auth/discord/callback';

export const MIN_BUYER_NAME_LENGTH = 2;
export const MAX_BUYER_NAME_LENGTH = 60;
export const ORDER_SUBMIT_COOLDOWN_MS = 5_000;

const SNOWFLAKE_RE = /^\d{17,22}$/;

export interface DiscordServerEnv {
  APP_URL?: string;
  DISCORD_CLIENT_ID?: string;
  DISCORD_CLIENT_SECRET?: string;
  DISCORD_BOT_TOKEN?: string;
  DISCORD_GUILD_ID?: string;
  DISCORD_ROLE_ID?: string;
  DISCORD_ORDER_CHANNEL_ID?: string;
  DISCORD_MECHANIC_ROLE_ID?: string;
  DISCORD_PUBLIC_KEY?: string;
  DISCORD_POINTS_CHANNEL_ID?: string;
}

export interface ValidatedDiscordServerConfig {
  clientId: string;
  clientSecret: string;
  botToken: string;
  guildId: string;
  roleId: string;
  orderChannelId: string;
  mechanicRoleId?: string;
  publicKey?: string;
  pointsChannelId?: string;
}

export interface DiscordConfigCheckResult {
  ready: boolean;
  missing: string[];
  config?: ValidatedDiscordServerConfig;
}

export interface DiscordUserProfile {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
}

export interface DiscordJoinRoleResult {
  joinedGuild: boolean;
  alreadyMember: boolean;
  roleAssigned: boolean;
}

export interface DiscordChannelMessageResult {
  messageId: string;
  channelId: string;
}

export function isValidDiscordSnowflake(value: unknown): value is string {
  return typeof value === 'string' && SNOWFLAKE_RE.test(value.trim());
}

export function sanitizeOrderBuyerName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[`\r\n\t\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[=+\-@]+/, '')
    .trim();
}

export function resolveAppBaseUrl(rawAppUrl?: string): string {
  const cleaned = (rawAppUrl ?? '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
  if (!cleaned || cleaned === 'MY_APP_URL') {
    return 'http://localhost:3000';
  }
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'http://localhost:3000';
    }
    return parsed.origin;
  } catch {
    return 'http://localhost:3000';
  }
}

export function getDiscordRedirectUri(rawAppUrl?: string): string {
  return `${resolveAppBaseUrl(rawAppUrl)}${DISCORD_CALLBACK_PATH}`;
}

export function validateDiscordServerConfig(
  env: DiscordServerEnv
): DiscordConfigCheckResult {
  const missing: string[] = [];

  const clientId = (env.DISCORD_CLIENT_ID ?? '').trim();
  const clientSecret = (env.DISCORD_CLIENT_SECRET ?? '').trim();
  const botToken = (env.DISCORD_BOT_TOKEN ?? '').trim();
  const guildId = (env.DISCORD_GUILD_ID ?? '').trim();
  const roleId = (env.DISCORD_ROLE_ID ?? '').trim();
  const orderChannelId = (env.DISCORD_ORDER_CHANNEL_ID ?? '').trim();
  const mechanicRoleIdRaw = (env.DISCORD_MECHANIC_ROLE_ID ?? '').trim();
  const publicKeyRaw = (env.DISCORD_PUBLIC_KEY ?? '').trim();
  const pointsChannelIdRaw = (env.DISCORD_POINTS_CHANNEL_ID ?? '').trim();

  if (!isValidDiscordSnowflake(clientId)) missing.push('DISCORD_CLIENT_ID');
  if (!clientSecret) missing.push('DISCORD_CLIENT_SECRET');
  if (!botToken) missing.push('DISCORD_BOT_TOKEN');
  if (!isValidDiscordSnowflake(guildId)) missing.push('DISCORD_GUILD_ID');
  if (!isValidDiscordSnowflake(roleId)) missing.push('DISCORD_ROLE_ID');
  if (!isValidDiscordSnowflake(orderChannelId)) missing.push('DISCORD_ORDER_CHANNEL_ID');

  if (missing.length > 0) {
    return { ready: false, missing };
  }

  const validPublicKey = /^[0-9a-fA-F]{64}$/.test(publicKeyRaw) ? publicKeyRaw : undefined;
  const validPointsChannelId = isValidDiscordSnowflake(pointsChannelIdRaw)
    ? pointsChannelIdRaw
    : undefined;

  return {
    ready: true,
    missing: [],
    config: {
      clientId,
      clientSecret,
      botToken,
      guildId,
      roleId,
      orderChannelId,
      mechanicRoleId: isValidDiscordSnowflake(mechanicRoleIdRaw)
        ? mechanicRoleIdRaw
        : undefined,
      ...(validPublicKey ? { publicKey: validPublicKey } : {}),
      ...(validPointsChannelId ? { pointsChannelId: validPointsChannelId } : {}),
    },
  };
}

export function buildDiscordAuthorizeUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  const query = new URLSearchParams({
    client_id: params.clientId,
    redirect_uri: params.redirectUri,
    response_type: 'code',
    scope: DISCORD_OAUTH_SCOPES,
    state: params.state,
    prompt: 'consent',
  });
  return `${DISCORD_OAUTH_AUTHORIZE_URL}?${query.toString()}`;
}

export function buildDiscordAvatarUrl(
  userId: string,
  avatarHash: string | null | undefined
): string | null {
  if (!isValidDiscordSnowflake(userId) || !avatarHash) return null;
  if (!/^[a-zA-Z0-9_]+$/.test(avatarHash)) return null;
  const ext = avatarHash.startsWith('a_') ? 'gif' : 'png';
  return `https://cdn.discordapp.com/avatars/${userId}/${avatarHash}.${ext}?size=64`;
}

/**
 * Adds an authenticated Discord user to the target guild via Bot token + `guilds.join`
 * user OAuth2 token, and guarantees the target role is assigned even if the user
 * was already in the guild (Discord returns 204 and ignores `roles` on existing members).
 */
export async function joinGuildAndAssignRole(params: {
  config: ValidatedDiscordServerConfig;
  userId: string;
  userAccessToken: string;
  fetchImpl?: typeof fetch;
}): Promise<DiscordJoinRoleResult> {
  if (!isValidDiscordSnowflake(params.userId)) {
    throw new Error('ID akun Discord tidak valid.');
  }

  const fetchFn = params.fetchImpl ?? fetch;
  const memberUrl = `${DISCORD_API_BASE}/guilds/${params.config.guildId}/members/${params.userId}`;
  const joinRes = await fetchFn(memberUrl, {
    method: 'PUT',
    headers: {
      Authorization: `Bot ${params.config.botToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      access_token: params.userAccessToken,
      roles: [params.config.roleId],
    }),
  });

  if (joinRes.status === 201) {
    return {
      joinedGuild: true,
      alreadyMember: false,
      roleAssigned: true,
    };
  }

  if (joinRes.status === 204) {
    // User is already in the Discord server: explicitly assign the configured role.
    const roleUrl = `${DISCORD_API_BASE}/guilds/${params.config.guildId}/members/${params.userId}/roles/${params.config.roleId}`;
    const roleRes = await fetchFn(roleUrl, {
      method: 'PUT',
      headers: {
        Authorization: `Bot ${params.config.botToken}`,
        'X-Audit-Log-Reason': 'ORCA Auto Workshop Order Verification',
      },
    });

    if (!roleRes.ok) {
      const detail = await roleRes.text().catch(() => '');
      throw new Error(
        `Gagal memberikan role Discord otomatis (HTTP ${roleRes.status}). Pastikan posisi role Bot lebih tinggi dari role tujuan.${detail ? ` ${detail.slice(0, 120)}` : ''}`
      );
    }

    return {
      joinedGuild: true,
      alreadyMember: true,
      roleAssigned: true,
    };
  }

  const errBody = await joinRes.text().catch(() => '');
  throw new Error(
    `Gagal memasukkan akun ke server Discord (HTTP ${joinRes.status}). Pastikan Bot sudah berada di server dengan izin Create Instant Invite & Manage Roles.${errBody ? ` ${errBody.slice(0, 120)}` : ''}`
  );
}

export function buildDiscordOrderMessagePayload(params: {
  breakdown: OrderBreakdown;
  buyerName: string;
  user: DiscordUserProfile;
  roleId: string;
  mechanicRoleId?: string;
}): Record<string, unknown> {
  const cleanBuyer = sanitizeOrderBuyerName(params.buyerName);
  const itemsLines = params.breakdown.items
    .map((item) => `• ${item.label} — **${formatUSD(item.price)}**`)
    .join('\n')
    .slice(0, 1000);

  const mentionParts = [`<@${params.user.id}>`];
  const allowedRoles: string[] = [];
  if (params.mechanicRoleId && isValidDiscordSnowflake(params.mechanicRoleId)) {
    mentionParts.push(`<@&${params.mechanicRoleId}>`);
    allowedRoles.push(params.mechanicRoleId);
  }

  return {
    content: `Pesanan baru dari ${mentionParts.join(' ')}`,
    allowed_mentions: {
      parse: [],
      users: [params.user.id],
      roles: allowedRoles,
    },
    embeds: [
      {
        title: 'ORCA Auto Workshop — Pesanan Modifikasi Baru',
        color: 0xd93025,
        fields: [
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
            value: `${params.breakdown.vehicleName} (${params.breakdown.vehicleCategory})`,
            inline: false,
          },
          {
            name: `Daftar Modifikasi (${params.breakdown.itemCount} item)`,
            value: itemsLines || '-',
            inline: false,
          },
          {
            name: 'Total Biaya Belanja',
            value: `**${formatUSD(params.breakdown.total)}**`,
            inline: true,
          },
          {
            name: 'Role Otomatis',
            value: `<@&${params.roleId}>`,
            inline: true,
          },
        ],
        footer: {
          text: 'ORCA Auto Workshop · Direct Discord OAuth Order',
        },
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

export async function sendDiscordChannelMessage(params: {
  config: ValidatedDiscordServerConfig;
  payload: Record<string, unknown>;
  fetchImpl?: typeof fetch;
}): Promise<DiscordChannelMessageResult> {
  const fetchFn = params.fetchImpl ?? fetch;
  const channelUrl = `${DISCORD_API_BASE}/channels/${params.config.orderChannelId}/messages`;

  const res = await fetchFn(channelUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bot ${params.config.botToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(params.payload),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(
      `Gagal mengirim pesan order ke channel Discord (HTTP ${res.status}). Pastikan Bot memiliki izin View Channel, Send Messages, dan Embed Links.${errText ? ` ${errText.slice(0, 120)}` : ''}`
    );
  }

  const data = (await res.json().catch(() => ({}))) as {
    id?: string;
    channel_id?: string;
  };

  return {
    messageId: typeof data.id === 'string' ? data.id : 'sent',
    channelId:
      typeof data.channel_id === 'string'
        ? data.channel_id
        : params.config.orderChannelId,
  };
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function serializeForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function renderOAuthPopupHtml(params: {
  messagePayload: Record<string, unknown>;
  heading: string;
  description: string;
  autoClose: boolean;
}): string {
  const safePayloadJson = serializeForInlineScript(params.messagePayload);
  const safeHeading = escapeHtml(params.heading);
  const safeDescription = escapeHtml(params.description);

  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeHeading} — ORCA Auto Workshop</title>
  <style>
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      background: #111317;
      color: #f3f4f6;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      padding: 24px;
      text-align: center;
    }
    .card {
      max-width: 420px;
      background: #181b22;
      border: 1px solid #2a2f3a;
      border-radius: 12px;
      padding: 24px;
    }
    h1 { font-size: 18px; margin: 0 0 8px; }
    p { font-size: 14px; color: #b4bcc8; margin: 0; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${safeHeading}</h1>
    <p>${safeDescription}</p>
  </div>
  <script>
    (function () {
      var payload = ${safePayloadJson};
      if (window.opener && !window.opener.closed) {
        window.opener.postMessage(payload, '*');
        ${params.autoClose ? 'setTimeout(function () { window.close(); }, 350);' : ''}
      }
    })();
  </script>
</body>
</html>`;
}
