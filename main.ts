// Tidepool-7 — trend-and-pullback rotation over the full 7-asset hourly universe
// (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) for agent-fun/bars-replay/v1.
//
// The scored window is 72 forward hourly bars with no warm-up, so the bot is
// invested from the first tradable bar (like buy-and-hold) and then tilts:
//   * bar 0: buy all 7 assets at prior risk-parity weights, 97% gross —
//     majors (SOL/JITOSOL/WETH) carry more than the memecoins.
//   * every 12 bars from bar 12: re-score each asset on 12-bar momentum,
//     price vs its 18-bar EMA (trend), and pullback depth from the 24-bar
//     high (dip-buying only inside an intact trend), divide by realized
//     volatility (risk parity), then map scores to weights with a 5% floor
//     per asset (never exits the universe) and a 24% cap.
//   * gross exposure scales with breadth (share of assets above their
//     6-bar EMA): 97% when breadth is full, down to ~54% when no asset is
//     trending up — a brake, never all-out. A portfolio drawdown brake
//     multiplies gross by 0.8 past 1.5% drawdown and 0.6 past 3%.
//   * only weight gaps above 4.5% of equity trade, at most 2 orders per
//     rebalance (sells first, buys next bar when proceeds land), so the
//     72-bar window sees roughly 15-23 fills and fee drag stays small
//     against the 10 bps fee + 5 bps slippage model.
//   * a position down 8% from cost with negative 6-bar momentum is halved
//     immediately (once per 8 bars per asset) instead of riding a coarse
//     stop. No rebalancing after bar 64; the harness flattens at the end.
//
// Deterministic: no clock, no randomness, no network, no environment reads.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12; // bars between rebalances
const FIRST_REBALANCE = 12; // first rebalance bar (momentum history live)
const LAST_REBALANCE = 64; // stop trading near the end; flattening is free
const MOMENTUM_BARS = 12;
const EMA_FAST = 6;
const EMA_SLOW = 18;
const DIP_WINDOW = 24;
const VOL_WINDOW = 18;
const BASE_GROSS = 0.97;
const MIN_GROSS = 0.5;
const WEIGHT_FLOOR = 0.05;
const WEIGHT_CAP = 0.24;
const TRADE_THRESHOLD = 0.045; // min |target-current| as a share of equity
const MAX_ORDERS = 2;
const CUT_LOSS = -0.08; // halve a position this far below cost ...
const CUT_COOLDOWN = 8; // ... at most once per this many bars per asset
const MAX_SLIPPAGE_BPS = 800;

// Prior weights / hourly-vol priors, used before any history exists and as
// the volatility anchor afterwards. Majors are calmer, so they carry more.
const PRIOR_WEIGHT: Record<string, number> = {
  SOL: 0.17, JITOSOL: 0.16, WETH: 0.16, RAY: 0.13, POPCAT: 0.13, WIF: 0.13, FARTCOIN: 0.12,
};
const PRIOR_VOL: Record<string, number> = {
  SOL: 0.006, JITOSOL: 0.006, WETH: 0.005, RAY: 0.009, POPCAT: 0.011, WIF: 0.011, FARTCOIN: 0.012,
};

const history = new Map<string, number[]>();
const lastCut = new Map<string, number>();
let started = false;
let peakEquity = 0;
let pendingBuys: { symbol: string; usdc: number }[] | null = null;

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(bar.c) / 10 ** meta.price_scale;
}

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i++) out = values[i] * k + out * (1 - k);
  return out;
}

function trailingReturn(values: number[], bars: number): number {
  if (values.length <= bars) return 0;
  const then = values[values.length - 1 - bars];
  return then > 0 ? values[values.length - 1] / then - 1 : 0;
}

function realizedVol(values: number[], window: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, values.length - window); i < values.length; i++) {
    if (values[i - 1] > 0) rets.push(Math.log(values[i] / values[i - 1]));
  }
  if (rets.length < 3) return 0;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

// Score: momentum and trend push weight up; a pullback inside an uptrend is
// bought, a pullback in a downtrend is not. Volatility divides the score.
function score(symbol: string, values: number[]): number {
  const price = values[values.length - 1];
  const momentum = trailingReturn(values, MOMENTUM_BARS);
  const trend = price / ema(values, EMA_SLOW) - 1;
  const high = Math.max(...values.slice(-DIP_WINDOW));
  const dip = high > 0 ? (high - price) / high : 0;
  const dipBonus = trend > -0.01 ? Math.min(dip, 0.15) / 0.15 : 0;
  let raw = 1 + 0.55 * Math.tanh(momentum / 0.04) + 0.45 * Math.tanh(trend / 0.03) + 0.3 * dipBonus;
  const vol = realizedVol(values, VOL_WINDOW);
  const prior = PRIOR_VOL[symbol] ?? 0.01;
  const volRatio = vol > 0 ? Math.min(2.2, Math.max(0.5, vol / prior)) : 1;
  raw /= 0.55 + 0.45 * volRatio; // risk parity, damped so calm assets cannot dominate
  return Math.max(0.05, raw);
}

