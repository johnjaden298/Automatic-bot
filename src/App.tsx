import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react";
import { Bot, runBacktests, type BtRow, type Config, type Mode, type Trade } from "./bot";
import { ApiError, api } from "./bybit";
import { RULES, SYMBOLS, SYMBOL_LABEL, TIMEFRAMES, ema, type Sym, type TfId } from "./engine";

const bot = new Bot();

interface Me { email: string; hasKeys: boolean; env: "testnet" | "live"; keyHint: string | null }
type View = "bot" | "trades" | "test" | "settings";

/* ------------------------------------------------------------------ helpers */

const ls = {
  get<T>(k: string, d: T): T { try { const v = localStorage.getItem(k); return v ? (JSON.parse(v) as T) : d; } catch { return d; } },
  set(k: string, v: unknown) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
};
const dp = (s: Sym) => (s === "BTCUSDT" ? 1 : 2);
const money = (n: number, sign = false) => `${sign ? (n < 0 ? "-" : "+") : n < 0 ? "-" : ""}$${Math.abs(n).toFixed(2)}`;
const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
const tone = (n: number) => (n > 0 ? "up" : n < 0 ? "down" : "");

function useInstall() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [evt, setEvt] = useState<any>(null);
  const standalone = () => matchMedia("(display-mode: standalone)").matches || (navigator as unknown as { standalone?: boolean }).standalone === true;
  const [installed, setInstalled] = useState(standalone);
  useEffect(() => {
    const before = (e: Event) => { e.preventDefault(); setEvt(e); };
    const done = () => { setInstalled(true); setEvt(null); };
    window.addEventListener("beforeinstallprompt", before);
    window.addEventListener("appinstalled", done);
    return () => { window.removeEventListener("beforeinstallprompt", before); window.removeEventListener("appinstalled", done); };
  }, []);
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const install = async () => { if (!evt) return false; await evt.prompt(); await evt.userChoice; setEvt(null); return true; };
  return { installed, canPrompt: !!evt, ios, install };
}

function Modal({ children, alert, onClose }: { children: ReactNode; alert?: boolean; onClose: () => void }) {
  useEffect(() => { const k = (e: KeyboardEvent) => e.key === "Escape" && onClose(); window.addEventListener("keydown", k); return () => window.removeEventListener("keydown", k); }, [onClose]);
  return (
    <div className="scrim" onClick={onClose}>
      <div className={`modal${alert ? " alert" : ""}`} role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>{children}</div>
    </div>
  );
}

function Rail({ total, filled, label, value, cls, mark }: { total: number; filled: number; label: string; value: string; cls?: string; mark?: number }) {
  return (
    <div className={`rail ${cls ?? ""}`}>
      <div className="head"><span>{label}</span><span>{value}</span></div>
      <div className="bar" aria-hidden="true">{Array.from({ length: total }, (_, i) => <i key={i} className={`${i < filled ? "on" : ""} ${mark === i + 1 ? "mark" : ""}`} />)}</div>
    </div>
  );
}

/* ------------------------------------------------------------------ auth */

