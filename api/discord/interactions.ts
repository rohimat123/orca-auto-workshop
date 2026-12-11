import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleDiscordInteraction } from '../../src/server/discordRoutes.js';

// CRITICAL for Vercel: disable automatic JSON body parsing so Ed25519 signature
// verification always runs against the exact raw bytes signed by Discord.
export const config = {
  api: {
    bodyParser: false,
  },
};

async function readExactRawBody(req: IncomingMessage & { rawBody?: Buffer; body?: unknown }): Promise<Buffer> {
  if (Buffer.isBuffer(req.rawBody)) return req.rawBody;
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body, 'utf8');

  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  if (chunks.length > 0) {
    return Buffer.concat(chunks);
  }
  if (req.body && typeof req.body === 'object') {
    return Buffer.from(JSON.stringify(req.body), 'utf8');
  }
  return Buffer.alloc(0);
}

export default async function handler(
  req: IncomingMessage & { rawBody?: Buffer; body?: unknown },
  res: ServerResponse
): Promise<void> {
  if (req.method !== 'POST') {
    res.statusCode = 405;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Method Not Allowed');
    return;
  }

  const rawBody = await readExactRawBody(req);
  const signatureHex =
    typeof req.headers['x-signature-ed25519'] === 'string'
      ? req.headers['x-signature-ed25519']
      : '';
  const timestamp =
    typeof req.headers['x-signature-timestamp'] === 'string'
      ? req.headers['x-signature-timestamp']
      : '';

  const outcome = await handleDiscordInteraction({
    rawBody,
    signatureHex,
    timestamp,
  });

  res.statusCode = outcome.status;
  if (outcome.contentType === 'text/plain') {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end(String(outcome.body));
    return;
  }

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(outcome.body));
}