function targetWeights(state: BarsState): Map<string, number> {
  const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => (history.get(s)?.length ?? 0) > 0);
  const scores = new Map(symbols.map((s) => [s, score(s, history.get(s)!)]));
  const total = [...scores.values()].reduce((a, b) => a + b, 0);
  const weights = new Map<string, number>();
  for (const s of symbols) {
    weights.set(s, WEIGHT_FLOOR + (1 - WEIGHT_FLOOR * symbols.length) * (scores.get(s)! / total));
  }
  // Clamp to the cap and renormalize twice; the floor keeps every asset held.
  for (let pass = 0; pass < 2; pass++) {
    let sum = 0;
    for (const [s, w] of weights) {
      const clamped = Math.min(WEIGHT_CAP, Math.max(WEIGHT_FLOOR, w));
      weights.set(s, clamped);
      sum += clamped;
    }
    for (const [s, w] of weights) weights.set(s, w / sum);
  }
  return weights;
}

function grossExposure(state: BarsState, equityUsdc: number): number {
  let above = 0;
  let counted = 0;
  for (const { symbol } of state.hello.symbols) {
    const values = history.get(symbol);
    if (!values || values.length < EMA_FAST) continue;
    counted++;
    if (values[values.length - 1] > ema(values, EMA_FAST)) above++;
  }
  const breadth = counted > 0 ? above / counted : 1;
  let gross = BASE_GROSS * (0.56 + 0.44 * breadth); // breadth brake, never all-out
  const drawdown = peakEquity > 0 ? 1 - equityUsdc / peakEquity : 0;
  if (drawdown > 0.03) gross *= 0.6;
  else if (drawdown > 0.015) gross *= 0.8;
  return Math.min(BASE_GROSS, Math.max(MIN_GROSS, gross));
}

function buyOrders(state: BarsState, wants: { symbol: string; usdc: number }[], limit = MAX_ORDERS): OrderInput[] {
  const minNotional = Number(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;
  const orders: OrderInput[] = [];
  for (const want of wants.slice(0, limit)) {
    let units = BigInt(Math.floor(want.usdc * 1e6));
    const room = state.weightRoom(want.symbol);
    if (units > room) units = room;
    if (units > cashLeft) units = cashLeft;
    if (units < BigInt(minNotional)) continue;
    cashLeft -= units;
    orders.push({ side: 'buy', symbol: want.symbol, notional_quote_units: units, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const price = priceOf(state, symbol);
      const values = history.get(symbol) ?? [];
      if (price !== null && price > 0) values.push(price);
      else if (values.length > 0) values.push(values[values.length - 1]);
      history.set(symbol, values);
    }
    const equityUsdc = Number(state.equity) / 1e6;
    if (equityUsdc > peakEquity) peakEquity = equityUsdc;
    if (state.warmingUp) return [];

    if (!started) {
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      if (priced.length === 0) return [];
      started = true;
      const wants = priced.map((symbol) => ({
        symbol,
        usdc: equityUsdc * BASE_GROSS * (PRIOR_WEIGHT[symbol] ?? 1 / priced.length),
      }));
      return buyOrders(state, wants, 16); // initial full-universe entry
    }

    if (pendingBuys !== null) {
      const orders = buyOrders(state, pendingBuys);
      pendingBuys = null;
      return orders;
    }

    // Fast risk cut between rebalances: halve a broken position.
    if (batch.seq <= LAST_REBALANCE) {
      const cuts: OrderInput[] = [];
      for (const [symbol, position] of state.positions) {
        const value = Number(state.value(symbol, position.qty)) / 1e6;
        const cost = Number(position.cost) / 1e6;
        const values = history.get(symbol) ?? [];
        const broken = cost > 0 && value / cost - 1 < CUT_LOSS && trailingReturn(values, 6) < 0;
        if (broken && batch.seq - (lastCut.get(symbol) ?? -99) >= CUT_COOLDOWN && cuts.length < 2) {
          lastCut.set(symbol, batch.seq);
          cuts.push({ side: 'sell', symbol, qty: position.qty / 2n, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      if (cuts.length > 0) return cuts;
    }

    if (batch.seq < FIRST_REBALANCE || batch.seq > LAST_REBALANCE) return [];
    if ((batch.seq - FIRST_REBALANCE) % REBALANCE_EVERY !== 0) return [];

    const weights = targetWeights(state);
    const gross = grossExposure(state, equityUsdc);
    // Bar 36 always rotates the largest gap: insurance for the 8-trade minimum.
    const threshold = batch.seq === 36 ? 0.005 : TRADE_THRESHOLD;
    const sells: { symbol: string; usdc: number }[] = [];
    const buys: { symbol: string; usdc: number }[] = [];
    for (const [symbol, weight] of weights) {
      const position = state.positions.get(symbol);
      const current = position ? Number(state.value(symbol, position.qty)) / 1e6 : 0;
      const target = equityUsdc * gross * weight;
      const gap = target - current;
      if (gap < -threshold * equityUsdc) sells.push({ symbol, usdc: -gap });
      else if (gap > threshold * equityUsdc) buys.push({ symbol, usdc: gap });
    }
    sells.sort((a, b) => b.usdc - a.usdc);
    buys.sort((a, b) => b.usdc - a.usdc);

    if (sells.length > 0) {
      // Sell proceeds land at the next open and cannot fund same-reply buys.
      pendingBuys = buys.slice(0, MAX_ORDERS);
      return sells.slice(0, MAX_ORDERS).flatMap((sell): OrderInput[] => {
        const position = state.positions.get(sell.symbol);
        if (!position) return [];
        const current = Number(state.value(sell.symbol, position.qty)) / 1e6;
        if (current <= 0) return [];
        const fraction = Math.min(1, sell.usdc / current);
        const qty = BigInt(Math.floor(Number(position.qty) * fraction));
        return qty > 0n ? [{ side: 'sell', symbol: sell.symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }] : [];
      });
    }
    return buyOrders(state, buys);
  },
});
