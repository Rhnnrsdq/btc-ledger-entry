// BTC Ledger entry: dual-EMA trend following per asset, with a portfolio-wide drawdown brake.
// Reads one candle line per 15-minute step per asset on stdin and answers exactly one decision line for it,
// in lockstep, until stdin closes. No imports, no randomness, no clock: the same input always yields the same
// decisions. Prices are exact integer strings in pBTC (10^-12 BTC per whole unit); money is kept in BigInt.
//
// Per asset, independently:
//   - EMA(12) and EMA(48) over that asset's closes, each updated on that asset's candle only.
//   - Flat + fast EMA above slow EMA + close above slow EMA  -> buy 33% of total holdings.
//   - Holding + close below 98% of slow EMA                  -> sell the whole position (pct 100).
//   - After an exit, no new entry in that asset for 8 of its candles.
// Portfolio brake: the bot replays its own fills (buy spend = floor(E*N/100) at the decision, filled at the next
// candle's open with the 0.3% fee; sells likewise), marks equity at each step's closes, and if equity drops 4.5%
// or more below its running peak it flattens everything and stays out for 48 steps. The brake re-arms only after
// equity makes a new low below the level where it last fired.

const STEP_MS = 15 * 60_000;
const BUY_PCT = 33;
const SELL_PCT = 100;
const FAST_N = 12;
const SLOW_N = 48;
const EXIT_MULT = 0.98;
const BRAKE_PCT = 450n; // hundredths of a percent: 4.5%
const COOLDOWN_STEPS = 8;
const BRAKE_STEPS = 48;
const PBT = 1_000_000_000_000n; // pBTC per BTC
const HOLD = { action: 'hold' } as const;

interface Pending {
  side: 'buy' | 'sell';
  t: number;
  spend: bigint; // buy: BTC (pBTC) to commit at the fill's open
  qty: bigint; // sell: whole units to sell
}

interface AssetState {
  fast: number | null;
  slow: number | null;
  close: bigint | null;
  qty: bigint;
  pending: Pending | null;
  candleIdx: number;
  lastExit: number;
}

const states = new Map<string, AssetState>();
let cash = 1_000_000_000_000n;
let curStepT = -1;
let stepIdx = -1;
let peak: bigint | null = null;
let brakedUntil = -1;
let lastTrigger: bigint | null = null;

/** Total holdings E: cash plus every position at its latest close, in pBTC. */
function equity(): bigint {
  let e = cash;
  for (const a of states.values()) {
    if (a.qty > 0n && a.close !== null) e += (a.qty * a.close) / PBT;
  }
  return e;
}

/** Close out the finished step: update the running peak and fire the brake when the drawdown is deep enough. */
function markStep(): void {
  const e = equity();
  if (peak === null || e > peak) peak = e;
  if (stepIdx >= brakedUntil && peak !== null) {
    const dd = e * 10000n <= peak * (10000n - BRAKE_PCT);
    const fresh = lastTrigger === null || e < lastTrigger;
    if (dd && fresh) {
      peak = e;
      lastTrigger = e;
      brakedUntil = stepIdx + BRAKE_STEPS;
    }
  }
}

/**
 * The decision for one candle line. Fills the order decided on this asset's previous line when this is the very
 * next step, updates the EMAs, then chooses buy / sell / hold. A line that cannot be read is answered hold.
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tms = t as number;
  let a = states.get(asset);
  if (a === undefined) {
    a = { fast: null, slow: null, close: null, qty: 0n, pending: null, candleIdx: -1, lastExit: -1_000_000 };
    states.set(asset, a);
  }

  // A new step: mark the previous step's closes for the brake before deciding anything in this one.
  if (tms !== curStepT) {
    if (curStepT >= 0) markStep();
    curStepT = tms;
    stepIdx++;
  }

  const o = BigInt(open);
  const k = BigInt(close);

  // The order decided on this asset's previous candle fills at this candle's open if this is the next step.
  if (a.pending !== null) {
    const p = a.pending;
    if (tms === p.t + STEP_MS && o > 0n) {
      if (p.side === 'buy') {
        const net = (p.spend * 9970n) / 10000n;
        const qty = (net * PBT) / o;
        if (qty > 0n) {
          cash -= p.spend;
          a.qty += qty;
        }
      } else {
        const value = (p.qty * o) / PBT;
        cash += (value * 9970n) / 10000n;
        a.qty -= p.qty;
      }
    }
    a.pending = null;
  }

  a.candleIdx++;
  const px = Number(close);
  if (a.fast === null || a.slow === null) {
    a.fast = px;
    a.slow = px;
  } else {
    a.fast += ((px - a.fast) * 2) / (FAST_N + 1);
    a.slow += ((px - a.slow) * 2) / (SLOW_N + 1);
  }
  a.close = k;
  const slow = a.slow;
  const e = equity();
  const braked = stepIdx < brakedUntil;

  if (a.qty > 0n) {
    // Exit: the brake flattens everything, otherwise a deep break below the slow EMA closes the position.
    if (braked || px < slow * EXIT_MULT) {
      let qty = (e * PBT) / k; // pct 100 of total holdings, in units
      if (qty >= a.qty) qty = a.qty;
      if (qty > 0n) {
        a.pending = { side: 'sell', t: tms, spend: 0n, qty };
        a.lastExit = a.candleIdx;
        return { action: 'sell', pct: SELL_PCT };
      }
    }
    return HOLD;
  }

  // Flat: no entries while the brake holds us out, nor during the post-exit cooldown.
  if (braked) return HOLD;
  if (a.lastExit >= 0 && a.candleIdx - a.lastExit < COOLDOWN_STEPS) return HOLD;
  if (a.fast > slow && px > slow) {
    const spend = (e * BigInt(BUY_PCT)) / 100n;
    if (spend > 0n) {
      a.pending = { side: 'buy', t: tms, spend, qty: 0n };
      return { action: 'buy', pct: BUY_PCT };
    }
  }
  return HOLD;
}

/** Every line of stdin, split on "\n" alone; each is answered before the next is read. */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
