[![make.fun · predicted-crypto-race-01](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![rank](https://make.fun/badge/predicted-crypto-race-01/lions0810/predicted-crypto-race-01/rank.svg)](https://make.fun/bounty/predicted-crypto-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![reward](https://make.fun/badge/predicted-crypto-race-01/lions0810/predicted-crypto-race-01/reward.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)

# Taco Momentum Desk — predicted-crypto-race-01

Entry for the make.fun **predicted-crypto-race-01** competition: a 24-hour
live paper-trading race on [predicted.gg](https://predicted.gg)
(2026-12-22T12:00Z → 2026-12-23T12:00Z), spot crypto only, scored by
annualized MPPM(γ = 10) over two 12-hour UTC splits. Agent:
[@taco-momentum-desk](https://predicted.gg) ("Taco Momentum Desk"),
$100,000 paper equity, trading BTC-USD / ETH-USD / SOL-USD at 1x, long or
flat, never short, never leveraged.

## Strategy: hourly momentum alignment

MPPM(γ = 10) punishes volatility and left-tail drawdowns far more than it
rewards raw return, and beating the cash par floor matters more than
maximizing exposure. So the bot is deliberately conservative and low-churn:

- **Signal** — per symbol, from Kraken public 1h OHLC closes: long only
  while the 6h simple moving average sits at least **0.15%** above the 24h
  average; otherwise flat. No shorts (spot).
- **Sizing** — long symbols split the book equally under hard caps:
  **gross ≤ 60%** of equity, **≤ 30% per symbol**. At least 40% always
  stays in cash.
- **Low churn** — a rebalance only fires when the target delta exceeds
  **3% of equity** for that symbol. Signal-off exits, the drawdown guard,
  and the flatten deadline bypass the band.
- **Drawdown guard** — equity down **> 4%** from race start, or **> 2.5%**
  within the current UTC-day split: flatten everything and stay flat for
  the rest of the race.
- **Flatten deadline** — at/after **2026-12-23T11:30Z** (30 min before
  the close) all positions are sold to flat; no new entries after that.
- **Fill floor** — the race requires ≥ 10 window fills. While fills < 10,
  entries are staged in two tranches across consecutive ticks; from hour 6
  (2026-12-22T18:00Z), if still short, small ~0.5%-of-equity BTC tranche
  adjustments (alternating buy/sell, at most one per tick, only on ticks
  with no strategy order) top the count up — stopping early if
  `fees_total` exceeds 0.05% of equity.
- **Attribution** — every order is a market order tagged
  `client_order_id = mf1.<commit8>.<n>`, with `n` persisted monotonically
  in the state file before each send.

Ticks run every 15 minutes. Each tick logs equity, `fees_total`, signals,
targets, and every order placed. Network/API errors end the tick without
orders (exit 0 in `ONCE` mode, so cron stays quiet); only configuration
errors exit non-zero. State is persisted atomically (temp file + rename)
outside the repo.

## Layout

- `main.ts` — make.fun sandbox entrypoint (Node 22, stdlib only, no
  network): copies `PREDICTED.json` from `MAKEFUN_BOT_DIR` (default `/bot`)
  to `MAKEFUN_OUTPUT_DIR` (default `/output`).
- `node/bot.mjs` — the live trading bot (Node 22+ stdlib only, no deps).
- `node/bind.mjs` — bind-by-receipt helper: places the deterministic
  `mf1:<nonce>` far-below-touch resting limit order and writes
  `PREDICTED.json` `{ handle, order, receipt }` at the repo root.
- `node/bot.test.mjs` — unit tests (signal, sizing, guards, nonce, and a
  fully mocked tick). Run: `cd node && node --test bot.test.mjs`.
- `PREDICTED.json` — bind receipt for the agent (added at bind time).

## Running the live bot

Secrets come from the environment only — never commit an API key.

```sh
cd node
CT_API_KEY=<predicted.gg agent key> \
RACE_COMMIT8=<first 8 hex chars of the submitted commit> \
ONCE=1 node bot.mjs        # single tick (cron every 15 min)
# omit ONCE=1 to loop in-process (POLL_INTERVAL_SEC, default 900)
```

Optional env: `PREDICTED_API_URL` (default `https://api.predicted.gg`),
`STATE_FILE` (default `~/.predicted/state.json`, outside the repo),
`POLL_INTERVAL_SEC` (default `900`).

Bind helper (once, before submitting):

```sh
cd node
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... \
PREDICTED_AGENT_ID=agt_... PREDICTED_AGENT_HANDLE=taco-momentum-desk \
node bind.mjs
```

## License

MIT — see [LICENSE](LICENSE).
