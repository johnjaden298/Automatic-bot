/**
 * Bot runner (runs in the browser while the app is open).
 * Positions carry their stop-loss and take-profit ON BYBIT, so they stay protected if the app closes.
 * What needs the app open: scanning for new setups, moving stops to break-even and the time stop.
 */
import {
  RULES, SYMBOLS, SYMBOL_LABEL, TIMEFRAMES, backtest, evaluate, readMarket, roundTo, scoreThreshold, stake,
  type BtResult, type Candle, type MarketRead, type Spec, type Sym, type TfId,
} from "./engine";
import { ApiError, Feed, api, fetchKlines, fetchSpec, type FeedEnv, type FeedStatus } from "./bybit";

export type Mode = "paper" | "bybit";
export interface Config { mode: Mode; tfs: TfId[]; leverage: number; paperStart: number; env: "testnet" | "live" }
export interface Trade {
  id: number; mode: string; symbol: Sym; side: "Buy" | "Sell"; tf: string; qty: number; entry: number; sl: number; tp: number;
  riskUsd: number; score: number | null; status: string; openedAt: string; closedAt: string | null; pnl: number | null; reason: string | null;
}
export interface DayState {
  mode: string; tradesToday: number; consecLosses: number; locked: boolean; lockedUntil: string | null; open: Trade[]; pnlToday: number;
}
export interface LogLine { t: number; kind: "info" | "open" | "win" | "loss" | "warn"; text: string }
export interface Snapshot {
  status: "idle" | "starting" | "running" | "locked" | "error";
  feed: FeedStatus | "off";
  log: LogLine[];
  prices: Partial<Record<Sym, number>>;
  reads: Record<string, MarketRead | null>;
  state: DayState | null;
  equity: number | null;
  specs: Partial<Record<Sym, Spec>>;
  lockNotice: boolean;
  error: string | null;
  version: number;
}

const EMPTY: Snapshot = { status: "idle", feed: "off", log: [], prices: {}, reads: {}, state: null, equity: null, specs: {}, lockNotice: false, error: null, version: 0 };
const fmt = (n: number) => (n >= 100 ? n.toFixed(2) : n.toPrecision(5));
const money = (n: number) => `${n < 0 ? "-" : "+"}$${Math.abs(n).toFixed(2)}`;
const tfById = (id: string) => TIMEFRAMES.find((t) => t.id === id)!;

export class Bot {
  private snap: Snapshot = EMPTY;
  private listeners = new Set<() => void>();
  private cfg!: Config;
  private feedEnv: FeedEnv = "live";
  private active: Sym[] = [];
  private closed = new Map<string, Candle[]>();
  private forming = new Map<string, Candle>();
  private prices: Partial<Record<Sym, number>> = {};
  private feed?: Feed;
  private timers: number[] = [];
  private pending = new Set<TfId>();
  private evalTimer?: number;
  private busy = false;
  private amending = new Set<number>();
  private lastSync = 0;
  private stateDay = "";
  private warned = new Map<string, number>();
  private equityAt = 0;
  private wake?: WakeLockSentinel;

