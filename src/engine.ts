/**
 * Strategy engine, risk rules, position sizing and backtester.
 * Pure functions only (no DOM, no network) so the same code drives live trading and backtests.
 *
 * Ported from the original Streamlit bot: EMA trend, swing market structure, order blocks,
 * fair value gaps, liquidity sweeps, RSI and support/resistance confluence. Rebuilt for scalping:
 * a signal needs a trend-aligned trigger candle (EMA20 pullback rejection or liquidity sweep),
 * higher-timeframe agreement, and enough room to pay exchange fees.
 */

export type Candle = { t: number; o: number; h: number; l: number; c: number; v: number };
export type Side = "Buy" | "Sell";

export const SYMBOLS = ["BTCUSDT", "ETHUSDT", "XAUUSDT"] as const;
export type Sym = (typeof SYMBOLS)[number];
export const SYMBOL_LABEL: Record<Sym, string> = { BTCUSDT: "BTC", ETHUSDT: "ETH", XAUUSDT: "XAU" };

/** id = Bybit kline interval; htf = higher timeframe used as a trend filter */
export const TIMEFRAMES = [
  { id: "1", label: "1m", min: 1, htf: "5", htfMin: 5 },
  { id: "3", label: "3m", min: 3, htf: "15", htfMin: 15 },
  { id: "5", label: "5m", min: 5, htf: "15", htfMin: 15 },
  { id: "15", label: "15m", min: 15, htf: "60", htfMin: 60 },
] as const;
export type TfId = (typeof TIMEFRAMES)[number]["id"];

export const RULES = {
  minDeposit: 100, // USD
  stakePct: 0.05, // margin per trade = 5% of equity
  maxLeverage: 3,
  maxOpen: 3, // also: one position per symbol (Bybit one-way mode nets same-symbol orders)
  maxDaily: 10,
  targetDaily: 4, // soft floor: the bot relaxes its score threshold slightly, it never forces trades
  maxConsecLosses: 4,
  rr: 1.8, // take-profit = 1.8 x stop distance
  beAtR: 1.0, // move stop to break-even once price has run 1R
  beBufferPct: 0.0014, // stop placed this far past entry (covers round-trip fees)
  timeStopBars: 15, // scalp: close if neither TP nor SL after N bars of the signal timeframe
  feeRT: 0.0013, // round-trip taker fees (2 x 0.055%) + ~0.02% slippage, as a fraction of price
  maxFeeR: 0.3, // skip setups where fees would eat more than 0.30R
  minScore: 6,
  relaxedScore: 5,
  minSlAtr: 1.0,
  maxSlAtr: 2.5,
} as const;

/* ------------------------------------------------------------------ indicators */

export function ema(v: number[], n: number): number[] {
  const k = 2 / (n + 1);
  const out: number[] = new Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = i === 0 ? v[0] : v[i] * k + out[i - 1] * (1 - k);
  return out;
}

export function rsi(c: number[], n = 14): number[] {
  const out: number[] = new Array(c.length).fill(50);
  let ag = 0, al = 0;
  for (let i = 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    const g = Math.max(d, 0), l = Math.max(-d, 0);
    if (i <= n) {
      ag += g / n; al += l / n;
      if (i < n) continue;
    } else {
      ag = (ag * (n - 1) + g) / n; al = (al * (n - 1) + l) / n;
    }
    out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }
  return out;
}

export function atr(c: Candle[], n = 14): number[] {
  const out: number[] = new Array(c.length).fill(NaN);
  let prev = 0;
  for (let i = 1; i < c.length; i++) {
    const tr = Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c));
    if (i < n) prev += tr / n;
    else if (i === n) { prev += tr / n; out[i] = prev; }
    else { prev = (prev * (n - 1) + tr) / n; out[i] = prev; }
  }
  return out;
}

/** fractal swing points: indices where the bar is the extreme of +-k bars */
function swings(c: Candle[], k = 3) {
  const hi: number[] = [], lo: number[] = [];
  for (let i = k; i < c.length - k; i++) {
    let isH = true, isL = true;
    for (let j = i - k; j <= i + k; j++) {
      if (j === i) continue;
      if (c[j].h >= c[i].h) isH = false;
      if (c[j].l <= c[i].l) isL = false;
    }
    if (isH) hi.push(i);
    if (isL) lo.push(i);
  }
  return { hi, lo };
}

