import {
  DISCORD_API_BASE,
  isValidDiscordSnowflake,
  type ValidatedDiscordServerConfig,
} from '../utils/discordOrder.js';
import {
  createEmptyLedger,
  type LoyaltyLedgerData,
} from '../utils/discordLoyalty.js';

const LEDGER_FILENAME = 'orca-points-ledger.json';
const LEDGER_MARKER = 'ORCA_LOYALTY_LEDGER_V1';

interface DiscordMessageLite {
  id: string;
  author?: { id?: string; bot?: boolean };
  content?: string;
  attachments?: Array<{
    id?: string;
    filename?: string;
    url?: string;
  }>;
}

interface LocatedLedger {
  messageId: string | null;
  channelId: string;
  data: LoyaltyLedgerData;
}

// Short warm-instance cache for messageId pointer (still reads fresh attachment on every mutation!)
const cachedLedgerMessageIdByChannel = new Map<string, string>();

// Dev/test fallback when bot token is unavailable
let memoryFallbackLedger: LoyaltyLedgerData = createEmptyLedger();

export function resolvePointsChannelId(config: ValidatedDiscordServerConfig): string {
  if (config.pointsChannelId && isValidDiscordSnowflake(config.pointsChannelId)) {
    return config.pointsChannelId;
  }
  return config.orderChannelId;
}

function isLedgerMessage(msg: DiscordMessageLite, botClientId: string): boolean {
  if (!msg || typeof msg.id !== 'string') return false;
  if (msg.author?.id && msg.author.id !== botClientId) return false;
  return Boolean(
    msg.attachments?.some((att) => att.filename === LEDGER_FILENAME && typeof att.url === 'string')
  );
}

function normalizeLedger(raw: unknown): LoyaltyLedgerData {
  if (!raw || typeof raw !== 'object') return createEmptyLedger();
  const obj = raw as Partial<LoyaltyLedgerData>;
  return {
    version: 1,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString(),
    users: obj.users && typeof obj.users === 'object' ? obj.users : {},
    orders: obj.orders && typeof obj.orders === 'object' ? obj.orders : {},
  };
}

async function downloadLedgerFromMessage(
  msg: DiscordMessageLite,
  fetchFn: typeof fetch
): Promise<LoyaltyLedgerData> {
  const att = msg.attachments?.find((a) => a.filename === LEDGER_FILENAME && a.url);
  if (!att?.url) return createEmptyLedger();
  try {
    const res = await fetchFn(att.url);
    if (!res.ok) return createEmptyLedger();
    const json = await res.json();
    return normalizeLedger(json);
  } catch {
    return createEmptyLedger();
  }
}

async function locateLedgerMessage(
  config: ValidatedDiscordServerConfig,
  fetchFn: typeof fetch
): Promise<LocatedLedger> {
  const channelId = resolvePointsChannelId(config);
  const authHeaders = {
    Authorization: `Bot ${config.botToken}`,
  };

  // 1. Fast path: check cached messageId on warm instance
  const cachedId = cachedLedgerMessageIdByChannel.get(channelId);
  if (cachedId) {
    const msgRes = await fetchFn(
      `${DISCORD_API_BASE}/channels/${channelId}/messages/${cachedId}`,
      { headers: authHeaders }
    );
    if (msgRes.ok) {
      const msg = (await msgRes.json()) as DiscordMessageLite;
      if (isLedgerMessage(msg, config.clientId)) {
        return {
          messageId: msg.id,
          channelId,
          data: await downloadLedgerFromMessage(msg, fetchFn),
        };
      }
    }
    cachedLedgerMessageIdByChannel.delete(channelId);
  }

  // 2. Check pinned messages in the ledger channel (1 fast API call, durable forever)
  const pinsRes = await fetchFn(`${DISCORD_API_BASE}/channels/${channelId}/pins`, {
    headers: authHeaders,
  });
  if (pinsRes.ok) {
    const pins = (await pinsRes.json()) as DiscordMessageLite[];
    const found = Array.isArray(pins)
      ? pins.find((m) => isLedgerMessage(m, config.clientId))
      : undefined;
    if (found) {
      cachedLedgerMessageIdByChannel.set(channelId, found.id);
      return {
        messageId: found.id,
        channelId,
        data: await downloadLedgerFromMessage(found, fetchFn),
      };
    }
  }

  // 3. Fallback: scan recent 50 messages in case bot lacked Manage Messages to pin
  const recentRes = await fetchFn(
    `${DISCORD_API_BASE}/channels/${channelId}/messages?limit=50`,
    { headers: authHeaders }
  );
  if (recentRes.ok) {
    const recent = (await recentRes.json()) as DiscordMessageLite[];
    const found = Array.isArray(recent)
      ? recent.find((m) => isLedgerMessage(m, config.clientId))
      : undefined;
    if (found) {
      cachedLedgerMessageIdByChannel.set(channelId, found.id);
      return {
        messageId: found.id,
        channelId,
        data: await downloadLedgerFromMessage(found, fetchFn),
      };
    }
  }

  return {
    messageId: null,
    channelId,
    data: createEmptyLedger(),
  };
}

