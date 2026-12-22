// Unit tests for bot.mjs / bind.mjs. No network, no real orders:
// the tick test injects a mock fetch and in-memory state.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  capBuyNotional,
  drawdownTripped,
  floorQty,
  formatQty,
  freshState,
  momentumSignal,
  parseKrakenCloses,
  planSymbolOrder,
  planTopUp,
  runTick,
  targetFractions,
} from './bot.mjs';
import { computeBindNonce, resolveLimitPrice, toLowerBase32 } from './bind.mjs';

const rising = Array.from({ length: 30 }, (_, i) => 100 + i); // steady uptrend
const falling = Array.from({ length: 30 }, (_, i) => 130 - i);
const flat = Array.from({ length: 30 }, () => 100);

test('momentumSignal: long only on aligned uptrend', () => {
  assert.equal(momentumSignal(rising), 1);
  assert.equal(momentumSignal(falling), 0);
  assert.equal(momentumSignal(flat), 0);
  assert.equal(momentumSignal(rising.slice(0, 10)), 0); // not enough history
});

test('targetFractions: equal weight under gross/per-symbol caps', () => {
  assert.deepEqual(targetFractions({ 'BTC-USD': 1, 'ETH-USD': 0, 'SOL-USD': 0 }), {
    'BTC-USD': 0.3,
    'ETH-USD': 0,
    'SOL-USD': 0,
  });
  const all = targetFractions({ 'BTC-USD': 1, 'ETH-USD': 1, 'SOL-USD': 1 });
  assert.ok(Math.abs(all['BTC-USD'] - 0.2) < 1e-12);
  assert.ok(all['BTC-USD'] + all['ETH-USD'] + all['SOL-USD'] <= 0.6 + 1e-12);
});

test('drawdownTripped: start and split guards', () => {
  assert.equal(drawdownTripped(100000, 100000, 100000), null);
  assert.equal(drawdownTripped(95999, 100000, 96000), 'start');
  assert.equal(drawdownTripped(97499, 100000, 100000), 'split');
  assert.equal(drawdownTripped(98000, 100000, 100000), null);
});

test('planSymbolOrder: band, staging, exit, dust', () => {
  const base = { symbol: 'BTC-USD', equity: 100000, price: 100000, qty: 0, currentUsd: 0 };
  // delta inside 3% band -> nothing
  assert.equal(planSymbolOrder({ ...base, targetUsd: 2000, fills: 0, stagedPending: false }), null);
  // entry staged at 50% while fills < 10
  const t1 = planSymbolOrder({ ...base, targetUsd: 30000, fills: 0, stagedPending: false });
  assert.deepEqual([t1.side, t1.notionalUsd, t1.staged], ['buy', 15000, true]);
  // tranche 2 completes even inside the band
  const t2 = planSymbolOrder({
    ...base, targetUsd: 30000, currentUsd: 28000, qty: 0.28, fills: 1, stagedPending: true,
  });
  assert.deepEqual([t2.side, t2.notionalUsd, t2.completesStage], ['buy', 2000, true]);
  // fills satisfied -> full size at once
  const full = planSymbolOrder({ ...base, targetUsd: 30000, fills: 10, stagedPending: false });
  assert.equal(full.notionalUsd, 30000);
  // signal-off exit ignores the band
  const exit = planSymbolOrder({
    ...base, targetUsd: 0, currentUsd: 1000, qty: 0.01, fills: 3, stagedPending: false,
  });
  assert.deepEqual([exit.side, exit.qty], ['sell', 0.01]);
  // dust below min_qty is left alone
  assert.equal(
    planSymbolOrder({ ...base, targetUsd: 0, currentUsd: 3, qty: 0.00003, fills: 3, stagedPending: false }),
    null,
  );
});

test('planTopUp: hour-6 gate, fee cap, alternation', () => {
  const base = {
    equity: 100000, feesTotal: 0, fills: 4, btcQty: 0.2, btcPrice: 100000, grossUsd: 20000,
  };
  assert.equal(planTopUp({ ...base, now: Date.parse('2026-12-22T17:00Z'), topUpCount: 0 }), null);
  const buy = planTopUp({ ...base, now: Date.parse('2026-12-22T19:00Z'), topUpCount: 0 });
  assert.deepEqual([buy.side, buy.notionalUsd], ['buy', 500]);
  const sell = planTopUp({ ...base, now: Date.parse('2026-12-22T19:00Z'), topUpCount: 1 });
  assert.deepEqual([sell.side, sell.qty], ['sell', 0.005]);
  assert.equal(
    planTopUp({ ...base, now: Date.parse('2026-12-22T19:00Z'), topUpCount: 0, feesTotal: 60 }),
    null,
  ); // fees > 0.05% of equity
  assert.equal(
    planTopUp({ ...base, now: Date.parse('2026-12-22T19:00Z'), topUpCount: 0, fills: 10 }),
    null,
  );
});

test('capBuyNotional: sequential buys cannot stack past the gross cap', () => {
  assert.equal(capBuyNotional(30000, 100000, 0), 30000);
  assert.equal(capBuyNotional(30000, 100000, 45000), 15000); // 60% cap - 45k held
  assert.equal(capBuyNotional(30000, 100000, 65000), 0); // already over: no buy
});

test('qty formatting floors to 8 decimals', () => {
  assert.equal(floorQty(0.123456789), 0.12345678);
  assert.equal(formatQty(0.005), '0.005');
  assert.equal(formatQty(2), '2');
});

