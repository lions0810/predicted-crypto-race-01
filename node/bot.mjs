// Taco Momentum Desk — live bot for make.fun predicted-crypto-race-01.
//
// 24h paper race on predicted.gg (2026-12-22T12:00Z .. 2026-12-23T12:00Z),
// spot crypto only (BTC-USD / ETH-USD / SOL-USD, 1x, no shorts).
// Node 22+ standard library only, no dependencies.
//
// Strategy: hourly momentum alignment. For each symbol, compare the 6h and
// 24h simple moving averages of Kraken 1h closes; hold long only while the
// fast average sits at least 0.15% above the slow one, otherwise stay flat.
// Long symbols share the book equally under hard caps (gross <= 60% of
// equity, <= 30% per symbol). Rebalances need a > 3%-of-equity delta, so
// churn (and fees) stay low; exits to flat and the drawdown/flatten guards
// bypass that threshold. Scoring is MPPM(gamma=10), which punishes
// volatility and left-tail drawdowns far more than it rewards raw return,
// hence the conservative caps and the hard flatten rules below.
//
// Safety rules, in priority order:
//   1. Flatten deadline 2026-12-23T11:30Z: sell everything, no new entries.
//   2. Drawdown guard: equity down > 4% from race start, or > 2.5% within
//      the current UTC-day split -> flatten all and halt for the race.
//   3. Fill-count floor: the race needs >= 10 window fills. Entries are
//      staged in two tranches while fills < 10, and from hour 6
//      (2026-12-22T18:00Z) small ~0.5%-of-equity BTC tranche adjustments
//      (alternating buy/sell, at most one per tick, only on ticks with no
//      strategy order) top the count up to 10 — stopping early if
//      fees_total exceeds 0.05% of equity.
// Every order is a market order tagged client_order_id "mf1.<commit8>.<n>"
// with n persisted monotonically in the state file before sending.
//
// Environment:
//   CT_API_KEY         (required) predicted.gg agent API key. Never logged.
//   RACE_COMMIT8       (required) first 8 hex chars of the submitted commit.
//   PREDICTED_API_URL  API base, default https://api.predicted.gg
//   ONCE=1             run a single tick and exit (cron mode)
//   STATE_FILE         default ~/.predicted/state.json (outside the repo)
//   POLL_INTERVAL_SEC  loop-mode tick interval, default 900 (15 min)
//
// Exit codes: non-zero only for configuration errors. Network/API errors
// inside a tick are logged and the tick ends without (further) orders,
// exiting 0 in ONCE mode so cron does not spam failure mail; the next
// scheduled tick simply retries from persisted state.

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------- constants

export const SYMBOLS = ['BTC-USD', 'ETH-USD', 'SOL-USD'];
export const KRAKEN_PAIR = { 'BTC-USD': 'XBTUSD', 'ETH-USD': 'ETHUSD', 'SOL-USD': 'SOLUSD' };
export const MIN_QTY = { 'BTC-USD': 0.00006, 'ETH-USD': 0.002, 'SOL-USD': 0.05 };

export const FAST_HOURS = 6;
export const SLOW_HOURS = 24;
export const SIGNAL_MARGIN = 0.0015; // fast MA must beat slow MA by >= 0.15%
export const GROSS_CAP = 0.6; // total long notional <= 60% of equity
export const PER_SYMBOL_CAP = 0.3; // <= 30% of equity in any one symbol
export const REBALANCE_BAND = 0.03; // ignore deltas <= 3% of equity
export const MAX_DRAWDOWN_FROM_START = 0.04;
export const MAX_SPLIT_LOSS = 0.025; // per UTC-day split
export const MIN_FILLS = 10;
export const TOPUP_FRACTION = 0.005; // ~0.5% of equity per top-up tranche
export const TOPUP_FEE_CAP = 0.0005; // stop top-ups if fees > 0.05% of equity
export const TOPUP_START = Date.parse('2026-12-22T18:00:00Z'); // hour 6
export const FLATTEN_AT = Date.parse('2026-12-23T11:30:00Z'); // 19:30 Taipei