function AuthScreen({ onDone }: { onDone: () => void }) {
  const [signup, setSignup] = useState(false);
  const [email, setEmail] = useState(""), [pw, setPw] = useState("");
  const [err, setErr] = useState(""), [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setErr(""); setBusy(true);
    try { await api(signup ? "/auth/register" : "/auth/login", "POST", { email, password: pw }); onDone(); }
    catch (x) { setErr((x as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="auth">
      <form className="card" onSubmit={submit}>
        <div className="brand"><Logo /> Scalper</div>
        <h1>{signup ? "Create your account" : "Sign in"}</h1>
        <label className="field"><span>Email</span><input type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></label>
        <label className="field"><span>Password{signup ? " (8+ characters)" : ""}</span>
          <input type="password" autoComplete={signup ? "new-password" : "current-password"} required minLength={signup ? 8 : 1} value={pw} onChange={(e) => setPw(e.target.value)} /></label>
        {err && <p className="err" role="alert">{err}</p>}
        <button className="btn primary" disabled={busy}>{busy ? "Please wait…" : signup ? "Create account" : "Sign in"}</button>
        <button type="button" className="btn ghost" onClick={() => { setSignup(!signup); setErr(""); }}>{signup ? "I already have an account" : "Create an account"}</button>
        <p className="muted small">Automated trading can lose money. Start with paper trading, then Bybit testnet, before using real funds.</p>
      </form>
    </div>
  );
}

function Logo() {
  return (
    <svg viewBox="0 0 512 512" aria-hidden="true"><rect width="512" height="512" rx="112" fill="#130d25" /><path d="M96 350 L184 250 L252 300 L340 170 L416 120" fill="none" stroke="#ff2e9a" strokeWidth="38" strokeLinecap="round" strokeLinejoin="round" /><circle cx="416" cy="120" r="30" fill="#22f0ff" /></svg>
  );
}

/* ------------------------------------------------------------------ chart */

function Chart({ sym, tf }: { sym: Sym; tf: TfId }) {
  const snap = useSyncExternalStore(bot.subscribe, bot.getSnapshot);
  const all = bot.chart(sym, tf);
  const narrow = window.innerWidth < 600;
  const keep = narrow ? 40 : 70;
  const c = all.slice(-keep);
  if (c.length < 10) return <p className="empty">Chart appears once the bot has loaded market data.</p>;
  const e20 = ema(all.map((x) => x.c), 20).slice(-keep), e50 = ema(all.map((x) => x.c), 50).slice(-keep);
  const trades = (snap.state?.open ?? []).filter((t) => t.symbol === sym);
  const lines = trades.flatMap((t) => [{ v: t.entry, col: "#22f0ff", n: "entry" }, { v: t.sl, col: "#ff2e9a", n: "stop" }, { v: t.tp, col: "#3dffb0", n: "target" }]);
  const vals = [...c.flatMap((x) => [x.h, x.l]), ...lines.map((l) => l.v)];
  const hi = Math.max(...vals), lo = Math.min(...vals), pad = (hi - lo) * 0.06 || 1;
  const W = narrow ? 520 : 800, H = narrow ? 340 : 300, R = 64, step = (W - R) / c.length;
  const y = (v: number) => H - ((v - (lo - pad)) / (hi - lo + 2 * pad)) * (H - 10) - 5;
  const path = (a: number[]) => a.map((v, i) => `${i ? "L" : "M"}${(i * step + step / 2).toFixed(1)} ${y(v).toFixed(1)}`).join("");
  const ticks = [0, 1, 2, 3].map((k) => lo + ((hi - lo) * k) / 3);
  return (
    <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${SYMBOL_LABEL[sym]} candlestick chart`}>
      {ticks.map((v) => <g key={v}><line x1="0" x2={W - R} y1={y(v)} y2={y(v)} stroke="#2c2050" strokeDasharray="3 5" /><text x={W - R + 6} y={y(v) + 4}>{v.toFixed(dp(sym))}</text></g>)}
      {c.map((x, i) => {
        const up = x.c >= x.o, col = up ? "#3dffb0" : "#ff2e9a", cx = i * step + step / 2;
        return <g key={x.t}><line x1={cx} x2={cx} y1={y(x.h)} y2={y(x.l)} stroke={col} /><rect x={cx - step * 0.32} width={step * 0.64} y={Math.min(y(x.o), y(x.c))} height={Math.max(1.5, Math.abs(y(x.o) - y(x.c)))} fill={col} /></g>;
      })}
      <path d={path(e20)} fill="none" stroke="#ffb938" strokeWidth="1.5" />
      <path d={path(e50)} fill="none" stroke="#22f0ff" strokeWidth="1.5" />
      {lines.map((l, i) => <g key={i}><line x1="0" x2={W - R} y1={y(l.v)} y2={y(l.v)} stroke={l.col} strokeWidth="1.4" strokeDasharray="6 4" /><text x={W - R + 6} y={y(l.v) + 4} style={{ fill: l.col }}>{l.n}</text></g>)}
    </svg>
  );
}

/* ------------------------------------------------------------------ bot view */

function BotView({ me, cfg, setCfg, go }: { me: Me; cfg: Config; setCfg: (c: Config) => void; go: (v: View) => void }) {
  const snap = useSyncExternalStore(bot.subscribe, bot.getSnapshot);
  const [confirmLive, setConfirmLive] = useState(false);
  const [chartSym, setChartSym] = useState<Sym>("BTCUSDT");
  const [chartTf, setChartTf] = useState<TfId>(cfg.tfs[0] ?? "5");
  const st = snap.state;
  const busy = snap.status === "starting";
  const running = snap.status === "running";
  const live = cfg.mode === "bybit" && me.env === "live";

  useEffect(() => { void bot.peek(cfg); }, [cfg.mode]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!cfg.tfs.includes(chartTf)) setChartTf(cfg.tfs[0] ?? "5"); }, [cfg.tfs, chartTf]);

  const press = () => {
    if (running) return bot.stop();
    if (cfg.mode === "bybit" && !me.hasKeys) return go("settings");
    if (live && !st?.locked) return setConfirmLive(true);
    void bot.start(cfg);
  };
  const toggleTf = (id: TfId) => {
    const next = cfg.tfs.includes(id) ? cfg.tfs.filter((t) => t !== id) : [...cfg.tfs, id];
    if (next.length) setCfg({ ...cfg, tfs: next });
  };
  const allOn = cfg.tfs.length === TIMEFRAMES.length;
  const equity = snap.equity;
  const needs = (s: Sym) => {
    const sp = snap.specs[s], px = snap.prices[s];
    if (!sp || !px) return null;
    return Math.ceil(Math.max(sp.minQty * px, sp.minNotional) / (cfg.leverage * RULES.stakePct));
  };

  return (
    <div className="grid two">
      <div className="stack">
        <section className="card">
          <div className="row between">
            <h2>Bot</h2>
            <span className={`badge ${cfg.mode === "paper" ? "paper" : me.env === "live" ? "live" : "test"}`}>{cfg.mode === "paper" ? "Paper" : me.env === "live" ? "Live funds" : "Bybit testnet"}</span>
          </div>
          <div className="power">
            <button className={running ? "on" : snap.status === "locked" ? "paused" : ""} onClick={press} disabled={busy} aria-label={running ? "Stop the bot" : "Start the bot"}>
              <span>{busy ? "Analysing" : running ? "Stop" : snap.status === "locked" ? "Paused" : "Start"}
                <small>{busy ? "reading the market" : running ? (snap.feed === "live" ? "scanning live" : "reconnecting…") : snap.status === "locked" ? "until tomorrow" : "analyse & trade"}</small></span>
            </button>
          </div>
          {snap.error && <p className="err" role="alert">{snap.error}</p>}
          <div className="stack" style={{ marginTop: 14 }}>
            <div className="field"><span>Trading with</span>
              <div className="seg" role="group" aria-label="Mode">
                {(["paper", "bybit"] as Mode[]).map((m) => <button key={m} aria-pressed={cfg.mode === m} disabled={running || busy} onClick={() => setCfg({ ...cfg, mode: m })}>{m === "paper" ? "Paper money" : "Bybit account"}</button>)}
              </div>
            </div>
            <div className="field"><span>Timeframes to scan</span>
              <div className="seg" role="group" aria-label="Timeframes">
                {TIMEFRAMES.map((t) => <button key={t.id} aria-pressed={cfg.tfs.includes(t.id)} disabled={running || busy} onClick={() => toggleTf(t.id)}>{t.label}</button>)}
                <button aria-pressed={allOn} disabled={running || busy} onClick={() => setCfg({ ...cfg, tfs: TIMEFRAMES.map((t) => t.id) })}>All</button>
              </div>
              <span className="small">1m setups are rare: fees are large compared with a 1m move. 5m and 15m usually give more trades.</span>
            </div>
            <div className="field"><span>Leverage</span>
              <div className="seg" role="group" aria-label="Leverage">
                {[1, 2, 3].map((l) => <button key={l} aria-pressed={cfg.leverage === l} disabled={running || busy} onClick={() => setCfg({ ...cfg, leverage: l })}>{l}x</button>)}
              </div>
            </div>
          </div>
        </section>

        <section className="card">
          <h2>Guard rails</h2>
          <div className="stack">
            <Rail cls="loss" total={RULES.maxConsecLosses} filled={st?.consecLosses ?? 0} label="Losses in a row" value={`${st?.consecLosses ?? 0} of ${RULES.maxConsecLosses}`} />
            <Rail total={RULES.maxDaily} filled={st?.tradesToday ?? 0} mark={RULES.targetDaily} label="Trades today (aim 4+, max 10)" value={`${st?.tradesToday ?? 0} of ${RULES.maxDaily}`} />
            <Rail total={RULES.maxOpen} filled={st?.open.length ?? 0} label="Open positions" value={`${st?.open.length ?? 0} of ${RULES.maxOpen}`} />
            <div className="row between small"><span className="muted">Balance</span><b>{equity != null ? money(equity) : "starts when the bot starts"}</b></div>
            <div className="row between small"><span className="muted">Stake per trade</span><b>{equity != null ? `${money(equity * RULES.stakePct)} margin, ${cfg.leverage}x` : "5% of balance"}</b></div>
            <div className="row between small"><span className="muted">Today's result</span><b className={tone(st?.pnlToday ?? 0)}>{money(st?.pnlToday ?? 0, true)}</b></div>
          </div>
        </section>
      </div>

      <div className="stack">
        <section className="card">
          <h2>Market</h2>
          <div className="tiles">
            {SYMBOLS.map((s) => {
              const px = snap.prices[s], need = needs(s);
              return (
                <div className="tile" key={s}>
                  <div className="name"><b>{SYMBOL_LABEL[s]}</b><span className="muted small">{s}</span></div>
                  <div className="px">{px ? px.toFixed(dp(s)) : "–"}</div>
                  {cfg.tfs.map((tf) => {
                    const r = snap.reads[`${s}:${tf}`];
                    return r ? (
                      <div className="trend" key={tf}>
                        <span className="muted">{TIMEFRAMES.find((t) => t.id === tf)!.label}</span>
                        <span className={r.trend === "Bullish" ? "up" : r.trend === "Bearish" ? "down" : "muted"}>{r.trend === "Bullish" ? "▲" : r.trend === "Bearish" ? "▼" : "◆"} {r.trend}</span>
                        <span className="muted">RSI {r.rsi.toFixed(0)}</span>
                      </div>
                    ) : null;
                  })}
                  {need != null && equity != null && equity < need && <span className="warn small">Needs about ${need} balance for the 5% stake</span>}
                </div>
              );
            })}
          </div>
        </section>

        <section className="card">
          <div className="row between">
            <h2>Chart</h2>
            <div className="row">
              <div className="seg" role="group" aria-label="Chart symbol">{SYMBOLS.map((s) => <button key={s} aria-pressed={chartSym === s} onClick={() => setChartSym(s)}>{SYMBOL_LABEL[s]}</button>)}</div>
              <div className="seg" role="group" aria-label="Chart timeframe">{cfg.tfs.map((t) => <button key={t} aria-pressed={chartTf === t} onClick={() => setChartTf(t)}>{TIMEFRAMES.find((x) => x.id === t)!.label}</button>)}</div>
            </div>
          </div>
          <Chart sym={chartSym} tf={chartTf} />
          <p className="small muted" style={{ marginTop: 8 }}>Amber line: EMA20. Cyan line: EMA50.</p>
        </section>

        <section className="card">
          <h2>Open positions</h2>
          {!st?.open.length ? <p className="empty">No open positions. The bot opens up to {RULES.maxOpen} at once, one per symbol.</p> : (
            <div className="stack">
              {st.open.map((t) => {
                const px = snap.prices[t.symbol], dir = t.side === "Buy" ? 1 : -1;
                const pnl = px ? dir * (px - t.entry) * t.qty : 0;
                const pos = px ? Math.min(1, Math.max(0, (px - Math.min(t.sl, t.tp)) / Math.abs(t.tp - t.sl))) : 0.5;
                return (
                  <div className="pos" key={t.id}>
                    <div className="row between">
                      <b>{SYMBOL_LABEL[t.symbol]} <span className={t.side === "Buy" ? "up" : "down"}>{t.side === "Buy" ? "Long" : "Short"}</span> <span className="muted small">{t.tf}</span></b>
                      <b className={tone(pnl)}>{money(pnl, true)}</b>
                    </div>
                    <div className="meter" aria-hidden="true"><b style={{ left: `calc(${(t.side === "Buy" ? pos : 1 - pos) * 100}% - 1px)` }} /></div>
                    <div className="row between small muted"><span>Stop {t.sl.toFixed(dp(t.symbol))}</span><span>In {t.entry.toFixed(dp(t.symbol))}</span><span>Target {t.tp.toFixed(dp(t.symbol))}</span></div>
                    {(running || snap.status === "locked") && <button className="btn danger" onClick={() => void bot.closeNow(t.id)}>Close now</button>}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className="card">
          <h2>Activity</h2>
          {!snap.log.length ? <p className="empty">Press Start. The bot reads the market, then watches for setups.</p> : (
            <ul className="log">{snap.log.map((l, i) => <li key={`${l.t}${i}`}><time>{clock(l.t)}</time><span className={l.kind}>{l.text}</span></li>)}</ul>
          )}
        </section>
      </div>

      {snap.lockNotice && (
        <Modal alert onClose={bot.dismissLockNotice}>
          <h2>Trading is paused for today</h2>
          <p>The bot hit {RULES.maxConsecLosses} losses in a row, so it stopped to protect your balance. It cannot start again until {st?.lockedUntil ? new Date(st.lockedUntil).toLocaleString([], { weekday: "long", hour: "2-digit", minute: "2-digit" }) : "tomorrow"} (00:00 UTC). Trades resume the next day.</p>
          <button className="btn primary" onClick={bot.dismissLockNotice}>Understood</button>
        </Modal>
      )}
      {confirmLive && (
        <Modal onClose={() => setConfirmLive(false)}>
          <h2>Trade with real money?</h2>
          <p>The bot will place real orders on your live Bybit account: {RULES.stakePct * 100}% of your balance per trade at up to {cfg.leverage}x. Losses are possible. Each trade has a stop loss on Bybit.</p>
          <div className="row"><button className="btn primary" onClick={() => { setConfirmLive(false); void bot.start(cfg); }}>Start live trading</button><button className="btn" onClick={() => setConfirmLive(false)}>Cancel</button></div>
        </Modal>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ trades */

function TradesView({ cfg }: { cfg: Config }) {
  const snap = useSyncExternalStore(bot.subscribe, bot.getSnapshot);
  const [rows, setRows] = useState<Trade[] | null>(null);
  const [err, setErr] = useState("");
  const key = `${snap.state?.tradesToday}-${snap.state?.open.length}-${snap.state?.pnlToday}`;
  useEffect(() => { api<Trade[]>(`/trades?mode=${cfg.mode}`).then(setRows).catch((e: Error) => setErr(e.message)); }, [cfg.mode, key]);
  const closed = (rows ?? []).filter((r) => r.status === "closed");
  const wins = closed.filter((r) => (r.pnl ?? 0) > 0).length;
  const net = closed.reduce((s, r) => s + (r.pnl ?? 0), 0);
  return (
    <section className="card">
      <h2>Trade history</h2>
      {err && <p className="err">{err}</p>}
      <div className="row between" style={{ margin: "10px 0" }}>
        <span>{closed.length} closed</span><span>Win rate {closed.length ? Math.round((wins / closed.length) * 100) : 0}%</span><b className={tone(net)}>{money(net, true)}</b>
      </div>
      {!rows?.length ? <p className="empty">No trades yet.</p> : (
        <div className="table">
          <div className="tr th" style={{ ["--cols" as string]: 6 }}><span>Opened</span><span>Symbol</span><span>Side</span><span>Entry</span><span>Exit</span><span>Result</span></div>
          {rows.map((r) => (
            <div className="tr" style={{ ["--cols" as string]: 6 }} key={r.id}>
              <span className="muted">{new Date(r.openedAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
              <span>{SYMBOL_LABEL[r.symbol]} {r.tf}</span>
              <span className={r.side === "Buy" ? "up" : "down"}>{r.side === "Buy" ? "Long" : "Short"}</span>
              <span>{r.entry.toFixed(dp(r.symbol))}</span>
              <span className="muted">{r.status === "open" ? "open" : r.reason}</span>
              <b className={tone(r.pnl ?? 0)}>{r.pnl == null ? "–" : money(r.pnl, true)}</b>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ backtest */

function TestView({ me, cfg }: { me: Me; cfg: Config }) {
  const [rows, setRows] = useState<BtRow[]>([]);
  const [busy, setBusy] = useState(false), [err, setErr] = useState("");
  const run = async () => {
    setBusy(true); setErr(""); setRows([]);
    try { await runBacktests(cfg.mode === "bybit" ? me.env : "live", cfg.tfs, (r) => setRows((x) => [...x, r]), cfg.leverage); }
    catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const tot = rows.reduce((s, r) => ({ n: s.n + r.trades, ret: s.ret + r.returnPct, r: s.r + r.netR }), { n: 0, ret: 0, r: 0 });
  return (
    <section className="card">
      <h2>Test the strategy on real Bybit history</h2>
      <p className="muted small" style={{ margin: "8px 0 12px" }}>Replays about 2,000 candles per symbol on {cfg.tfs.map((t) => TIMEFRAMES.find((x) => x.id === t)!.label).join(", ")} with the same entry, stop, target, fee and 4-loss rules as the live bot. Entries happen on the next candle's open. Past results do not promise future results; run it on every timeframe you plan to use and only go live if the numbers hold.</p>
      <button className="btn primary" onClick={() => void run()} disabled={busy}>{busy ? "Running…" : "Run backtest"}</button>
      {err && <p className="err" style={{ marginTop: 8 }}>{err}</p>}
      {rows.length > 0 && (
        <div className="table" style={{ marginTop: 14 }}>
          <div className="tr th" style={{ ["--cols" as string]: 8 }}><span>Pair</span><span>Trades</span><span>Win rate</span><span>Avg R</span><span>Profit factor</span><span>Max drawdown</span><span>Per day</span><span>Return</span></div>
          {rows.map((r) => (
            <div className="tr" style={{ ["--cols" as string]: 8 }} key={r.symbol + r.tf}>
              <b>{SYMBOL_LABEL[r.symbol]} {r.tf}</b><span>{r.trades}</span><span>{(r.winRate * 100).toFixed(0)}%</span>
              <span className={tone(r.avgR)}>{r.avgR.toFixed(2)}R</span><span>{Number.isFinite(r.profitFactor) ? r.profitFactor.toFixed(2) : "–"}</span>
              <span>{r.maxDdR.toFixed(1)}R</span><span>{r.perDay.toFixed(1)}</span><b className={tone(r.returnPct)}>{r.returnPct.toFixed(2)}%</b>
            </div>
          ))}
          <div className="tr" style={{ ["--cols" as string]: 8 }}><b>All</b><b>{tot.n}</b><span /><b className={tone(tot.r)}>{tot.r.toFixed(1)}R</b><span /><span /><span /><b className={tone(tot.ret)}>{tot.ret.toFixed(2)}%</b></div>
        </div>
      )}
      {rows.length > 0 && <p className="small muted" style={{ marginTop: 8 }}>R = one stop-loss distance. Return is the sum of trade results as a percent of the account at {RULES.stakePct * 100}% stake and {cfg.leverage}x, after fees, not compounded.</p>}
    </section>
  );
}

/* ------------------------------------------------------------------ settings */

function SettingsView({ me, cfg, setCfg, refresh, signOut }: { me: Me; cfg: Config; setCfg: (c: Config) => void; refresh: () => void; signOut: () => void }) {
  const [key, setKey] = useState(""), [sec, setSec] = useState(""), [env, setEnv] = useState<"testnet" | "live">(me.env);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null), [busy, setBusy] = useState(false);
  const save = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setMsg(null);
    try {
      const r = await api<{ equity: number }>("/keys", "PUT", { apiKey: key, apiSecret: sec, env });
      setMsg({ ok: true, text: `Connected. Balance ${money(r.equity)}.` }); setKey(""); setSec(""); refresh();
    } catch (x) { setMsg({ ok: false, text: (x as Error).message }); } finally { setBusy(false); }
  };
  const [paper, setPaper] = useState(String(cfg.paperStart));
  return (
    <div className="grid even">
      <section className="card">
        <h2>Bybit connection</h2>
        <form className="stack" onSubmit={save}>
          <p className="muted small">{me.hasKeys ? `Connected to ${me.env === "live" ? "live" : "testnet"} with key ${me.keyHint}. Enter new keys to replace them.` : "No keys saved yet. Paper trading works without them."}</p>
          <div className="seg" role="group" aria-label="Environment">
            <button type="button" aria-pressed={env === "testnet"} onClick={() => setEnv("testnet")}>Testnet (fake funds)</button>
            <button type="button" aria-pressed={env === "live"} onClick={() => setEnv("live")}>Live (real funds)</button>
          </div>
          <label className="field"><span>API key</span><input type="text" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} required /></label>
          <label className="field"><span>API secret</span><input type="password" autoComplete="off" value={sec} onChange={(e) => setSec(e.target.value)} required /></label>
          {msg && <p className={msg.ok ? "ok" : "err"} role="status">{msg.text}</p>}
          <div className="row"><button className="btn primary" disabled={busy}>{busy ? "Checking…" : "Save and test"}</button>
            {me.hasKeys && <button type="button" className="btn danger" onClick={async () => { await api("/keys", "DELETE"); refresh(); }}>Remove keys</button>}</div>
          <ol className="small muted" style={{ paddingLeft: 18, margin: 0, display: "grid", gap: 4 }}>
            <li>On Bybit create an API key with Contract, Orders and Positions permission only. Never enable withdrawals.</li>
            <li>Testnet keys come from testnet.bybit.com and work only there.</li>
            <li>Your secret is encrypted before it is stored and is never sent back to the browser.</li>
          </ol>
        </form>
      </section>
      <div className="stack">
        <section className="card">
          <h2>Paper trading</h2>
          <label className="field"><span>Starting paper balance (minimum ${RULES.minDeposit})</span>
            <input type="number" min={RULES.minDeposit} step={50} value={paper} onChange={(e) => { setPaper(e.target.value); const n = Number(e.target.value); if (n >= RULES.minDeposit) setCfg({ ...cfg, paperStart: n }); }} /></label>
          <button className="btn danger" style={{ marginTop: 10 }} onClick={async () => { if (confirm("Delete all paper trades and start fresh?")) { await api("/paper", "DELETE"); void bot.peek(cfg); } }}>Reset paper history</button>
        </section>
        <section className="card">
          <h2>Account</h2>
          <p className="muted small" style={{ marginBottom: 10 }}>Signed in as {me.email}</p>
          <button className="btn" onClick={signOut}>Sign out</button>
        </section>
        <section className="card">
          <h2>How the bot trades</h2>
          <ul className="small muted" style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 4 }}>
            <li>Stake {RULES.stakePct * 100}% of balance as margin per trade, up to {RULES.maxLeverage}x leverage. Minimum balance ${RULES.minDeposit}.</li>
            <li>Stop loss sits past the recent swing (1 to 2.5 ATR). Target is {RULES.rr}x the stop distance. Stop moves to break-even at {RULES.beAtR}R. Trades older than {RULES.timeStopBars} candles are closed.</li>
            <li>Max {RULES.maxDaily} trades a day, {RULES.maxOpen} open at once. It aims for {RULES.targetDaily}+ but never forces a weak trade.</li>
            <li>{RULES.maxConsecLosses} losses in a row stops trading until 00:00 UTC the next day.</li>
            <li>BTC, ETH and gold (XAUUSDT) only.</li>
          </ul>
        </section>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ app */

export default function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [view, setView] = useState<View>("bot");
  const [cfg, setCfgState] = useState<Config>(() => ({
    mode: ls.get<Mode>("mode", "paper"), tfs: ls.get<TfId[]>("tfs", ["5"]), leverage: ls.get("lev", 3), paperStart: ls.get("paperStart", 1000), env: "testnet",
  }));
  const [installHelp, setInstallHelp] = useState(false);
  const inst = useInstall();

  const load = useCallback(async () => {
    try { setMe(await api<Me>("/me")); } catch (e) { setMe(e instanceof ApiError && e.status === 401 ? null : null); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const fullCfg = useMemo(() => ({ ...cfg, env: me?.env ?? "testnet" }), [cfg, me?.env]);
  const setCfg = (c: Config) => { setCfgState(c); ls.set("mode", c.mode); ls.set("tfs", c.tfs); ls.set("lev", c.leverage); ls.set("paperStart", c.paperStart); };
  const signOut = async () => { bot.stop(); await api("/auth/logout", "POST").catch(() => {}); setMe(null); };

  if (me === undefined) return <div className="auth"><p className="muted">Loading…</p></div>;
  if (me === null) return <AuthScreen onDone={() => void load()} />;

  const tabs: [View, string][] = [["bot", "Bot"], ["trades", "Trades"], ["test", "Backtest"], ["settings", "Settings"]];
  return (
    <div className="app">
      <header className="top">
        <div className="brand"><Logo /> Scalper</div>
        {!inst.installed && <button className="btn" onClick={async () => { if (!(await inst.install())) setInstallHelp(true); }}>Install app</button>}
      </header>
      <nav className="nav" aria-label="Sections">
        {tabs.map(([v, l]) => <button key={v} aria-current={view === v ? "page" : undefined} onClick={() => setView(v)}>{l}</button>)}
      </nav>
      <main>
        {view === "bot" && <BotView me={me} cfg={fullCfg} setCfg={setCfg} go={setView} />}
        {view === "trades" && <TradesView cfg={fullCfg} />}
        {view === "test" && <TestView me={me} cfg={fullCfg} />}
        {view === "settings" && <SettingsView me={me} cfg={fullCfg} setCfg={setCfg} refresh={() => void load()} signOut={() => void signOut()} />}
      </main>
      {installHelp && (
        <Modal onClose={() => setInstallHelp(false)}>
          <h2>Install Scalper on this device</h2>
          {inst.ios ? (
            <ol><li>Tap the Share button in Safari.</li><li>Choose Add to Home Screen.</li><li>Tap Add.</li></ol>
          ) : (
            <ol><li>Open your browser menu (the three dots or the address bar icon).</li><li>Choose Install app, or Add to Home screen.</li><li>If you don't see it, open this page in Chrome, Edge or Safari.</li></ol>
          )}
          <button className="btn primary" onClick={() => setInstallHelp(false)}>Got it</button>
        </Modal>
      )}
    </div>
  );
}
