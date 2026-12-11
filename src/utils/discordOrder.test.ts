import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateOrder } from './calculator';
import {
  DISCORD_OAUTH_SCOPES,
  buildDiscordAuthorizeUrl,
  buildDiscordAvatarUrl,
  buildDiscordOrderMessagePayload,
  getDiscordRedirectUri,
  isValidDiscordSnowflake,
  joinGuildAndAssignRole,
  renderOAuthPopupHtml,
  resolveAppBaseUrl,
  sanitizeOrderBuyerName,
  sendDiscordChannelMessage,
  validateDiscordServerConfig,
  type ValidatedDiscordServerConfig,
} from './discordOrder';
import {
  extractApiErrorCode,
  extractApiErrorMessage,
} from './discordClient';
import {
  resolveRequestRedirectUri,
  signStatelessToken,
  verifyStatelessToken,
} from '../server/discordRoutes';

const SAMPLE_CONFIG: ValidatedDiscordServerConfig = {
  clientId: '123456789012345678',
  clientSecret: 'test-client-secret',
  botToken: 'test-bot-token',
  guildId: '223456789012345678',
  roleId: '323456789012345678',
  orderChannelId: '423456789012345678',
  mechanicRoleId: '523456789012345678',
};

test('validateDiscordServerConfig validates required secrets and Snowflake IDs strictly', () => {
  const missingAll = validateDiscordServerConfig({});
  assert.equal(missingAll.ready, false);
  assert.deepEqual(missingAll.missing, [
    'DISCORD_CLIENT_ID',
    'DISCORD_CLIENT_SECRET',
    'DISCORD_BOT_TOKEN',
    'DISCORD_GUILD_ID',
    'DISCORD_ROLE_ID',
    'DISCORD_ORDER_CHANNEL_ID',
  ]);

  const invalidSnowflake = validateDiscordServerConfig({
    DISCORD_CLIENT_ID: '../evil',
    DISCORD_CLIENT_SECRET: 'sec',
    DISCORD_BOT_TOKEN: 'bot',
    DISCORD_GUILD_ID: '123',
    DISCORD_ROLE_ID: '323456789012345678',
    DISCORD_ORDER_CHANNEL_ID: '423456789012345678',
  });
  assert.equal(invalidSnowflake.ready, false);
  assert.deepEqual(invalidSnowflake.missing, [
    'DISCORD_CLIENT_ID',
    'DISCORD_GUILD_ID',
  ]);

  const valid = validateDiscordServerConfig({
    DISCORD_CLIENT_ID: SAMPLE_CONFIG.clientId,
    DISCORD_CLIENT_SECRET: SAMPLE_CONFIG.clientSecret,
    DISCORD_BOT_TOKEN: SAMPLE_CONFIG.botToken,
    DISCORD_GUILD_ID: SAMPLE_CONFIG.guildId,
    DISCORD_ROLE_ID: SAMPLE_CONFIG.roleId,
    DISCORD_ORDER_CHANNEL_ID: SAMPLE_CONFIG.orderChannelId,
    DISCORD_MECHANIC_ROLE_ID: SAMPLE_CONFIG.mechanicRoleId,
  });
  assert.equal(valid.ready, true);
  assert.deepEqual(valid.config, SAMPLE_CONFIG);
  assert.equal(isValidDiscordSnowflake('123456789012345678'), true);
  assert.equal(isValidDiscordSnowflake('not-a-snowflake'), false);
});

test('resolveAppBaseUrl, getDiscordRedirectUri, and buildDiscordAuthorizeUrl use APP_URL and identify + guilds.join scopes', () => {
  assert.equal(resolveAppBaseUrl(undefined), 'http://localhost:3000');
  assert.equal(resolveAppBaseUrl('MY_APP_URL'), 'http://localhost:3000');
  assert.equal(
    resolveAppBaseUrl('https://example-app.run.app/some/path/'),
    'https://example-app.run.app'
  );
  assert.equal(
    getDiscordRedirectUri('https://example-app.run.app/'),
    'https://example-app.run.app/auth/discord/callback'
  );

  const authUrl = new URL(
    buildDiscordAuthorizeUrl({
      clientId: SAMPLE_CONFIG.clientId,
      redirectUri: 'https://example-app.run.app/auth/discord/callback',
      state: 'csrf-state-123',
    })
  );
  assert.equal(authUrl.origin, 'https://discord.com');
  assert.equal(authUrl.pathname, '/oauth2/authorize');
  assert.equal(authUrl.searchParams.get('client_id'), SAMPLE_CONFIG.clientId);
  assert.equal(authUrl.searchParams.get('response_type'), 'code');
  assert.equal(authUrl.searchParams.get('scope'), DISCORD_OAUTH_SCOPES);
  assert.equal(authUrl.searchParams.get('scope'), 'identify guilds.join');
  assert.equal(authUrl.searchParams.get('state'), 'csrf-state-123');
});