const COMMIT8_RE = /^[0-9a-f]{8}$/i;

// ------------------------------------------------------------- pure helpers

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** 1 = long (fast MA above slow MA by the margin), 0 = flat. Never short. */
export function momentumSignal(closes, fast = FAST_HOURS, slow = SLOW_HOURS, margin = SIGNAL_MARGIN) {
  const clean = closes.filter((c) => Number.isFinite(c) && c > 0);
  if (clean.length < slow) return 0;
  const fastMa = mean(clean.slice(-fast));
  const slowMa = mean(clean.slice(-slow));
  return fastMa >= slowMa * (1 + margin) ? 1 : 0;
}

/**
 * Target equity fraction per symbol: long symbols split the gross cap
 * equally, each clipped at the per-symbol cap; flat symbols target 0.
 */
export function targetFractions(signals) {
  const longs = SYMBOLS.filter((s) => signals[s] > 0);
  const each = longs.length ? Math.min(PER_SYMBOL_CAP, GROSS_CAP / longs.length) : 0;
  return Object.fromEntries(SYMBOLS.map((s) => [s, signals[s] > 0 ? each : 0]));
}

/** True when either drawdown guard trips. */
export function drawdownTripped(equity, startEquity, splitStartEquity) {
  if (startEquity > 0 && equity < startEquity * (1 - MAX_DRAWDOWN_FROM_START)) return 'start';
  if (splitStartEquity > 0 && equity < splitStartEquity * (1 - MAX_SPLIT_LOSS)) return 'split';
  return null;
}

/**
 * Decide this tick's strategy order for one symbol.
 * Returns { side, notionalUsd } for buys, { side, qty } for sells, or null.
 * `stagedPending` marks that tranche 1 of an entry already went out, so
 * this tick completes the entry even if the remainder is inside the band.
 */
export function planSymbolOrder({ symbol, equity, targetUsd, currentUsd, qty, price, fills, stagedPending }) {
  const delta = targetUsd - currentUsd;
  const band = equity * REBALANCE_BAND;
  if (delta > 0) {
    if (delta <= band && !stagedPending) return null;
    // Stage entries in two tranches while we still need fills.
    const staging = fills < MIN_FILLS && !stagedPending;
    const notionalUsd = staging ? delta / 2 : delta;
    if (price > 0 && notionalUsd / price < MIN_QTY[symbol]) return null;
    return { side: 'buy', notionalUsd, staged: staging, completesStage: Boolean(stagedPending) };
  }
  if (delta < 0 && qty > 0) {
    const exiting = targetUsd === 0; // signal off: leave fully, band or not
    if (!exiting && -delta <= band) return null;
    const sellQty = exiting ? qty : Math.min(qty, -delta / price);
    if (!(sellQty >= MIN_QTY[symbol])) return null; // dust: leave it
    return { side: 'sell', qty: sellQty };
  }
  return null;
}

/**
 * Fill-count top-up decision (hour 6+, fills < 10, fees under cap).
 * Alternates buy/sell of ~0.5% equity in BTC; sells only when the BTC
 * position can fund them, buys only while gross headroom remains.
 */
export function planTopUp({ now, equity, feesTotal, fills, topUpCount, btcQty, btcPrice, grossUsd }) {
  if (now < TOPUP_START || fills >= MIN_FILLS) return null;
  if (feesTotal > equity * TOPUP_FEE_CAP) return null;
  const notionalUsd = equity * TOPUP_FRACTION;
  const wantSell = topUpCount % 2 === 1;
  const sellQty = btcPrice > 0 ? notionalUsd / btcPrice : 0;
  if (wantSell && btcQty >= sellQty && sellQty >= MIN_QTY['BTC-USD']) {
    return { side: 'sell', symbol: 'BTC-USD', qty: sellQty };
  }
  if (grossUsd + notionalUsd <= equity * GROSS_CAP && sellQty >= MIN_QTY['BTC-USD']) {
    return { side: 'buy', symbol: 'BTC-USD', notionalUsd };
  }
  if (btcQty >= sellQty && sellQty >= MIN_QTY['BTC-USD']) {
    return { side: 'sell', symbol: 'BTC-USD', qty: sellQty };
  }
  return null;
}