const mirror = (c: Candle[]): Candle[] => c.map((x) => ({ t: x.t, o: -x.o, h: -x.l, l: -x.h, c: -x.c, v: x.v }));

/* ------------------------------------------------------------------ signal */

export interface Signal {
  side: Side;
  score: number;
  price: number; // reference price (close of the signal candle)
  slDist: number; // stop distance in price units
  rr: number;
  atr: number;
  reasons: string[];
}

interface Raw { score: number; slDist: number; atr: number; price: number; reasons: string[] }

/** Evaluates a LONG setup. Shorts are evaluated by mirroring prices, so the logic exists once. */
function evalLong(c: Candle[], h: Candle[], word: string): Raw | null {
  const n = c.length;
  if (n < 60 || h.length < 55) return null;
  const cl = c.map((x) => x.c);
  const e20 = ema(cl, 20), e50 = ema(cl, 50);
  const e200 = n >= 200 ? ema(cl, 200) : e50;
  const r = rsi(cl), a = atr(c);
  const i = n - 1;
  const atrv = a[i];
  const price = cl[i];
  if (!(atrv > 0)) return null;

  // ---- trigger candle: strong close in the trade direction
  const bar = c[i];
  const range = bar.h - bar.l;
  if (!(bar.c > bar.o && range > 0 && (bar.c - bar.l) / range >= 0.55)) return null;
  const pullback = Math.min(c[i].l, c[i - 1].l, c[i - 2].l) <= e20[i] + 0.25 * atrv && price > e20[i];
  let lowRef = Infinity;
  for (let k = i - 20; k <= i - 4; k++) lowRef = Math.min(lowRef, c[k].l);
  const sweep = Math.min(c[i].l, c[i - 1].l, c[i - 2].l) < lowRef && price > lowRef;
  if (!pullback && !sweep) return null;

  let s = 0;
  const reasons: string[] = [];

  // ---- trend (EMA stack)
  if (price > e20[i] && e20[i] > e50[i] && e50[i] > e200[i]) { s += 2; reasons.push(`EMA20 > EMA50 > EMA200: clean ${word} stack`); }
  else if (price > e50[i] && e20[i] > e50[i]) { s += 1; reasons.push(`Price and EMA20 above EMA50: ${word} lean`); }
  else return null; // never trade against the EMA trend

  // ---- market structure (HH/HL)
  const sw = swings(c);
  const sh = sw.hi.slice(-2), sl2 = sw.lo.slice(-2);
  if (sh.length === 2 && sl2.length === 2) {
    const hh = c[sh[1]].h > c[sh[0]].h, hl = c[sl2[1]].l > c[sl2[0]].l;
    const lh = c[sh[1]].h < c[sh[0]].h, ll = c[sl2[1]].l < c[sl2[0]].l;
    if (hh && hl) { s += 2; reasons.push(`Market structure: higher highs and higher lows (${word})`); }
    else if (lh && ll) return null;
  }

  // ---- higher timeframe agreement
  const hcl = h.map((x) => x.c);
  const he20 = ema(hcl, 20), he50 = ema(hcl, 50);
  const hi = h.length - 1;
  if (hcl[hi] > he20[hi] && he20[hi] > he50[hi]) { s += 2; reasons.push("Higher timeframe trend agrees"); }
  else if (hcl[hi] < he20[hi] && he20[hi] < he50[hi]) return null;

  // ---- momentum
  if (r[i] > 78) return null;
  if (r[i] >= 45 && r[i] <= 70 && r[i] > r[i - 1]) { s += 1; reasons.push(`RSI ${r[i].toFixed(0)} rising with room to run`); }

  // ---- order block: last down candle before an impulse >= 1.4 ATR
  for (let k = i - 1; k > Math.max(5, i - 40); k--) {
    if (c[k].c - c[k].o > 1.4 * a[k] && c[k - 1].c < c[k - 1].o) {
      const ob = c[k - 1];
      if (Math.min(c[i].l, c[i - 1].l) <= ob.h + 0.3 * atrv && price >= ob.l) { s += 1; reasons.push("Reacting from a demand order block"); }
      break;
    }
  }
  // ---- fair value gap
  for (let k = i - 1; k > Math.max(2, i - 30); k--) {
    if (c[k].l > c[k - 2].h) {
      if (Math.min(c[i].l, c[i - 1].l, c[i - 2].l) <= c[k].l && price >= c[k - 2].h) { s += 1; reasons.push("Filling a fair value gap"); }
      break;
    }
  }
  if (sweep) { s += 1; reasons.push("Liquidity sweep below recent lows, closed back above"); }

  // ---- stop: below the recent swing low, bounded by ATR
  let swingLow = Infinity;
  for (let k = i - 7; k <= i; k++) swingLow = Math.min(swingLow, c[k].l);
  let dist = price - (swingLow - 0.25 * atrv);
  if (dist < RULES.minSlAtr * atrv) dist = RULES.minSlAtr * atrv;
  if (dist > RULES.maxSlAtr * atrv) return null; // structure stop too wide for a scalp

  // ---- clearance to the next resistance (swing high)
  const tpDist = RULES.rr * dist;
  let res = Infinity;
  for (const idx of sw.hi.slice(-12)) if (c[idx].h > price) res = Math.min(res, c[idx].h);
  if (res - price < 0.45 * tpDist) return null;
  if (res - price < 0.8 * tpDist) { s -= 1; reasons.push("Resistance sits close to the target (-1)"); }

  return { score: s, slDist: dist, atr: atrv, price, reasons };
}

