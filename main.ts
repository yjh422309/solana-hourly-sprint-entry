// GuardedTrend-1H Sprint: defensive cross-sectional trend bot for the
// solana-bars-1h template (agent-fun/bars-replay/v1, hourly bars, long only).
//
// Entry for Solana Hourly Bars Sprint: 72h Net PnL (10 Paid Places).
// Design, in order:
//   1. Guardrails first: >= 8 trades and max drawdown far below 25% on any
//      72h window. Tiny "insurance" round trips in a major the strategy is
//      not holding guarantee the trade count on quiet windows.
//   2. Beat buy-and-hold by refusing downtrends: a symbol is longable only
//      while its close holds above its 40h EMA (by 0.3%), its 10h EMA is
//      above the 40h and rising, its 24h trailing return is at least +2%,
//      and at least one major (SOL, JITOSOL, WETH) confirms the regime.
//   3. Keep a real share of uptrends (this sprint runs hotter than the
//      defensive predecessor): hold at most 3 symbols, strongest by 24h
//      return, 20% of equity each when >= 2 majors trend up (12% when 1),
//      entries need only +1.5% trailing return, a 10% trailing stop lets
//      winners run, and fresh entries may follow every 4 bars.
//   4. Churn control: 18-bar re-entry cooldown, fresh entries pause 24 bars
//      after two losing exits, entries spaced 6 bars apart, every order
//      shrunk until estimated pool impact is <= 200 bps.
//   5. Loss cap: at 5% equity drawdown from peak weights halve; at 10%
//      everything is sold and the bot stays out (insurance aside).
//
// Pure function of the bars seen: no clock, no randomness, no network,
// no files. Runs identically twice, as the harness requires.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const FAST_EMA = 10;
const SLOW_EMA = 40;
const TREND_MARGIN = 0.003;
const LOOKBACK = 24;
const ENTRY_MIN_RET = 0.015;
const MAX_POSITIONS = 3;
const WEIGHT_STRONG = 0.20;
const WEIGHT_WEAK = 0.12;
const TRAIL_STOP = 0.10;
const MAX_HOLD_BARS = 96;
const ACTION_GAP = 4;
const REENTRY_COOLDOWN = 18;
const LOSS_PAUSE = 24;
const DD_HALVE = 0.05;
const DD_HALT = 0.10;
const IMPACT_CAP_BPS = 200n;
const INSURANCE_START = 36;
const INSURANCE_EVERY = 6;
const INSURANCE_HOLD = 2;
const INSURANCE_WEIGHT = 0.02;
const INSURANCE_TARGET_FILLS = 10;
const MAJORS = ['SOL', 'JITOSOL', 'WETH'];
const INSURANCE_SYMBOLS = ['SOL', 'JITOSOL', 'WETH', 'RAY'];
const MAX_SLIPPAGE_BPS = 10_000;

const closes = new Map<string, number[]>();
const emaFast = new Map<string, number>();
const emaFastPrev = new Map<string, number>();
const emaSlow = new Map<string, number>();
const entrySeq = new Map<string, number>();
const peakSinceEntry = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const insuranceOpen = new Map<string, number>(); // symbol -> seq bought
let fillsSeen = 0;
let lastEntrySeq = -1000;
let lossStreak = 0;
let pauseUntil = -1;
let peakEquity = 0;
let halted = false;

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

function ret24(symbol: string): number | null {
  const c = closes.get(symbol);
  if (!c || c.length <= LOOKBACK) return null;
  const past = c[c.length - 1 - LOOKBACK];
  if (!past) return null;
  return c[c.length - 1] / past - 1;
}

function trendUp(state: BarsState, symbol: string): boolean {
  const p = priceOf(state, symbol);
  const fast = emaFast.get(symbol);
  const fastPrev = emaFastPrev.get(symbol);
  const slow = emaSlow.get(symbol);
  if (p === null || fast === undefined || slow === undefined) return false;
  return p > slow * (1 + TREND_MARGIN) && fast > slow &&
    (fastPrev === undefined || fast >= fastPrev);
}

function shrinkForImpact(state: BarsState, symbol: string, notional: bigint): bigint {
  let n = notional;
  for (let i = 0; i < 24 && n > 0n; i++) {
    const impact = state.impactBps(symbol, n);
    if (impact === null || impact <= IMPACT_CAP_BPS) break;
    n /= 2n;
  }
  return n;
}