async function saveLedgerToDiscord(
  config: ValidatedDiscordServerConfig,
  located: LocatedLedger,
  nextData: LoyaltyLedgerData,
  fetchFn: typeof fetch
): Promise<void> {
  const userCount = Object.keys(nextData.users).length;
  const totalPointsIssued = Object.values(nextData.users).reduce(
    (sum, u) => sum + (Number.isFinite(u.balance) ? u.balance : 0),
    0
  );

  const payloadJson = {
    content: `📊 **ORCA Loyalty Points Database** (${userCount} pelanggan · ${totalPointsIssued} total poin aktif) — *Jangan hapus pesan ini*`,
    embeds: [
      {
        title: 'ORCA Auto Workshop — Database Poin Pelanggan',
        description:
          'Pesan ini menyimpan saldo poin diskon pelanggan secara otomatis. Mohon jangan dihapus agar saldo poin tidak hilang.',
        color: 0x111317,
        footer: {
          text: `${LEDGER_MARKER} · Diperbarui`,
        },
        timestamp: nextData.updatedAt,
      },
    ],
    attachments: [],
  };

  const form = new FormData();
  form.append('payload_json', JSON.stringify(payloadJson));
  const jsonBlob = new Blob([JSON.stringify(nextData, null, 2)], {
    type: 'application/json',
  });
  form.append('files[0]', jsonBlob, LEDGER_FILENAME);

  if (located.messageId) {
    const patchRes = await fetchFn(
      `${DISCORD_API_BASE}/channels/${located.channelId}/messages/${located.messageId}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bot ${config.botToken}`,
        },
        body: form,
      }
    );

    if (patchRes.ok) {
      return;
    }
    // If the old message was manually deleted (404), recreate it below
    if (patchRes.status !== 404) {
      const errText = await patchRes.text().catch(() => '');
      throw new Error(
        `Gagal memperbarui database poin di Discord (HTTP ${patchRes.status}). ${errText.slice(0, 120)}`
      );
    }
    cachedLedgerMessageIdByChannel.delete(located.channelId);
  }

  const createRes = await fetchFn(
    `${DISCORD_API_BASE}/channels/${located.channelId}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bot ${config.botToken}`,
      },
      body: form,
    }
  );

  if (!createRes.ok) {
    const errText = await createRes.text().catch(() => '');
    throw new Error(
      `Gagal membuat database poin di Discord (HTTP ${createRes.status}). Pastikan Bot memiliki izin Send Messages & Attach Files. ${errText.slice(0, 120)}`
    );
  }

  const created = (await createRes.json().catch(() => ({}))) as { id?: string };
  if (typeof created.id === 'string' && isValidDiscordSnowflake(created.id)) {
    cachedLedgerMessageIdByChannel.set(located.channelId, created.id);
    // Best-effort pin so the ledger stays discoverable forever across 1000+ orders
    await fetchFn(
      `${DISCORD_API_BASE}/channels/${located.channelId}/pins/${created.id}`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bot ${config.botToken}`,
          'X-Audit-Log-Reason': 'ORCA Loyalty Points Persistent Ledger',
        },
      }
    ).catch(() => {
      // Non-fatal if bot lacks Manage Messages permission; fallback scan still finds it
    });
  }
}

export async function readLoyaltyLedger(
  config: ValidatedDiscordServerConfig | null,
  fetchImpl?: typeof fetch
): Promise<LoyaltyLedgerData> {
  if (!config) return structuredClone(memoryFallbackLedger);
  const fetchFn = fetchImpl ?? fetch;
  try {
    const located = await locateLedgerMessage(config, fetchFn);
    return located.data;
  } catch {
    return createEmptyLedger();
  }
}

export async function mutateLoyaltyLedger<TResult>(
  config: ValidatedDiscordServerConfig | null,
  mutator: (current: LoyaltyLedgerData) => { next: LoyaltyLedgerData; result: TResult; shouldPersist?: boolean },
  fetchImpl?: typeof fetch
): Promise<TResult> {
  if (!config) {
    const { next, result } = mutator(memoryFallbackLedger);
    memoryFallbackLedger = next;
    return result;
  }

  const fetchFn = fetchImpl ?? fetch;
  const located = await locateLedgerMessage(config, fetchFn);
  const { next, result, shouldPersist = true } = mutator(located.data);
  if (shouldPersist) {
    await saveLedgerToDiscord(config, located, next, fetchFn);
  }
  return result;
}
