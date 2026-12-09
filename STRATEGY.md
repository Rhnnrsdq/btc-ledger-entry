# Strategy: dual-EMA trend following with a portfolio drawdown brake

## What the bot sees

The bot reads one JSON line per 15-minute candle, one line per asset and step (ETH, SOL, RAY, in that order;
an asset with no candle that step simply gets no line). Every line gets exactly one answer: `hold`, `buy pct`,
or `sell pct`, where `pct` (20–100) is a whole percent of *total* holdings — cash plus every position valued at
its latest close. Prices are exact integer strings in pBTC, so all arithmetic is done in `BigInt`; no float ever
touches a price.

## Indicators

For each asset, independently, the bot keeps a stateful pair of exponential moving averages over that asset's
closes only: a **fast EMA (period 12)** and a **slow EMA (period 48)**. Both are seeded with the first close seen
and updated with the standard `EMA += (close − EMA) · 2 / (n + 1)` recursion. A slow EMA is the bot's notion of
the asset's trend; the fast one tells it whether momentum currently agrees.

## Entry

While holding none of an asset, a buy is sent when **both** conditions hold:

- fast EMA **>** slow EMA, and
- the current close is **above** the slow EMA.

The order spends **33% of total holdings** (floor of `equity × 33 / 100`). Fills land at the asset's *next*
candle open with the 0.3% fee. An asset is never bought while already held.

## Exit

While holding an asset, the bot sells the whole position (pct 100) when the close falls **below 98% of the slow
EMA**. A sell of pct 100 is computed as `floor(equity × 1e12 / close)` units and clipped to the position size, so
it always closes the asset out.

## Cooldown

After any exit in an asset, that asset is off-limits for **8 of its own candles**. This keeps the bot from
re-entering into the tail of the same drawdown it just stepped out of, and quietly reduces fee churn.

## Portfolio brake

The bot does not trust the harness to tell it what it holds — it replays its own fills. Because it knows every
candle, it can apply the exact fill rules itself: a decided buy debits `floor(E × pct / 100)` and adds
`floor(floor(spend × 9970 / 10000) × 1e12 / open)` units at the next open; a decided sell credits
`floor(floor(qty × open / 1e12) × 9970 / 10000)`. At the close of each 15-minute step it marks **equity**
(cash plus positions at latest closes) and maintains a running peak.

If equity falls **4.5% or more below that peak**, the brake fires:

1. Every open position is sold (pct 100) — the exit rule is overridden for the whole book.
2. The bot stays out of the market for **48 steps**; no entries are placed during that window.
3. The peak is reset to the level at which the brake fired, and the brake **cannot fire again** until equity
   prints a *new low below the level where it last triggered*.

That last clause matters: without it, a flat 4.5% braking band would re-fire every step of a slow bleed and the
bot would never take a position again. Requiring a fresh low means one brake per new drawdown leg.

## Risk behaviour, in sum

- At most one position per asset, ever, and never more than three at once.
- Position sizing is 33% of *total* holdings, so with three assets fully invested cash still cushions the book.
- The 98% exit band is deliberately loose relative to the fast signal: it lets a winner run through normal noise
  and only cuts on a real break of the trend, not on every wiggle.
- The brake is the outer safety net: it caps the book's realised peak-to-trough excursion at roughly 4.5% plus
  whatever a single step's slippage can add between the decision and the fill, at the cost of sitting out 48
  steps after.

## Determinism

No imports, no clock, no randomness, no network. Every decision is a pure function of the lines read so far, and
every line is answered before the next is read. Two identical runs produce identical metrics.
