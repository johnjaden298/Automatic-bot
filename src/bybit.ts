/** Browser-side Bybit access: public market data (REST + live WebSocket) and our own /api client. */
import type { Candle, Spec } from "./engine";

export type FeedEnv = "live" | "testnet";
const REST: Record<FeedEnv, string> = { live: "https://api.bybit.com", testnet: "https://api-testnet.bybit.com" };
const WS: Record<FeedEnv, string> = {
  live: "wss://stream.bybit.com/v5/public/linear",
  testnet: "wss://stream-testnet.bybit.com/v5/public/linear",
};

/* ------------------------------------------------------------------ our API */

export class ApiError extends Error {
  status: number;
  constructor(status: number, msg: string) { super(msg); this.status = status; }
}

export async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  let r: Response;
  try {
    r = await fetch(`/api${path}`, {
      method, credentials: "same-origin",
      headers: { "content-type": "application/json", "x-sb": "1" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch { throw new ApiError(0, "No connection. Check your internet and try again."); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(r.status, data.error || `Request failed (${r.status})`);
  return data as T;
}

/* ------------------------------------------------------------------ market data */

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Direct from Bybit first; falls back to our function if the browser is blocked from reaching Bybit. */
async function market(name: string, params: Record<string, string>, env: FeedEnv): Promise<Obj> {
  const qs = new URLSearchParams(params);
  try {
    const r = await fetch(`${REST[env]}/v5/market/${name}?${qs}`);
    const j = await r.json();
    if (j.retCode === 0) return j.result;
    throw new Error(j.retMsg);
  } catch {
    qs.set("env", env);
    const r = await fetch(`/api/market/${name}?${qs}`);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Could not load market data from Bybit");
    return j;
  }
}

export async function fetchKlines(symbol: string, interval: string, total = 300, env: FeedEnv = "live", startAfter?: number): Promise<Candle[]> {
  const out: Candle[] = [];
  let end: number | undefined;
  while (out.length < total) {
    const limit = Math.min(1000, total - out.length);
    const p: Record<string, string> = { category: "linear", symbol, interval, limit: String(limit) };
    if (end) p.end = String(end);
    if (startAfter && !end) p.start = String(startAfter);
    const res = await market("kline", p, env);
    const list = (res.list || []) as string[][];
    if (!list.length) break;
    const chunk = list.map((k) => ({ t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] })).reverse();
    out.unshift(...chunk);
    end = chunk[0].t - 1;
    if (list.length < limit || startAfter) break;
  }
  return out;
}

/** null = symbol is not listed in this environment */
export async function fetchSpec(symbol: string, env: FeedEnv): Promise<Spec | null> {
  const res = await market("instruments-info", { category: "linear", symbol }, env);
  const it = res.list?.[0];
  if (!it) return null;
  return {
    tick: Number(it.priceFilter.tickSize),
    qtyStep: Number(it.lotSizeFilter.qtyStep),
    minQty: Number(it.lotSizeFilter.minOrderQty),
    minNotional: Number(it.lotSizeFilter.minNotionalValue || 5),
  };
}

/* ------------------------------------------------------------------ live feed */

export type FeedStatus = "connecting" | "live" | "down";
interface Handlers {
  kline: (symbol: string, interval: string, c: Candle, confirmed: boolean) => void;
  tick: (symbol: string, price: number) => void;
  status: (s: FeedStatus) => void;
  reconnected: () => void;
}

export class Feed {
  private ws?: WebSocket;
  private closed = false;
  private retry = 0;
  private ping?: number;
  private everOpen = false;
  constructor(private env: FeedEnv, private topics: string[], private h: Handlers) {}

  connect() {
    this.h.status("connecting");
    const ws = (this.ws = new WebSocket(WS[this.env]));
    ws.onopen = () => {
      this.retry = 0;
      for (let i = 0; i < this.topics.length; i += 10) ws.send(JSON.stringify({ op: "subscribe", args: this.topics.slice(i, i + 10) }));
      window.clearInterval(this.ping);
      this.ping = window.setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ op: "ping" })), 20000);
      this.h.status("live");
      if (this.everOpen) this.h.reconnected(); // candles may have been missed while offline
      this.everOpen = true;
    };
    ws.onmessage = (ev) => {
      let m: Obj;
      try { m = JSON.parse(ev.data); } catch { return; }
      const topic: string | undefined = m.topic;
      if (!topic) return;
      if (topic.startsWith("kline.")) {
        const [, interval, symbol] = topic.split(".");
        for (const k of m.data) this.h.kline(symbol, interval, { t: +k.start, o: +k.open, h: +k.high, l: +k.low, c: +k.close, v: +k.volume }, !!k.confirm);
      } else if (topic.startsWith("tickers.") && m.data?.lastPrice) {
        this.h.tick(m.data.symbol, +m.data.lastPrice);
      }
    };
    ws.onclose = () => {
      window.clearInterval(this.ping);
      if (this.closed) return;
      this.h.status("down");
      window.setTimeout(() => !this.closed && this.connect(), Math.min(15000, 1000 * 2 ** this.retry++));
    };
    ws.onerror = () => ws.close();
  }

  close() {
    this.closed = true;
    window.clearInterval(this.ping);
    this.ws?.close();
  }
}