export function evaluate(c: Candle[], h: Candle[], minScore: number = RULES.minScore): Signal | null {
  const L = evalLong(c, h, "bullish");
  const S = evalLong(mirror(c), mirror(h), "bearish");
  let best: { raw: Raw; side: Side } | null = null;
  if (L) best = { raw: L, side: "Buy" };
  if (S && (!best || S.score > best.raw.score)) best = { raw: S, side: "Sell" };
  if (!best || best.raw.score < minScore) return null;
  const { raw, side } = best;
  const price = side === "Buy" ? raw.price : -raw.price;
  const feeR = RULES.feeRT / (raw.slDist / Math.abs(price));
  if (feeR > RULES.maxFeeR) return null; // not enough room to beat fees
  return { side, score: raw.score, price, slDist: raw.slDist, rr: RULES.rr, atr: raw.atr, reasons: [...raw.reasons, `Fees cost ${feeR.toFixed(2)}R round trip`] };
}

/** Pace control: when behind the 4-trades/day target, accept 5-point setups instead of 6. Never forces a trade. */
export function scoreThreshold(tradesToday: number, now = new Date()): number {
  const hrs = now.getUTCHours() + now.getUTCMinutes() / 60;
  const expected = (RULES.targetDaily * hrs) / 24;
  return expected - tradesToday >= 1 ? RULES.relaxedScore : RULES.minScore;
}

export interface MarketRead { price: number; trend: "Bullish" | "Bearish" | "Ranging"; htf: "Bullish" | "Bearish" | "Ranging"; rsi: number }
export function readMarket(c: Candle[], h: Candle[]): MarketRead | null {
  if (c.length < 60 || h.length < 55) return null;
  const trend = (x: Candle[]) => {
    const cl = x.map((k) => k.c), a = ema(cl, 20), b = ema(cl, 50), i = cl.length - 1;
    return cl[i] > a[i] && a[i] > b[i] ? "Bullish" : cl[i] < a[i] && a[i] < b[i] ? "Bearish" : "Ranging";
  };
  const cl = c.map((x) => x.c);
  return { price: cl[cl.length - 1], trend: trend(c), htf: trend(h), rsi: rsi(cl)[cl.length - 1] };
}

/* ------------------------------------------------------------------ sizing */

export interface Spec { tick: number; qtyStep: number; minQty: number; minNotional: number }

const decimals = (step: number) => (String(step).split(".")[1] || "").length;
export const roundTo = (v: number, step: number) => +(Math.round(v / step) * step).toFixed(decimals(step));
export const floorTo = (v: number, step: number) => +(Math.floor(v / step + 1e-9) * step).toFixed(decimals(step));