test('parseKrakenCloses: generic result key', () => {
  const doc = { error: [], result: { XXBTZUSD: [[1, '1', '2', '0', '100.5']], last: 1 } };
  assert.deepEqual(parseKrakenCloses(doc), [100.5]);
});

test('bind nonce: base32 vectors, format, determinism', () => {
  assert.equal(toLowerBase32(Buffer.from('f')), 'my');
  assert.equal(toLowerBase32(Buffer.from('fo')), 'mzxq');
  assert.equal(toLowerBase32(Buffer.from('foo')), 'mzxw6');
  const nonce = computeBindNonce('predicted-crypto-race-01', 'acct1', 'agt_1');
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
  assert.equal(nonce, computeBindNonce('predicted-crypto-race-01', 'acct1', 'agt_1'));
  assert.notEqual(nonce, computeBindNonce('predicted-crypto-race-01', 'acct1', 'agt_2'));
  assert.equal(resolveLimitPrice('BTC-USD', {}), '1');
  assert.equal(resolveLimitPrice('ETH-USD', { REFERENCE_PRICE: '3000' }), '600.00');
});

// ------------------------------------------------------------ mocked tick

function mockFetch({ closesByPair, positions = [], equity = 100000 }) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    calls.push({ url, init });
    const json = (doc) => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify(doc),
      json: async () => doc,
    });
    if (url.includes('api.kraken.com')) {
      const pair = new URL(url).searchParams.get('pair');
      const closes = closesByPair[pair];
      const key = { XBTUSD: 'XXBTZUSD', ETHUSD: 'XETHZUSD', SOLUSD: 'SOLUSD' }[pair];
      return json({
        error: [],
        result: { [key]: closes.map((c, i) => [i, '0', '0', '0', String(c)]), last: 0 },
      });
    }
    if (url.endsWith('/v1/account')) return json({ equity, fees_total: 0 });
    if (url.endsWith('/v1/positions')) return json({ items: positions });
    if (url.endsWith('/v1/orders')) return json({ order: { status: 'filled' }, receipt: {} });
    throw new Error(`unexpected url ${url}`);
  };
  return { fetchFn, calls };
}

const cfg = {
  apiKey: 'test-key-not-real',
  commit8: 'abcdef12',
  baseUrl: 'https://api.predicted.gg',
  once: true,
  stateFile: '/nonexistent/state.json',
  pollSec: 900,
};

test('runTick: staged BTC entry, tagged order, seq persisted before send', async () => {
  const btc = Array.from({ length: 30 }, (_, i) => 90000 + i * 200); // uptrend
  const { fetchFn, calls } = mockFetch({
    closesByPair: { XBTUSD: btc, ETHUSD: flat.map(() => 3000), SOLUSD: flat.map(() => 200) },
  });
  let state = freshState();
  const savedSeqs = [];
  const summary = await runTick(cfg, {
    fetchFn,
    now: Date.parse('2026-12-22T13:00:00Z'),
    log: () => {},
    loadState: () => state,
    saveState: (s) => {
      state = JSON.parse(JSON.stringify(s));
      savedSeqs.push(s.seq);
    },
  });
  assert.equal(summary.error, undefined);
  assert.equal(summary.orders.length, 1);
  assert.equal(summary.orders[0].clientOrderId, 'mf1.abcdef12.1');
  const orderCall = calls.find((c) => c.url.endsWith('/v1/orders'));
  const body = JSON.parse(orderCall.init.body);
  assert.deepEqual(
    [body.symbol, body.side, body.type, body.asset_class, body.time_in_force, body.notional],
    ['BTC-USD', 'buy', 'market', 'crypto', 'gtc', '15000.00'], // 50% of 30% cap
  );
  assert.ok(savedSeqs.includes(1)); // counter persisted around the send
  assert.equal(state.fillsEstimate, 1);
  assert.equal(state.stagedPending['BTC-USD'], true);
  // every request asks for a fresh connection (egress-proxy workaround)
  assert.ok(calls.every((c) => (c.init.headers ?? {}).connection === 'close'));
});

test('runTick: flatten deadline sells everything, no entries', async () => {
  const { fetchFn, calls } = mockFetch({
    closesByPair: {
      XBTUSD: rising.map((c) => c * 1000),
      ETHUSD: flat.map(() => 3000),
      SOLUSD: flat.map(() => 200),
    },
    positions: [{ symbol: 'BTC-USD', qty: '0.1', mark_price: '100000' }],
  });
  let state = { ...freshState(), seq: 7, fillsEstimate: 9 };
  const summary = await runTick(cfg, {
    fetchFn,
    now: Date.parse('2026-12-23T11:35:00Z'),
    log: () => {},
    loadState: () => state,
    saveState: (s) => {
      state = JSON.parse(JSON.stringify(s));
    },
  });
  assert.equal(summary.orders.length, 1);
  const body = JSON.parse(calls.find((c) => c.url.endsWith('/v1/orders')).init.body);
  assert.deepEqual([body.side, body.qty, body.client_order_id], ['sell', '0.1', 'mf1.abcdef12.8']);
});

test('runTick: network failure logs and places no orders', async () => {
  const summary = await runTick(cfg, {
    fetchFn: async () => {
      throw new Error('socket hang up');
    },
    now: Date.parse('2026-12-22T13:00:00Z'),
    log: () => {},
    loadState: () => freshState(),
    saveState: () => {},
  });
  assert.equal(summary.orders.length, 0);
  assert.match(summary.error, /socket hang up/);
});