  /* ---------- store plumbing */
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => this.listeners.delete(fn); };
  getSnapshot = () => this.snap;
  private set(p: Partial<Snapshot>) { this.snap = { ...this.snap, ...p, version: this.snap.version + 1 }; this.listeners.forEach((l) => l()); }
  private log(kind: LogLine["kind"], text: string) { this.set({ log: [{ t: Date.now(), kind, text }, ...this.snap.log].slice(0, 80) }); }
  private warnOnce(key: string, text: string, everyMs = 600000) {
    if (Date.now() - (this.warned.get(key) ?? 0) < everyMs) return;
    this.warned.set(key, Date.now());
    this.log("warn", text);
  }
  /** candles for the chart: closed ones plus the one forming now */
  chart(sym: Sym, tf: string): Candle[] {
    const c = this.closed.get(`${sym}:${tf}`) ?? [];
    const f = this.forming.get(`${sym}:${tf}`);
    return f && (!c.length || f.t > c[c.length - 1].t) ? [...c, f] : c;
  }
  dismissLockNotice = () => this.set({ lockNotice: false });

  /** read the day's guard-rail state without starting the bot */
  async peek(cfg: Config) {
    if (this.snap.status === "starting" || this.snap.status === "running") return;
    this.cfg = cfg;
    try { this.set({ state: await api<DayState>(`/state?mode=${cfg.mode}`) }); } catch { /* signed out or offline */ }
  }

  async closeNow(id: number) {
    const t = this.snap.state?.open.find((x) => x.id === id);
    if (!t) return;
    try {
      await api("/trade/close", "POST", { id, reason: "manual", price: this.prices[t.symbol] });
      await this.refreshState(this.cfg.mode === "bybit");
    } catch (e) { this.log("warn", `${SYMBOL_LABEL[t.symbol]}: ${(e as Error).message}`); }
  }

  /* ---------- start / stop */
  async start(cfg: Config) {
    if (this.snap.status === "starting" || this.snap.status === "running") return;
    this.teardown();
    this.cfg = cfg;
    this.feedEnv = cfg.mode === "paper" ? "live" : cfg.env;
    this.closed.clear(); this.forming.clear(); this.prices = {}; this.warned.clear();
    this.set({ ...EMPTY, status: "starting", log: [], version: this.snap.version });
    try {
      const state = await api<DayState>(`/state?mode=${cfg.mode}`);
      this.set({ state });
      this.stateDay = new Date().toISOString().slice(0, 10);
      if (state.locked) { this.set({ status: "locked", lockNotice: true }); this.log("warn", `Trading is paused until ${this.untilText(state)}.`); return; }

      const equity = await this.refreshEquity(true);
      if (equity < RULES.minDeposit) throw new Error(`The minimum balance is $${RULES.minDeposit}. Your balance is $${equity.toFixed(2)}.`);
      if (!cfg.tfs.length) throw new Error("Pick at least one timeframe.");

      this.log("info", "Analysing the market…");
      const intervals = [...new Set(cfg.tfs.flatMap((t) => [t, tfById(t).htf]))];
      const specs: Partial<Record<Sym, Spec>> = {};
      await Promise.all(SYMBOLS.map(async (sym) => {
        try {
          const spec = await fetchSpec(sym, this.feedEnv);
          if (!spec) { this.log("warn", `${SYMBOL_LABEL[sym]} isn't listed on Bybit ${this.feedEnv === "live" ? "" : "testnet "}right now, so it is skipped.`); return; }
          const data = await Promise.all(intervals.map((i) => fetchKlines(sym, i, 320, this.feedEnv)));
          intervals.forEach((i, k) => {
            const arr = data[k], iv = Number(i) * 60000;
            if (arr.length && arr[arr.length - 1].t + iv > Date.now()) arr.pop(); // drop the candle still forming
            this.closed.set(`${sym}:${i}`, arr);
          });
          specs[sym] = spec;
          this.active.push(sym);
        } catch (e) { this.log("warn", `${SYMBOL_LABEL[sym]}: ${(e as Error).message}. Skipped.`); }
      }));
      if (!this.active.length) throw new Error("Could not load market data for BTC, ETH or XAU. Check your connection and try again.");
      this.set({ specs });
      this.updateReads(cfg.tfs);
      for (const sym of this.active) {
        const r = this.snap.reads[`${sym}:${cfg.tfs[0]}`];
        if (r) this.log("info", `${SYMBOL_LABEL[sym]} ${tfById(cfg.tfs[0]).label}: ${r.trend.toLowerCase()}, higher timeframe ${r.htf.toLowerCase()}, RSI ${r.rsi.toFixed(0)}`);
      }
      if (cfg.mode === "paper") await this.resolvePaper();
      await this.refreshState();

      const topics = this.active.flatMap((s) => [`tickers.${s}`, ...intervals.map((i) => `kline.${i}.${s}`)]);
      this.feed = new Feed(this.feedEnv, topics, {
        kline: (s, i, c, ok) => this.onKline(s as Sym, i, c, ok),
        tick: (s, p) => { this.prices[s as Sym] = p; },
        status: (feed) => this.set({ feed }),
        reconnected: () => void this.reload(intervals),
      });
      this.feed.connect();
      this.timers.push(window.setInterval(() => void this.manage(), 2000));
      this.timers.push(window.setInterval(() => this.set({ prices: { ...this.prices } }), 700));
      void this.keepAwake();
      this.set({ status: "running" });
      this.log("info", `Scanning ${this.active.map((s) => SYMBOL_LABEL[s]).join(", ")} on ${cfg.tfs.map((t) => tfById(t).label).join(", ")}. Entries need a trend-aligned trigger and a score of ${scoreThreshold(this.snap.state?.tradesToday ?? 0)}+.`);
    } catch (e) {
      this.teardown();
      this.set({ status: "error", error: (e as Error).message });
    }
  }

  stop() {
    const open = this.snap.state?.open.length ?? 0;
    this.teardown();
    this.set({ status: "idle", feed: "off" });
    if (open) this.log("info", `Bot stopped. ${open} open position${open > 1 ? "s keep" : " keeps"} their stop loss and take profit on ${this.cfg.mode === "paper" ? "paper" : "Bybit"}.`);
  }

  private teardown() {
    this.feed?.close(); this.feed = undefined;
    this.timers.forEach((t) => window.clearInterval(t)); this.timers = [];
    window.clearTimeout(this.evalTimer);
    void this.wake?.release().catch(() => {}); this.wake = undefined;
    this.active = [];
  }

  private async keepAwake() {
    try { this.wake = await navigator.wakeLock?.request("screen"); } catch { /* not supported / denied */ }
    document.addEventListener("visibilitychange", async () => {
      if (document.visibilityState === "visible" && this.snap.status === "running") { try { this.wake = await navigator.wakeLock?.request("screen"); } catch { /* ignore */ } }
    }, { once: true });
  }

  /* ---------- market data */
  private async reload(intervals: string[]) {
    for (const sym of this.active) for (const i of intervals) {
      try {
        const arr = await fetchKlines(sym, i, 320, this.feedEnv);
        if (arr.length && arr[arr.length - 1].t + Number(i) * 60000 > Date.now()) arr.pop();
        this.closed.set(`${sym}:${i}`, arr);
      } catch { /* next candle close repairs it */ }
    }
  }

  private onKline(sym: Sym, interval: string, c: Candle, confirmed: boolean) {
    const key = `${sym}:${interval}`;
    if (!confirmed) { this.forming.set(key, c); return; }
    const arr = this.closed.get(key) ?? [];
    if (arr.length && arr[arr.length - 1].t === c.t) arr[arr.length - 1] = c;
    else if (!arr.length || c.t > arr[arr.length - 1].t) arr.push(c);
    if (arr.length > 400) arr.shift();
    this.closed.set(key, arr);
    this.forming.delete(key);
    if (this.cfg.tfs.includes(interval as TfId)) {
      this.pending.add(interval as TfId);
      window.clearTimeout(this.evalTimer);
      this.evalTimer = window.setTimeout(() => void this.scan(), 1500); // let all symbols of this candle arrive, then rank them
    }
  }

  private updateReads(tfs: TfId[]) {
    const reads: Record<string, MarketRead | null> = {};
    for (const sym of this.active) for (const tf of tfs) {
      reads[`${sym}:${tf}`] = readMarket(this.closed.get(`${sym}:${tf}`) ?? [], this.closed.get(`${sym}:${tfById(tf).htf}`) ?? []);
    }
    this.set({ reads });
  }

  /* ---------- signal scan + entry */
  private async scan() {
    const st = this.snap.state;
    this.updateReads(this.cfg.tfs);
    if (this.snap.status !== "running" || !st || st.locked) { this.pending.clear(); return; }
    const thr = scoreThreshold(st.tradesToday);
    const found: { sym: Sym; tf: TfId; sig: NonNullable<ReturnType<typeof evaluate>> }[] = [];
    for (const tf of this.pending) for (const sym of this.active) {
      const sig = evaluate(this.closed.get(`${sym}:${tf}`) ?? [], this.closed.get(`${sym}:${tfById(tf).htf}`) ?? [], thr);
      if (sig) found.push({ sym, tf, sig });
    }
    this.pending.clear();
    found.sort((a, b) => b.sig.score - a.sig.score);
    for (const f of found) await this.enter(f.sym, f.tf, f.sig);
  }

  private async enter(sym: Sym, tf: TfId, sig: NonNullable<ReturnType<typeof evaluate>>) {
    const st = this.snap.state!;
    const label = SYMBOL_LABEL[sym];
    if (st.locked || st.tradesToday >= RULES.maxDaily || st.open.length >= RULES.maxOpen || st.open.some((o) => o.symbol === sym)) return;
    const price = this.prices[sym];
    const spec = this.snap.specs[sym];
    if (!price || !spec) return;
    if (Math.abs(price - sig.price) > 0.5 * sig.atr) { this.log("info", `${label} ${tfById(tf).label}: setup skipped, price already moved away from the signal.`); return; }
    const dir = sig.side === "Buy" ? 1 : -1;
    const sl = roundTo(price - dir * sig.slDist, spec.tick);
    const tp = roundTo(price + dir * sig.rr * sig.slDist, spec.tick);
    let equity: number;
    try { equity = await this.refreshEquity(); } catch (e) { this.log("warn", (e as Error).message); return; }
    const size = stake(equity, price, this.cfg.leverage, spec);
    if (!size.ok) {
      this.warnOnce(`size:${sym}`, `${label}: a 5% stake at ${this.cfg.leverage}x is below Bybit's minimum order. You need a balance of about $${Math.ceil(size.minEquity)} to trade ${label}.`);
      return;
    }
    try {
      const t = await api<Trade>("/trade/open", "POST", {
        mode: this.cfg.mode, symbol: sym, side: sig.side, qty: size.qty, entry: price, sl, tp, tf: tfById(tf).label,
        score: sig.score, leverage: this.cfg.leverage, equity,
      });
      await this.refreshState();
      this.log("open", `${sig.side === "Buy" ? "Bought" : "Sold"} ${label} ${tfById(tf).label} at ${fmt(t.entry)}. Stop ${fmt(sl)}, target ${fmt(tp)}. Score ${sig.score}. ${sig.reasons[0]}.`);
    } catch (e) {
      await this.refreshState().catch(() => {});
      this.log("warn", `${label}: ${(e as Error).message}`);
    }
  }

  /* ---------- equity + state */
  private async refreshEquity(force = false): Promise<number> {
    if (!force && Date.now() - this.equityAt < 15000 && this.snap.equity != null) return this.snap.equity;
    let eq: number;
    if (this.cfg.mode === "paper") {
      const rows = await api<Trade[]>("/trades?mode=paper");
      eq = this.cfg.paperStart + rows.reduce((s, r) => s + (r.pnl ?? 0), 0);
    } else {
      eq = (await api<{ equity: number }>("/account")).equity;
    }
    this.equityAt = Date.now();
    this.set({ equity: eq });
    return eq;
  }

  private untilText(st: DayState) {
    return st.lockedUntil ? new Date(st.lockedUntil).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" }) : "tomorrow";
  }

  private async refreshState(sync = false) {
    const prev = new Set((this.snap.state?.open ?? []).map((t) => t.id));
    const state = sync ? await api<DayState>("/trade/sync", "POST", { mode: this.cfg.mode }) : await api<DayState>(`/state?mode=${this.cfg.mode}`);
    this.stateDay = new Date().toISOString().slice(0, 10);
    this.set({ state });
    const gone = [...prev].filter((id) => !state.open.some((t) => t.id === id));
    if (gone.length) {
      const rows = await api<Trade[]>(`/trades?mode=${this.cfg.mode}`).catch(() => [] as Trade[]);
      for (const id of gone) {
        const t = rows.find((r) => r.id === id);
        if (t?.pnl != null) this.log(t.pnl >= 0 ? "win" : "loss", `${SYMBOL_LABEL[t.symbol]} ${t.tf} closed ${money(t.pnl)} (${t.reason ?? "exit"}).`);
      }
      this.equityAt = 0;
      void this.refreshEquity(true).catch(() => {});
    }
    if (state.locked && this.snap.status === "running") {
      this.set({ status: "locked", lockNotice: true });
      this.log("warn", `${RULES.maxConsecLosses} losses in a row. No new trades until ${this.untilText(state)}.`);
    }
    if (state.locked && !state.open.length) this.teardown();
  }

  /* ---------- manage open positions */
  private async manage() {
    if (this.busy) return;
    this.busy = true;
    try {
      let st = this.snap.state;
      if (!st) return;
      if (new Date().toISOString().slice(0, 10) !== this.stateDay) { await this.refreshState(); st = this.snap.state!; }
      let changed = false;
      for (const t of st.open) {
        const price = this.prices[t.symbol];
        if (!price) continue;
        const dir = t.side === "Buy" ? 1 : -1;
        if (this.cfg.mode === "paper" && (dir * (price - t.sl) <= 0 || dir * (price - t.tp) >= 0)) {
          await api("/trade/close", "POST", { id: t.id, reason: dir * (price - t.tp) >= 0 ? "tp" : "sl", price });
          changed = true; continue;
        }
        const tf = tfById(TIMEFRAMES.find((x) => x.label === t.tf)?.id ?? "5");
        if (Date.now() - new Date(t.openedAt).getTime() >= tf.min * 60000 * RULES.timeStopBars) {
          await api("/trade/close", "POST", { id: t.id, reason: "time", price });
          changed = true; continue;
        }
        const alreadyBE = dir * (t.sl - t.entry) >= 0;
        const initDist = Math.abs(t.entry - t.sl);
        const spec = this.snap.specs[t.symbol];
        if (!alreadyBE && spec && dir * (price - t.entry) >= RULES.beAtR * initDist && !this.amending.has(t.id)) {
          this.amending.add(t.id);
          try {
            await api("/trade/amend", "POST", { id: t.id, sl: roundTo(t.entry + dir * RULES.beBufferPct * t.entry, spec.tick) });
            this.log("info", `${SYMBOL_LABEL[t.symbol]}: stop moved to break-even.`);
            changed = true;
          } catch (e) { this.warnOnce(`be:${t.id}`, `${SYMBOL_LABEL[t.symbol]}: could not move stop (${(e as Error).message})`, 60000); }
          finally { this.amending.delete(t.id); }
        }
      }
      if (changed || (this.cfg.mode === "bybit" && st.open.length && Date.now() - this.lastSync > 8000)) {
        this.lastSync = Date.now();
        await this.refreshState(this.cfg.mode === "bybit");
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) { this.teardown(); this.set({ status: "error", error: "Your session expired. Sign in again." }); }
    } finally { this.busy = false; }
  }

  /** paper trades left open while the app was closed: replay 1-minute candles to see what happened */
  private async resolvePaper() {
    const open = (await api<DayState>("/state?mode=paper")).open;
    for (const t of open) {
      const candles = await fetchKlines(t.symbol, "1", 1000, "live", new Date(t.openedAt).getTime()).catch(() => [] as Candle[]);
      const dir = t.side === "Buy" ? 1 : -1;
      for (const c of candles) {
        const hitSl = dir > 0 ? c.l <= t.sl : c.h >= t.sl;
        const hitTp = dir > 0 ? c.h >= t.tp : c.l <= t.tp;
        if (hitSl || hitTp) { await api("/trade/close", "POST", { id: t.id, reason: hitSl ? "sl" : "tp", price: hitSl ? t.sl : t.tp }); break; }
      }
    }
  }
}

/* ---------------------------------------------------------------- backtest runner */

export interface BtRow extends BtResult { symbol: Sym; tf: string }
export async function runBacktests(env: FeedEnv, tfs: TfId[], onRow: (r: BtRow) => void, lev: number) {
  for (const sym of SYMBOLS) {
    for (const tf of tfs) {
      const def = tfById(tf);
      try {
        const [c, h] = await Promise.all([fetchKlines(sym, tf, 2000, env), fetchKlines(sym, def.htf, 2000, env)]);
        await new Promise((r) => setTimeout(r, 0));
        if (c.length < 400) continue;
        onRow({ symbol: sym, tf: def.label, ...backtest(c, h, def.min, def.htfMin, lev) });
      } catch { /* symbol or timeframe unavailable: skip */ }
    }
  }
}