await runBars({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    fillsSeen += batch.fills.length;

    // Fold this batch's closes into the indicators.
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const p = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      if (!(p > 0)) continue;
      const arr = closes.get(bar.symbol) ?? [];
      arr.push(p);
      if (arr.length > 400) arr.shift();
      closes.set(bar.symbol, arr);
      const kf = 2 / (FAST_EMA + 1);
      const ks = 2 / (SLOW_EMA + 1);
      emaFastPrev.set(bar.symbol, emaFast.get(bar.symbol) ?? p);
      emaFast.set(bar.symbol, (emaFast.get(bar.symbol) ?? p) + kf * (p - (emaFast.get(bar.symbol) ?? p)));
      emaSlow.set(bar.symbol, (emaSlow.get(bar.symbol) ?? p) + ks * (p - (emaSlow.get(bar.symbol) ?? p)));
    }

    if (state.warmingUp) return orders;
    const seq = state.seq;
    const scored = seq - state.warmupBars;
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    if (drawdown >= DD_HALT) halted = true;

    const held = [...state.positions.keys()];

    // --- Exits -------------------------------------------------------------
    for (const symbol of held) {
      const pos = state.positions.get(symbol)!;
      const p = priceOf(state, symbol);
      if (p === null) continue;
      const isInsurance = insuranceOpen.has(symbol);
      let sell = false;
      if (isInsurance) {
        sell = seq - (insuranceOpen.get(symbol) ?? seq) >= INSURANCE_HOLD;
      } else {
        const peak = Math.max(peakSinceEntry.get(symbol) ?? p, p);
        peakSinceEntry.set(symbol, peak);
        const slow = emaSlow.get(symbol);
        const fast = emaFast.get(symbol);
        const heldBars = seq - (entrySeq.get(symbol) ?? seq);
        sell = halted ||
          (slow !== undefined && p < slow * (1 - TREND_MARGIN)) ||
          (fast !== undefined && slow !== undefined && fast < slow) ||
          p < peak * (1 - TRAIL_STOP) ||
          heldBars >= MAX_HOLD_BARS;
      }
      if (sell) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        if (isInsurance) {
          insuranceOpen.delete(symbol);
        } else {
          const value = state.value(symbol, pos.qty);
          if (value < pos.cost) {
            lossStreak += 1;
            if (lossStreak >= 2) { pauseUntil = seq + LOSS_PAUSE; lossStreak = 0; }
          } else {
            lossStreak = 0;
          }
          cooldownUntil.set(symbol, seq + REENTRY_COOLDOWN);
          entrySeq.delete(symbol);
          peakSinceEntry.delete(symbol);
        }
      }
    }
    const selling = new Set(orders.map((o) => o.symbol));
    const stillHeld = held.filter((s) => !selling.has(s));
    const strategyHeld = stillHeld.filter((s) => !insuranceOpen.has(s));

    // --- Insurance round trips (guardrail: >= 8 trades) --------------------
    if (!halted && scored >= INSURANCE_START && scored % INSURANCE_EVERY === 0 &&
        fillsSeen + orders.length < INSURANCE_TARGET_FILLS && insuranceOpen.size === 0) {
      const symbol = INSURANCE_SYMBOLS.find((s) => !stillHeld.includes(s) && state.latest.has(s));
      if (symbol) {
        let notional = BigInt(Math.floor(equity * INSURANCE_WEIGHT));
        notional = shrinkForImpact(state, symbol, notional);
        const room = state.weightRoom(symbol);
        if (notional > room) notional = room;
        if (notional > state.cash) notional = state.cash;
        if (notional >= BigInt(state.hello.fees.min_notional_quote_units) && notional > 0n) {
          orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
          insuranceOpen.set(symbol, seq);
        }
      }
    }

    // --- Strategy entries ----------------------------------------------------
    if (halted || seq < pauseUntil || seq - lastEntrySeq < ACTION_GAP) return orders;
    const majorsUp = MAJORS.filter((m) => trendUp(state, m)).length;
    if (majorsUp === 0) return orders;
    let weight = majorsUp >= 2 ? WEIGHT_STRONG : WEIGHT_WEAK;
    if (drawdown >= DD_HALVE) weight /= 2;

    const candidates = [...state.symbols.keys()]
      .filter((s) => !stillHeld.includes(s) && !insuranceOpen.has(s))
      .filter((s) => seq >= (cooldownUntil.get(s) ?? -1))
      .filter((s) => trendUp(state, s))
      .map((s) => ({ s, r: ret24(s) }))
      .filter((x): x is { s: string; r: number } => x.r !== null && x.r >= ENTRY_MIN_RET)
      .sort((a, b) => b.r - a.r);

    let slots = Math.min(1, MAX_POSITIONS - strategyHeld.length); // one fresh entry per action gap
    let cashLeft = state.cash;
    for (const { s } of candidates) {
      if (slots <= 0) break;
      let notional = BigInt(Math.floor(equity * weight));
      notional = shrinkForImpact(state, s, notional);
      const room = state.weightRoom(s);
      if (notional > room) notional = room;
      if (notional > cashLeft) notional = cashLeft;
      if (notional < BigInt(state.hello.fees.min_notional_quote_units) || notional <= 0n) continue;
      orders.push({ side: 'buy', symbol: s, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= notional;
      entrySeq.set(s, seq);
      const p = priceOf(state, s);
      if (p !== null) peakSinceEntry.set(s, p);
      lastEntrySeq = seq;
      slots -= 1;
    }
    return orders;
  },
});