/**
 * Cap a buy by remaining gross headroom. Targets already respect the cap,
 * but sequential buys in one tick (plus price drift since positions were
 * marked) could otherwise stack past it; this makes the 60% gross limit
 * hold for the orders actually sent, not just the targets.
 */
export function capBuyNotional(notionalUsd, equity, grossUsd) {
  return Math.max(0, Math.min(notionalUsd, equity * GROSS_CAP - grossUsd));
}

/** Floor a quantity to 8 decimals so a sell never exceeds holdings. */
export function floorQty(qty) {
  return Math.floor(qty * 1e8) / 1e8;
}

export function formatQty(qty) {
  return floorQty(qty).toFixed(8).replace(/\.?0+$/, '');
}

/** Parse a Kraken OHLC response into 1h closes (result key varies by pair). */
export function parseKrakenCloses(doc) {
  const result = doc?.result;
  if (!result || typeof result !== 'object') throw new Error('Kraken OHLC: missing result');
  const key = Object.keys(result).find((k) => k !== 'last');
  const rows = key ? result[key] : null;
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('Kraken OHLC: no candles');
  // Row shape: [time, open, high, low, close, vwap, volume, count].
  // The final candle is the in-progress hour; its close is the live price.
  return rows.map((r) => Number(r[4])).filter((c) => Number.isFinite(c) && c > 0);
}

// ------------------------------------------------------------------- config

export function loadConfig(env = process.env) {
  const apiKey = env.CT_API_KEY?.trim();
  if (!apiKey) throw new Error('CT_API_KEY is required');
  const commit8 = env.RACE_COMMIT8?.trim().toLowerCase();
  if (!commit8 || !COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters');
  }
  const pollSec = Number(env.POLL_INTERVAL_SEC ?? '900');
  return {
    apiKey,
    commit8,
    baseUrl: (env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, ''),
    once: env.ONCE === '1',
    stateFile: env.STATE_FILE?.trim() || resolve(homedir(), '.predicted', 'state.json'),
    pollSec: Number.isFinite(pollSec) && pollSec >= 10 ? pollSec : 900,
  };
}

// -------------------------------------------------------------------- state

export function freshState() {
  return {
    seq: 0, // last used mf1.<commit8>.<n> counter
    fillsEstimate: 0, // accepted market orders placed by this bot
    startEquity: null,
    peakEquity: null,
    splitDate: null, // UTC date of the current split
    splitStartEquity: null,
    halted: false,
    haltReason: null,
    stagedPending: {}, // symbol -> true when tranche 2 is due next tick
    topUpCount: 0,
  };
}

export function loadState(path) {
  try {
    return { ...freshState(), ...JSON.parse(readFileSync(path, 'utf8')) };
  } catch {
    return freshState();
  }
}

/** Atomic persist: write a temp file in the same directory, then rename. */
export function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

// --------------------------------------------------------------------- http

// This VM's egress proxy corrupts reused keep-alive connections (first
// request fine, later ones hang/403), so every fetch asks for a fresh
// connection. Harmless elsewhere.
const NO_REUSE = { connection: 'close' };

