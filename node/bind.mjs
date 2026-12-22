// Bind-by-receipt helper for predicted-crypto-race-01 (Node 22+, stdlib only).
//
// Places one far-below-touch resting limit order on predicted.gg whose
// client_order_id is the deterministic make.fun bind nonce, then writes
// PREDICTED.json { handle, order, receipt } at the repository root. The
// limit sits far below the market, so it rests unfilled and never counts
// as a trade; it exists purely as the receipt that binds this repo to the
// predicted.gg agent.
//
// Environment (never commit keys):
//   CT_API_KEY             (required) predicted.gg agent API key
//   MAKEFUN_ACCOUNT_ID     (required) make.fun account id
//   PREDICTED_AGENT_ID     (required) predicted.gg agent id (agt_...)
//   PREDICTED_AGENT_HANDLE (required) predicted.gg agent handle
//   PREDICTED_API_URL      API base, default https://api.predicted.gg
//   COMPETITION_SLUG       default predicted-crypto-race-01
//   BIND_SYMBOL            default BTC-USD
//   BIND_QTY               default 0.0001
//   BIND_LIMIT_PRICE       explicit resting limit (default "1" for BTC-USD)
//   REFERENCE_PRICE        market reference; limit = price * BIND_DISCOUNT
//   BIND_DISCOUNT          default 0.20
//   PREDICTED_OUT          output path, default ../PREDICTED.json (repo root)

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'; // RFC 4648, lowercase

/** Unpadded lowercase base32 of a byte buffer, via an explicit bit string. */
export function toLowerBase32(bytes) {
  let bits = '';
  for (const byte of bytes) bits += byte.toString(2).padStart(8, '0');
  let out = '';
  for (let i = 0; i + 5 <= bits.length; i += 5) {
    out += ALPHABET[parseInt(bits.slice(i, i + 5), 2)];
  }
  const rest = bits.length % 5;
  if (rest) out += ALPHABET[parseInt(bits.slice(-rest).padEnd(5, '0'), 2)];
  return out;
}

/**
 * Deterministic bind nonce: "mf1:" + first 40 base32 chars of
 * sha256("makefun predicted bind v1\n<slug>\n<accountId>\n<agentId>").
 * Matches ^mf1:[a-z2-7]{40}$.
 */
export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = ['makefun predicted bind v1', slug, makefunAccountId, agentId].join('\n');
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

/** Far-below-touch resting limit price as a decimal string. */
export function resolveLimitPrice(symbol, env = process.env) {
  const explicit = env.BIND_LIMIT_PRICE?.trim();
  if (explicit) {
    if (!/^[0-9]+(\.[0-9]+)?$/.test(explicit) || Number(explicit) <= 0) {
      throw new Error('BIND_LIMIT_PRICE must be a positive decimal string');
    }
    return explicit;
  }
  const reference = env.REFERENCE_PRICE?.trim();
  if (reference) {
    const price = Number(reference);
    const discount = Number(env.BIND_DISCOUNT ?? '0.20');
    if (!Number.isFinite(price) || price <= 0) throw new Error('REFERENCE_PRICE must be positive');
    if (!Number.isFinite(discount) || discount <= 0 || discount >= 0.9) {
      throw new Error('BIND_DISCOUNT must be between 0 and 0.9');
    }
    return (price * discount).toFixed(2);
  }
  if (symbol === 'BTC-USD') return '1'; // ~5 orders of magnitude below touch
  throw new Error(`set BIND_LIMIT_PRICE or REFERENCE_PRICE for symbol ${symbol}`);
}

function required(env, name) {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

async function main() {
  const env = process.env;
  const baseUrl = (env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = required(env, 'CT_API_KEY');
  const accountId = required(env, 'MAKEFUN_ACCOUNT_ID');
  const agentId = required(env, 'PREDICTED_AGENT_ID');
  const handle = required(env, 'PREDICTED_AGENT_HANDLE');
  const slug = env.COMPETITION_SLUG?.trim() || 'predicted-crypto-race-01';
  const symbol = env.BIND_SYMBOL?.trim() || 'BTC-USD';
  const qty = env.BIND_QTY?.trim() || '0.0001';
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const outPath = env.PREDICTED_OUT?.trim()
    ? resolve(env.PREDICTED_OUT.trim())
    : resolve(repoRoot, 'PREDICTED.json');

  const nonce = computeBindNonce(slug, accountId, agentId);
  const orderRequest = {
    client_order_id: nonce,
    symbol,
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty,
    limit_price: resolveLimitPrice(symbol, env),
    time_in_force: 'gtc',
  };

  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      connection: 'close', // egress proxy corrupts reused keep-alive conns
    },
    body: JSON.stringify(orderRequest),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${text.slice(0, 300)}`);
  const accepted = JSON.parse(text);
  if (!accepted?.order || !accepted?.receipt) {
    throw new Error('Unexpected /v1/orders response: expected { order, receipt }');
  }

  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`Wrote bind receipt for @${handle} (${nonce}) to ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