test('joinGuildAndAssignRole handles both 201 Created (new member + role) and 204 No Content (existing member + explicit role PUT)', async () => {
  const userId = '923456789012345678';

  // Case 1: New member (201 Created) -> single PUT adds to guild with role attached
  const callsNew: Array<{ url: string; method?: string; body?: string; auth?: string }> = [];
  const resNew = await joinGuildAndAssignRole({
    config: SAMPLE_CONFIG,
    userId,
    userAccessToken: 'user-oauth-token',
    fetchImpl: async (input, init) => {
      const headers = init?.headers as Record<string, string>;
      callsNew.push({
        url: String(input),
        method: init?.method,
        body: typeof init?.body === 'string' ? init.body : undefined,
        auth: headers?.Authorization,
      });
      return new Response(null, { status: 201 });
    },
  });

  assert.deepEqual(resNew, {
    joinedGuild: true,
    alreadyMember: false,
    roleAssigned: true,
  });
  assert.equal(callsNew.length, 1);
  assert.equal(
    callsNew[0].url,
    `https://discord.com/api/v10/guilds/${SAMPLE_CONFIG.guildId}/members/${userId}`
  );
  assert.equal(callsNew[0].method, 'PUT');
  assert.equal(callsNew[0].auth, `Bot ${SAMPLE_CONFIG.botToken}`);
  assert.deepEqual(JSON.parse(callsNew[0].body ?? '{}'), {
    access_token: 'user-oauth-token',
    roles: [SAMPLE_CONFIG.roleId],
  });

  // Case 2: Existing member (204 No Content) -> must also call PUT .../roles/{roleId}
  const callsExisting: Array<{ url: string; method?: string }> = [];
  const resExisting = await joinGuildAndAssignRole({
    config: SAMPLE_CONFIG,
    userId,
    userAccessToken: 'user-oauth-token',
    fetchImpl: async (input, init) => {
      callsExisting.push({ url: String(input), method: init?.method });
      return new Response(null, { status: 204 });
    },
  });

  assert.deepEqual(resExisting, {
    joinedGuild: true,
    alreadyMember: true,
    roleAssigned: true,
  });
  assert.equal(callsExisting.length, 2);
  assert.equal(
    callsExisting[1].url,
    `https://discord.com/api/v10/guilds/${SAMPLE_CONFIG.guildId}/members/${userId}/roles/${SAMPLE_CONFIG.roleId}`
  );
  assert.equal(callsExisting[1].method, 'PUT');
});