/** margin = 5% of equity, notional = margin x leverage. Rounds DOWN so the stake never exceeds 5%. */
export function stake(equity: number, price: number, lev: number, spec: Spec) {
  const margin = equity * RULES.stakePct;
  const qty = floorTo((margin * lev) / price, spec.qtyStep);
  const minEquity = Math.max(spec.minQty * price, spec.minNotional) / (lev * RULES.stakePct);
  if (qty < spec.minQty || qty * price < spec.minNotional) return { ok: false as const, qty: 0, margin, notional: 0, minEquity };
  return { ok: true as const, qty, margin, notional: qty * price, minEquity };
}

/* ------------------------------------------------------------------ backtest */

export interface BtTrade { t: number; side: Side; r: number; eqPct: number; bars: number }
export interface BtResult {
  trades: number; wins: number; winRate: number; avgR: number; netR: number; profitFactor: number;
  maxDdR: number; perDay: number; returnPct: number; days: number;
}

/** Walks candles bar by bar, enters on the NEXT bar's open (no look-ahead), applies fees, break-even, time stop, daily cap and the 4-loss lock. */
export function backtest(c: Candle[], h: Candle[], tfMin: number, htfMin: number, lev: number = RULES.maxLeverage, minScore: number = RULES.minScore): BtResult {
  const out: BtTrade[] = [];
  const tfMs = tfMin * 60000, hMs = htfMin * 60000;
  let hp = 0, i = 210, day = -1, dayTrades = 0, streak = 0, locked = false;
  while (i < c.length - 2) {
    const d = Math.floor(c[i].t / 86400000);
    if (d !== day) { day = d; dayTrades = 0; streak = 0; locked = false; }
    if (locked || dayTrades >= RULES.maxDaily) { i++; continue; }
    while (hp < h.length && h[hp].t + hMs <= c[i].t + tfMs) hp++;
    if (hp < 60) { i++; continue; }
    const sig = evaluate(c.slice(Math.max(0, i - 299), i + 1), h.slice(Math.max(0, hp - 299), hp), minScore);
    if (!sig) { i++; continue; }

    const dir = sig.side === "Buy" ? 1 : -1;
    const entry = c[i + 1].o, dist = sig.slDist;
    let sl = entry - dir * dist;
    const tp = entry + dir * sig.rr * dist;
    const end = Math.min(c.length - 1, i + 1 + RULES.timeStopBars);
    let exit = NaN, be = false, j = i + 1;
    for (; j <= end; j++) {
      const b = c[j];
      if (dir > 0 ? b.l <= sl : b.h >= sl) { exit = sl; break; }
      if (dir > 0 ? b.h >= tp : b.l <= tp) { exit = tp; break; }
      const fav = dir > 0 ? b.h - entry : entry - b.l;
      if (!be && fav >= RULES.beAtR * dist) { be = true; sl = entry + dir * RULES.beBufferPct * entry; }
    }
    if (Number.isNaN(exit)) { j = end; exit = c[end].c; }
    const r = (dir * (exit - entry)) / dist - (RULES.feeRT * entry) / dist;
    const eqPct = r * RULES.stakePct * lev * (dist / entry) * 100;
    out.push({ t: c[i].t, side: sig.side, r, eqPct, bars: j - i });
    dayTrades++;
    streak = r < 0 ? streak + 1 : 0;
    if (streak >= RULES.maxConsecLosses) locked = true;
    i = j + 1;
  }
  const wins = out.filter((x) => x.r > 0);
  const gw = wins.reduce((s, x) => s + x.r, 0);
  const gl = Math.abs(out.filter((x) => x.r <= 0).reduce((s, x) => s + x.r, 0));
  let peak = 0, cum = 0, dd = 0;
  for (const x of out) { cum += x.r; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); }
  const days = Math.max(1, (c[c.length - 1].t - c[210].t) / 86400000);
  return {
    trades: out.length, wins: wins.length, winRate: out.length ? wins.length / out.length : 0,
    avgR: out.length ? cum / out.length : 0, netR: cum, profitFactor: gl ? gw / gl : gw ? Infinity : 0,
    maxDdR: dd, perDay: out.length / days, returnPct: out.reduce((s, x) => s + x.eqPct, 0), days,
  };
}