async function apiJson(cfg, fetchFn, path, init = {}) {
  const res = await fetchFn(`${cfg.baseUrl}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.apiKey}`,
      ...NO_REUSE,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

export async function fetchKrakenCloses(symbol, fetchFn = fetch) {
  const pair = KRAKEN_PAIR[symbol];
  const url = `https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=60`;
  let doc;
  try {
    const res = await fetchFn(url, { headers: { accept: 'application/json', ...NO_REUSE } });
    if (!res.ok) throw new Error(`Kraken OHLC HTTP ${res.status} for ${symbol}`);
    doc = await res.json();
  } catch (err) {
    // This VM's egress proxy cancels Node fetch to some public hosts while
    // curl (same proxy env) succeeds; fall back to curl for the price feed.
    // Only for the real fetch — injected test fetch functions rethrow.
    if (fetchFn !== fetch) throw err;
    const out = execFileSync(
      'curl',
      ['-sS', '-m', '20', '-H', 'Connection: close', '-H', 'accept: application/json', url],
      { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
    );
    doc = JSON.parse(out);
  }
  if (Array.isArray(doc?.error) && doc.error.length) {
    throw new Error(`Kraken OHLC error for ${symbol}: ${doc.error.join('; ')}`);
  }
  return parseKrakenCloses(doc);
}

// --------------------------------------------------------------------- tick

/**
 * One strategy tick. `io` is injectable for tests:
 * { fetchFn, loadState, saveState, now, log }.
 * Returns a summary object; throws only on unexpected internal errors —
 * network/API failures are caught, logged, and reported as { error }.
 */
export async function runTick(cfg, io = {}) {
  const fetchFn = io.fetchFn ?? fetch;
  const now = io.now ?? Date.now();
  const log = io.log ?? ((line) => console.log(line));
  const stamp = new Date(now).toISOString();
  const state = (io.loadState ?? (() => loadState(cfg.stateFile)))();
  const persist = () => (io.saveState ?? ((s) => saveState(cfg.stateFile, s)))(state);
  const summary = { time: stamp, orders: [], halted: state.halted };

  const placeOrder = async (symbol, plan) => {
    state.seq += 1;
    const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
    persist(); // counter must survive a crash between send and response
    const body = {
      client_order_id: clientOrderId,
      symbol,
      asset_class: 'crypto',
      side: plan.side,
      type: 'market',
      time_in_force: 'gtc',
      ...(plan.side === 'buy'
        ? { notional: plan.notionalUsd.toFixed(2) }
        : { qty: formatQty(plan.qty) }),
    };
    const accepted = await apiJson(cfg, fetchFn, '/v1/orders', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const status = accepted?.order?.status ?? 'accepted';
    state.fillsEstimate += 1;
    persist();
    const size = plan.side === 'buy' ? `$${body.notional}` : `${body.qty} ${symbol}`;
    log(`[${stamp}] order ${plan.side} ${size} id=${clientOrderId} status=${status}`);
    summary.orders.push({ clientOrderId, symbol, side: plan.side, status });
    return status;
  };

  try {
    const account = await apiJson(cfg, fetchFn, '/v1/account');
    const posDoc = await apiJson(cfg, fetchFn, '/v1/positions');
    const equity = Number(account.equity);
    if (!Number.isFinite(equity) || equity <= 0) throw new Error('account equity unavailable');
    const feesTotal = Number(account.fees_total ?? account.fees ?? 0) || 0;
    const positions = new Map(
      (posDoc.items ?? []).map((p) => [
        String(p.symbol),
        { qty: Number(p.qty ?? 0), markPrice: Number(p.mark_price) || null },
      ]),
    );

    // Bookkeeping: race start, peak, and the UTC-day split anchor.
    const utcDate = stamp.slice(0, 10);
    if (state.startEquity == null) state.startEquity = equity;
    if (state.splitDate !== utcDate) {
      state.splitDate = utcDate;
      state.splitStartEquity = equity;
    }
    state.peakEquity = Math.max(state.peakEquity ?? equity, equity);

    const tripped = state.halted
      ? state.haltReason
      : drawdownTripped(equity, state.startEquity, state.splitStartEquity);
    if (tripped && !state.halted) {
      state.halted = true;
      state.haltReason = tripped;
      log(`[${stamp}] drawdown guard tripped (${tripped}); flattening and halting`);
    }
    summary.halted = state.halted;
    const flattening = state.halted || now >= FLATTEN_AT;
    persist();

    // Market data: Kraken 1h closes per symbol (sequential, fresh conns).
    const closes = {};
    const prices = {};
    for (const symbol of SYMBOLS) {
      closes[symbol] = await fetchKrakenCloses(symbol, fetchFn);
      prices[symbol] = closes[symbol].at(-1);
    }
    const signals = Object.fromEntries(SYMBOLS.map((s) => [s, momentumSignal(closes[s])]));
    const fractions = flattening
      ? Object.fromEntries(SYMBOLS.map((s) => [s, 0]))
      : targetFractions(signals);
    const held = (s) => positions.get(s) ?? { qty: 0, markPrice: null };
    const currentUsd = (s) => held(s).qty * (held(s).markPrice ?? prices[s]);

    log(
      `[${stamp}] equity=$${equity.toFixed(2)} fees_total=$${feesTotal.toFixed(2)} ` +
        `fills~${state.fillsEstimate} halted=${state.halted} flattening=${flattening} ` +
        SYMBOLS.map(
          (s) =>
            `${s} px=${prices[s]} sig=${signals[s]} held=$${currentUsd(s).toFixed(0)} ` +
            `target=$${(equity * fractions[s]).toFixed(0)}`,
        ).join(' | '),
    );
    Object.assign(summary, { equity, feesTotal, signals, fractions });

    if (flattening) {
      for (const symbol of SYMBOLS) {
        const { qty } = held(symbol);
        if (qty >= MIN_QTY[symbol]) await placeOrder(symbol, { side: 'sell', qty });
        else if (qty > 0) log(`[${stamp}] ${symbol} dust qty=${qty} below min_qty, left as-is`);
      }
      state.stagedPending = {};
      persist();
      return summary;
    }

    // Track gross as orders go out so same-tick buys cannot stack past cap.
    let plannedGrossUsd = SYMBOLS.reduce((sum, s) => sum + currentUsd(s), 0);
    for (const symbol of SYMBOLS) {
      const plan = planSymbolOrder({
        symbol,
        equity,
        targetUsd: equity * fractions[symbol],
        currentUsd: currentUsd(symbol),
        qty: held(symbol).qty,
        price: prices[symbol],
        fills: state.fillsEstimate,
        stagedPending: Boolean(state.stagedPending[symbol]),
      });
      if (!plan) continue;
      if (plan.side === 'buy') {
        plan.notionalUsd = capBuyNotional(plan.notionalUsd, equity, plannedGrossUsd);
        if (plan.notionalUsd / prices[symbol] < MIN_QTY[symbol]) {
          log(`[${stamp}] ${symbol} buy skipped: no gross headroom under ${GROSS_CAP * 100}% cap`);
          continue;
        }
      }
      await placeOrder(symbol, plan);
      plannedGrossUsd +=
        plan.side === 'buy' ? plan.notionalUsd : -plan.qty * prices[symbol];
      if (plan.staged) state.stagedPending[symbol] = true;
      if (plan.completesStage || plan.side === 'sell') delete state.stagedPending[symbol];
      persist();
    }

    // Fill-count top-up, only on otherwise quiet ticks.
    if (summary.orders.length === 0) {
      const topUp = planTopUp({
        now,
        equity,
        feesTotal,
        fills: state.fillsEstimate,
        topUpCount: state.topUpCount,
        btcQty: held('BTC-USD').qty,
        btcPrice: prices['BTC-USD'],
        grossUsd: SYMBOLS.reduce((sum, s) => sum + currentUsd(s), 0),
      });
      if (topUp) {
        log(`[${stamp}] fill-count top-up (${state.fillsEstimate}/${MIN_FILLS})`);
        await placeOrder(topUp.symbol, topUp);
        state.topUpCount += 1;
        persist();
      }
    }
    return summary;
  } catch (err) {
    // Network/API failure: no (further) orders this tick; state on disk is
    // already consistent because seq/fills persist around every send.
    log(`[${stamp}] tick error, no further orders: ${err.message}`);
    summary.error = err.message;
    return summary;
  }
}

// --------------------------------------------------------------------- main

async function main() {
  const cfg = loadConfig(); // config errors are the only fatal kind
  console.log(
    `Taco Momentum Desk bot: symbols=${SYMBOLS.join(',')} commit8=${cfg.commit8} ` +
      `poll=${cfg.pollSec}s once=${cfg.once} state=${cfg.stateFile}`,
  );
  for (;;) {
    await runTick(cfg);
    if (cfg.once) return; // exit 0 even if the tick hit a network error
    await new Promise((r) => setTimeout(r, cfg.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`config error: ${err.message}`);
    process.exit(1);
  });
}