test('buildDiscordOrderMessagePayload and sendDiscordChannelMessage lock allowed_mentions and post directly to channel', async () => {
  const breakdown = calculateOrder({
    vehicleId: 'blade',
    nitroId: 'nitro-10x',
    wheelId: 'offroad',
    bodyParts: {},
    paintjobId: 1,
    changeColor: true,
    secondaryColorId: 3,
  });

  const payload = buildDiscordOrderMessagePayload({
    breakdown,
    buyerName: '@everyone `Matheo`',
    user: {
      id: '923456789012345678',
      username: 'matheo_rp',
      displayName: 'Matheo',
      avatarUrl: buildDiscordAvatarUrl('923456789012345678', 'a_abc123'),
    },
    roleId: SAMPLE_CONFIG.roleId,
    mechanicRoleId: SAMPLE_CONFIG.mechanicRoleId,
  });

  assert.equal(sanitizeOrderBuyerName('@everyone `Matheo`'), 'everyone Matheo');
  assert.deepEqual(payload.allowed_mentions, {
    parse: [],
    users: ['923456789012345678'],
    roles: [SAMPLE_CONFIG.mechanicRoleId],
  });

  const embeds = payload.embeds as Array<{ fields: Array<{ name: string; value: string }> }>;
  assert.equal(
    embeds[0].fields.some((f) => f.name.toLowerCase().includes('catatan belanja')),
    false
  );
  assert.equal(JSON.stringify(payload).includes('[Catatan Belanja]'), false);

  let postedUrl = '';
  let postedAuth = '';
  const sent = await sendDiscordChannelMessage({
    config: SAMPLE_CONFIG,
    payload,
    fetchImpl: async (input, init) => {
      postedUrl = String(input);
      postedAuth = (init?.headers as Record<string, string>)?.Authorization ?? '';
      return new Response(
        JSON.stringify({ id: '999888777666555444', channel_id: SAMPLE_CONFIG.orderChannelId }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    },
  });

  assert.equal(
    postedUrl,
    `https://discord.com/api/v10/channels/${SAMPLE_CONFIG.orderChannelId}/messages`
  );
  assert.equal(postedAuth, `Bot ${SAMPLE_CONFIG.botToken}`);
  assert.deepEqual(sent, {
    messageId: '999888777666555444',
    channelId: SAMPLE_CONFIG.orderChannelId,
  });
});

test('renderOAuthPopupHtml safely escapes script breakout and HTML characters', () => {
  const html = renderOAuthPopupHtml({
    messagePayload: {
      type: 'DISCORD_OAUTH_ERROR',
      error: '</script><img src=x onerror=alert(1)>',
    },
    heading: '<Test>',
    description: 'Body & "quote"',
    autoClose: false,
  });

  assert.equal(html.includes('</script><img'), false);
  assert.equal(html.includes('\\u003c/script\\u003e'), true);
  assert.equal(html.includes('&lt;Test&gt;'), true);
  assert.equal(html.includes('Body &amp; &quot;quote&quot;'), true);
});

test('extractApiErrorMessage never returns raw objects for Vercel 404 JSON payloads (prevents React Error #31)', () => {
  const vercel404 = {
    error: {
      code: 'NOT_FOUND',
      message: 'The page could not be found.',
    },
  };

  const msg = extractApiErrorMessage(vercel404, 'Fallback error', 404);
  assert.equal(typeof msg, 'string');
  assert.equal(msg.includes('HTTP 404'), true);
  assert.equal(extractApiErrorCode(vercel404, 'AUTH_URL_FAILED'), 'NOT_FOUND');

  const nestedCustom = {
    error: { code: 'CUSTOM_ERR', message: 'Gateway rejected request' },
  };
  assert.equal(
    extractApiErrorMessage(nestedCustom, 'Fallback error', 502),
    'Gateway rejected request'
  );
  assert.equal(extractApiErrorCode(nestedCustom, 'AUTH_URL_FAILED'), 'CUSTOM_ERR');

  const stringErr = { error: 'Konfigurasi Discord belum lengkap', code: 'DISCORD_NOT_CONFIGURED' };
  assert.equal(
    extractApiErrorMessage(stringErr, 'Fallback error', 503),
    'Konfigurasi Discord belum lengkap'
  );
});

test('signStatelessToken and verifyStatelessToken support serverless cold starts and reject tampered/expired tokens', () => {
  const secret = 'super-secret-client-key';
  const now = 1_750_000_000_000;
  const token = signStatelessToken(
    { n: 'nonce-123', r: 'https://orcaworkshop.store/auth/discord/callback', exp: now + 60_000 },
    secret
  );

  const valid = verifyStatelessToken<{ n: string; r: string; exp: number }>(token, secret, now + 10_000);
  assert.deepEqual(valid, {
    n: 'nonce-123',
    r: 'https://orcaworkshop.store/auth/discord/callback',
    exp: now + 60_000,
  });

  // Wrong secret rejected
  assert.equal(verifyStatelessToken(token, 'wrong-secret', now + 10_000), null);
  // Tampered payload rejected
  const [payloadPart, sigPart] = token.split('.');
  const tampered = `${payloadPart}x.${sigPart}`;
  assert.equal(verifyStatelessToken(tampered, secret, now + 10_000), null);
  // Expired rejected
  assert.equal(verifyStatelessToken(token, secret, now + 60_001), null);
});

test('resolveRequestRedirectUri prefers APP_URL and falls back to forwarded host for Vercel custom domains', () => {
  const mockReq = {
    headers: {
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'orcaworkshop.store',
    },
  } as unknown as Parameters<typeof resolveRequestRedirectUri>[0];

  assert.equal(
    resolveRequestRedirectUri(mockReq, { APP_URL: 'https://ais-dev.run.app' }),
    'https://ais-dev.run.app/auth/discord/callback'
  );
  assert.equal(
    resolveRequestRedirectUri(mockReq, {}),
    'https://orcaworkshop.store/auth/discord/callback'
  );
  assert.equal(
    resolveRequestRedirectUri(mockReq, { APP_URL: 'MY_APP_URL' }),
    'https://orcaworkshop.store/auth/discord/callback'
  );
});

