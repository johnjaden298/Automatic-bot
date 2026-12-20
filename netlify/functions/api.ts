/**
 * Single Netlify Function (served at /api/*): auth, encrypted Bybit key storage, order guard rails,
 * and a signed Bybit proxy. All trading rules are enforced HERE as well as in the browser, so a
 * second tab or a tampered client cannot bypass the loss lock, daily cap or position limits.
 */
import { neon } from "@neondatabase/serverless";
import * as crypto from "node:crypto";
import { RULES, SYMBOLS } from "../../src/engine";

/* ----------------------------------------------------------------- plumbing */

class HttpError extends Error {
  status: number;
  constructor(status: number, msg: string) { super(msg); this.status = status; }
}
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

let _sql: ReturnType<typeof neon> | null = null;
const db = () => {
  if (_sql) return _sql;
  const url = process.env.DATABASE_URL || process.env.NETLIFY_DATABASE_URL;
  if (!url) throw new HttpError(500, "Server is missing DATABASE_URL (Neon connection string)");
  return (_sql = neon(url));
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;
const q = (strings: TemplateStringsArray, ...vals: unknown[]) => (db() as unknown as (s: TemplateStringsArray, ...v: unknown[]) => Promise<Row[]>)(strings, ...vals);

let schemaReady: Promise<void> | null = null;
function ensureSchema() {
  schemaReady ??= (async () => {
    await q`CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY, email TEXT UNIQUE NOT NULL, pw_hash TEXT NOT NULL,
      fails INT NOT NULL DEFAULT 0, locked_until TIMESTAMPTZ,
      key_enc TEXT, secret_enc TEXT, env TEXT NOT NULL DEFAULT 'testnet',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now())`;
    await q`CREATE TABLE IF NOT EXISTS trades (
      id SERIAL PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      mode TEXT NOT NULL, symbol TEXT NOT NULL, side TEXT NOT NULL, tf TEXT, qty NUMERIC NOT NULL,
      entry NUMERIC NOT NULL, sl NUMERIC NOT NULL, tp NUMERIC NOT NULL, risk_usd NUMERIC NOT NULL, score INT,
      status TEXT NOT NULL DEFAULT 'open', opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      closed_at TIMESTAMPTZ, pnl NUMERIC, reason TEXT)`;
    await q`CREATE INDEX IF NOT EXISTS trades_user_mode ON trades (user_id, mode, status)`;
  })().catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}

/* ----------------------------------------------------------------- crypto */

const secret = () => {
  const s = process.env.APP_SECRET;
  if (!s || s.length < 32) throw new HttpError(500, "Server is missing APP_SECRET (needs 32+ characters)");
  return s;
};
const subkey = (label: string) => Buffer.from(crypto.hkdfSync("sha256", secret(), "scalper-pwa", label, 32));
const scrypt = (pw: string, salt: Buffer) => new Promise<Buffer>((res, rej) => crypto.scrypt(pw, salt, 64, (e, k) => (e ? rej(e) : res(k))));

async function hashPw(pw: string) {
  const salt = crypto.randomBytes(16);
  return `${salt.toString("base64")}:${(await scrypt(pw, salt)).toString("base64")}`;
}
async function checkPw(pw: string, stored: string) {
  const [s, k] = stored.split(":");
  const d = await scrypt(pw, Buffer.from(s, "base64"));
  const kb = Buffer.from(k, "base64");
  return d.length === kb.length && crypto.timingSafeEqual(d, kb);
}
const b64u = (v: string | Buffer) => Buffer.from(v).toString("base64url");
function signToken(uid: number) {
  const head = b64u(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64u(JSON.stringify({ uid, exp: Math.floor(Date.now() / 1000) + 7 * 86400 }));
  return `${head}.${body}.${crypto.createHmac("sha256", subkey("jwt")).update(`${head}.${body}`).digest("base64url")}`;
}
function verifyToken(tok: string): number | null {
  const p = tok.split(".");
  if (p.length !== 3) return null;
  const want = crypto.createHmac("sha256", subkey("jwt")).update(`${p[0]}.${p[1]}`).digest();
  const got = Buffer.from(p[2], "base64url");
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  try {
    const body = JSON.parse(Buffer.from(p[1], "base64url").toString());
    return body.exp > Date.now() / 1000 ? Number(body.uid) : null;
  } catch { return null; }
}
function encrypt(text: string) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", subkey("enc"), iv);
  const ct = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64");
}
function decrypt(s: string) {
  const b = Buffer.from(s, "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", subkey("enc"), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8");
}

/* ----------------------------------------------------------------- Bybit */

interface Creds { key: string; secret: string; env: "testnet" | "live" }
const baseUrl = (env: string) => (env === "live" ? process.env.BYBIT_BASE_URL || "https://api.bybit.com" : "https://api-testnet.bybit.com");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function bybit(c: Creds, method: "GET" | "POST", path: string, params: Record<string, unknown> = {}): Promise<Row> {
  const ts = Date.now().toString(), rw = "5000";
  let url = baseUrl(c.env) + path;
  let body: string | undefined, payload: string;
  if (method === "GET") {
    const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
    payload = qs;
    if (qs) url += `?${qs}`;
  } else { body = payload = JSON.stringify(params); }
  const sign = crypto.createHmac("sha256", c.secret).update(ts + c.key + rw + payload).digest("hex");
  const r = await fetch(url, {
    method, body,
    headers: { "content-type": "application/json", "X-BAPI-API-KEY": c.key, "X-BAPI-TIMESTAMP": ts, "X-BAPI-RECV-WINDOW": rw, "X-BAPI-SIGN": sign },
  });
  const text = await r.text();
  let j: Row;
  try { j = JSON.parse(text); } catch {
    throw new HttpError(502, `Bybit did not answer with JSON (HTTP ${r.status}). If this is a 403, Bybit is blocking this server's region: set BYBIT_BASE_URL to another Bybit domain or change the Netlify Functions region.`);
  }
  if (j.retCode !== 0) throw new HttpError(502, `Bybit: ${j.retMsg} (${j.retCode})`);
  return j.result ?? {};
}

async function publicGet(env: string, path: string, params: Record<string, string>) {
  const r = await fetch(`${baseUrl(env)}${path}?${new URLSearchParams(params)}`);
  const j = await r.json().catch(() => null);
  if (!j || j.retCode !== 0) throw new HttpError(502, `Bybit market data error: ${j?.retMsg ?? r.status}`);
  return j.result as Row;
}

async function wallet(c: Creds) {
  try {
    const r = await bybit(c, "GET", "/v5/account/wallet-balance", { accountType: "UNIFIED" });
    const a = r.list?.[0];
    if (a && Number(a.totalEquity) > 0) return { equity: Number(a.totalEquity), available: Number(a.totalAvailableBalance) };
  } catch { /* classic account: fall through */ }
  const r = await bybit(c, "GET", "/v5/account/wallet-balance", { accountType: "CONTRACT", coin: "USDT" });
  const coin = r.list?.[0]?.coin?.[0];
  return { equity: Number(coin?.equity || 0), available: Number(coin?.availableToWithdraw || 0) };
}

async function position(c: Creds, symbol: string) {
  const r = await bybit(c, "GET", "/v5/position/list", { category: "linear", symbol });
  const p = (r.list || []).find((x: Row) => Number(x.size) > 0);
  return p ? { size: Number(p.size), side: String(p.side), avgPrice: Number(p.avgPrice) } : null;
}

/* ----------------------------------------------------------------- state */

const T = (r: Row) => ({
  id: Number(r.id), mode: r.mode as string, symbol: r.symbol as string, side: r.side as "Buy" | "Sell", tf: r.tf as string,
  qty: Number(r.qty), entry: Number(r.entry), sl: Number(r.sl), tp: Number(r.tp), riskUsd: Number(r.risk_usd),
  score: r.score == null ? null : Number(r.score), status: r.status as string,
  openedAt: new Date(r.opened_at).toISOString(), closedAt: r.closed_at ? new Date(r.closed_at).toISOString() : null,
  pnl: r.pnl == null ? null : Number(r.pnl), reason: (r.reason as string) ?? null,
});
type Trade = ReturnType<typeof T>;

async function dayState(uid: number, mode: string) {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const iso = start.toISOString();
  const [{ n }] = await q`SELECT count(*)::int AS n FROM trades WHERE user_id=${uid} AND mode=${mode} AND opened_at >= ${iso}::timestamptz`;
  const closed = await q`SELECT pnl FROM trades WHERE user_id=${uid} AND mode=${mode} AND status='closed' AND closed_at >= ${iso}::timestamptz ORDER BY closed_at DESC, id DESC`;
  let consec = 0;
  for (const r of closed) { if (Number(r.pnl) < 0) consec++; else break; }
  const open = (await q`SELECT * FROM trades WHERE user_id=${uid} AND mode=${mode} AND status='open' ORDER BY id`).map(T);
  const pnlToday = closed.reduce((s, r) => s + Number(r.pnl), 0);
  const locked = consec >= RULES.maxConsecLosses;
  return {
    mode, tradesToday: Number(n), consecLosses: consec, locked,
    lockedUntil: locked ? new Date(start.getTime() + 86400000).toISOString() : null, open, pnlToday,
  };
}

/* ----------------------------------------------------------------- users */

interface User { id: number; email: string; key_enc: string | null; secret_enc: string | null; env: "testnet" | "live" }
const creds = (u: User): Creds => {
  if (!u.key_enc || !u.secret_enc) throw new HttpError(400, "Add your Bybit API key first (Settings).");
  return { key: decrypt(u.key_enc), secret: decrypt(u.secret_enc), env: u.env };
};
const modeKey = (u: User, mode: unknown) => (mode === "paper" ? "paper" : u.env);

function cookie(req: Request, tok: string, maxAge: number) {
  return `sb=${tok}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${req.url.startsWith("https") ? "; Secure" : ""}`;
}
async function currentUser(req: Request): Promise<User> {
  const m = /(?:^|;\s*)sb=([^;]+)/.exec(req.headers.get("cookie") || "");
  const uid = m ? verifyToken(m[1]) : null;
  if (!uid) throw new HttpError(401, "Please sign in");
  const [u] = await q`SELECT id,email,key_enc,secret_enc,env FROM users WHERE id=${uid}`;
  if (!u) throw new HttpError(401, "Please sign in");
  return u as User;
}

/* ----------------------------------------------------------------- trade logic */

async function settle(c: Creds, t: Trade, reason: string) {
  const since = new Date(t.openedAt).getTime() - 10000;
  const r = await bybit(c, "GET", "/v5/position/closed-pnl", { category: "linear", symbol: t.symbol, startTime: since, limit: 50 });
  const rows = (r.list || []).filter((x: Row) => Number(x.createdTime) >= since);
  if (!rows.length) return false; // exchange has not booked it yet; the next sync retries
  const pnl = rows.reduce((s: number, x: Row) => s + Number(x.closedPnl), 0);
  await q`UPDATE trades SET status='closed', closed_at=now(), pnl=${pnl}, reason=${reason} WHERE id=${t.id}`;
  return true;
}

async function openTrade(u: User, b: Row) {
  const mode = modeKey(u, b.mode);
  const symbol = String(b.symbol);
  const side = b.side === "Sell" ? "Sell" : b.side === "Buy" ? "Buy" : null;
  if (!(SYMBOLS as readonly string[]).includes(symbol) || !side) throw new HttpError(400, "Only BTCUSDT, ETHUSDT and XAUUSDT are allowed");
  const qty = Number(b.qty), entry = Number(b.entry), sl = Number(b.sl), tp = Number(b.tp);
  const lev = Math.min(RULES.maxLeverage, Math.max(1, Math.floor(Number(b.leverage) || 1)));
  if (![qty, entry, sl, tp].every((x) => Number.isFinite(x) && x > 0)) throw new HttpError(400, "Invalid order values");
  if (side === "Buy" ? !(sl < entry && entry < tp) : !(tp < entry && entry < sl)) throw new HttpError(400, "Stop loss / take profit are on the wrong side of entry");

  const st = await dayState(u.id, mode);
  if (st.locked) throw new HttpError(423, `${RULES.maxConsecLosses} losses in a row. Trading is paused until ${st.lockedUntil}.`);
  if (st.tradesToday >= RULES.maxDaily) throw new HttpError(429, `Daily limit of ${RULES.maxDaily} trades reached`);
  if (st.open.length >= RULES.maxOpen) throw new HttpError(409, `Already ${RULES.maxOpen} positions open`);
  if (st.open.some((o) => o.symbol === symbol)) throw new HttpError(409, `${symbol} already has an open position`);

  const c = mode === "paper" ? null : creds(u);
  const equity = c ? (await wallet(c)).equity : Number(b.equity);
  if (!(equity >= RULES.minDeposit)) throw new HttpError(400, `Minimum balance is $${RULES.minDeposit}`);
  const ref = c ? Number((await publicGet(c.env, "/v5/market/tickers", { category: "linear", symbol })).list?.[0]?.lastPrice) : entry;
  if (!(ref > 0)) throw new HttpError(502, "Could not read the current price");
  if (qty * ref > equity * RULES.stakePct * lev * 1.05) throw new HttpError(400, "Order is larger than the 5% stake rule");

  let fill = entry;
  if (c) {
    try { await bybit(c, "POST", "/v5/position/set-leverage", { category: "linear", symbol, buyLeverage: String(lev), sellLeverage: String(lev) }); }
    catch (e) { if (!/110043|not modified/i.test((e as Error).message)) throw e; }
    await bybit(c, "POST", "/v5/order/create", {
      category: "linear", symbol, side, orderType: "Market", qty: String(qty), positionIdx: 0,
      takeProfit: String(tp), stopLoss: String(sl), tpslMode: "Full", tpTriggerBy: "LastPrice", slTriggerBy: "LastPrice",
    });
    await sleep(700);
    const pos = await position(c, symbol).catch(() => null);
    if (pos && pos.avgPrice > 0) fill = pos.avgPrice;
  }
  const risk = qty * Math.abs(fill - sl);
  const [row] = await q`INSERT INTO trades (user_id,mode,symbol,side,tf,qty,entry,sl,tp,risk_usd,score)
    VALUES (${u.id},${mode},${symbol},${side},${String(b.tf ?? "")},${qty},${fill},${sl},${tp},${risk},${b.score == null ? null : Number(b.score)}) RETURNING *`;
  return T(row);
}

async function ownTrade(u: User, id: unknown) {
  const [r] = await q`SELECT * FROM trades WHERE id=${Number(id)} AND user_id=${u.id}`;
  if (!r) throw new HttpError(404, "Trade not found");
  return T(r);
}

async function closeTrade(u: User, b: Row) {
  const t = await ownTrade(u, b.id);
  if (t.status !== "open") return t;
  const reason = String(b.reason || "manual").slice(0, 20);
  if (t.mode === "paper") {
    const exit = Number(b.price);
    if (!(exit > 0)) throw new HttpError(400, "Missing exit price");
    const dir = t.side === "Buy" ? 1 : -1;
    const pnl = dir * (exit - t.entry) * t.qty - (t.entry + exit) * t.qty * 0.00055; // taker fee both sides
    await q`UPDATE trades SET status='closed', closed_at=now(), pnl=${pnl}, reason=${reason} WHERE id=${t.id}`;
  } else {
    const c = creds(u);
    const pos = await position(c, t.symbol);
    if (pos) {
      await bybit(c, "POST", "/v5/order/create", {
        category: "linear", symbol: t.symbol, side: pos.side === "Buy" ? "Sell" : "Buy", orderType: "Market", qty: String(pos.size), reduceOnly: true, positionIdx: 0,
      });
      await sleep(1200);
    }
    await settle(c, t, reason);
  }
  return ownTrade(u, t.id);
}

async function syncTrades(u: User, mode: string) {
  if (mode !== "paper") {
    const st = await dayState(u.id, mode);
    if (st.open.length) {
      const c = creds(u);
      for (const t of st.open) {
        const pos = await position(c, t.symbol).catch(() => undefined);
        if (pos === null) await settle(c, t, "exchange");
      }
    }
  }
  return dayState(u.id, mode);
}

/* ----------------------------------------------------------------- routes */

const emailOk = (e: string) => /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/.test(e);

async function route(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/(?:\.netlify\/functions\/)?api/, "") || "/";
  const method = req.method;
  if (method !== "GET" && req.headers.get("x-sb") !== "1") throw new HttpError(403, "Bad request origin");
  const body: Row = method === "GET" ? {} : await req.json().catch(() => ({}));
  await ensureSchema();

  // ---- public Bybit market data passthrough (fallback if the browser cannot reach Bybit directly)
  if (method === "GET" && path.startsWith("/market/")) {
    const p = "/v5/market/" + path.slice(8).replace(/[^a-z-]/gi, "");
    const params = Object.fromEntries(url.searchParams);
    const env = params.env === "testnet" ? "testnet" : "live";
    delete params.env;
    return json(await publicGet(env, p, params));
  }

  // ---- auth
  if (method === "POST" && path === "/auth/register") {
    const email = String(body.email || "").trim().toLowerCase(), pw = String(body.password || "");
    if (!emailOk(email)) throw new HttpError(400, "Enter a valid email address");
    if (pw.length < 8 || pw.length > 200) throw new HttpError(400, "Password must be at least 8 characters");
    const exists = await q`SELECT 1 FROM users WHERE email=${email}`;
    if (exists.length) throw new HttpError(409, "That email already has an account. Sign in instead.");
    const [u] = await q`INSERT INTO users (email,pw_hash) VALUES (${email},${await hashPw(pw)}) RETURNING id`;
    return json({ ok: true }, 200, { "set-cookie": cookie(req, signToken(u.id), 7 * 86400) });
  }
  if (method === "POST" && path === "/auth/login") {
    const email = String(body.email || "").trim().toLowerCase(), pw = String(body.password || "");
    const [u] = await q`SELECT id,pw_hash,fails,locked_until FROM users WHERE email=${email}`;
    if (u?.locked_until && new Date(u.locked_until) > new Date()) throw new HttpError(429, "Too many failed attempts. Try again in 15 minutes.");
    if (!u || !(await checkPw(pw, u.pw_hash))) {
      if (u) {
        const fails = Number(u.fails) + 1;
        if (fails >= 8) await q`UPDATE users SET fails=0, locked_until=now() + interval '15 minutes' WHERE id=${u.id}`;
        else await q`UPDATE users SET fails=${fails} WHERE id=${u.id}`;
      }
      throw new HttpError(401, "Incorrect email or password");
    }
    await q`UPDATE users SET fails=0, locked_until=NULL WHERE id=${u.id}`;
    return json({ ok: true }, 200, { "set-cookie": cookie(req, signToken(u.id), 7 * 86400) });
  }
  if (method === "POST" && path === "/auth/logout") return json({ ok: true }, 200, { "set-cookie": cookie(req, "", 0) });

  // ---- everything below needs a session
  const u = await currentUser(req);

  if (method === "GET" && path === "/me") {
    return json({ email: u.email, hasKeys: !!u.key_enc, env: u.env, keyHint: u.key_enc ? `…${decrypt(u.key_enc).slice(-4)}` : null });
  }
  if (method === "PUT" && path === "/keys") {
    const key = String(body.apiKey || "").trim(), sec = String(body.apiSecret || "").trim();
    const env = body.env === "live" ? "live" : "testnet";
    if (key.length < 8 || sec.length < 16) throw new HttpError(400, "Enter both the API key and the API secret");
    const w = await wallet({ key, secret: sec, env }); // proves the keys work before saving
    await q`UPDATE users SET key_enc=${encrypt(key)}, secret_enc=${encrypt(sec)}, env=${env} WHERE id=${u.id}`;
    return json({ ok: true, env, equity: w.equity });
  }
  if (method === "DELETE" && path === "/keys") {
    await q`UPDATE users SET key_enc=NULL, secret_enc=NULL WHERE id=${u.id}`;
    return json({ ok: true });
  }
  if (method === "GET" && path === "/account") return json(await wallet(creds(u)));

  if (method === "GET" && path === "/state") return json(await dayState(u.id, modeKey(u, url.searchParams.get("mode"))));
  if (method === "GET" && path === "/trades") {
    const mode = modeKey(u, url.searchParams.get("mode"));
    const rows = await q`SELECT * FROM trades WHERE user_id=${u.id} AND mode=${mode} ORDER BY id DESC LIMIT 100`;
    return json(rows.map(T));
  }
  if (method === "POST" && path === "/trade/open") return json(await openTrade(u, body));
  if (method === "POST" && path === "/trade/close") return json(await closeTrade(u, body));
  if (method === "POST" && path === "/trade/sync") return json(await syncTrades(u, modeKey(u, body.mode)));
  if (method === "POST" && path === "/trade/amend") {
    const t = await ownTrade(u, body.id);
    const sl = Number(body.sl);
    if (t.status !== "open" || !(sl > 0)) throw new HttpError(400, "Cannot amend this trade");
    if (t.mode !== "paper") {
      await bybit(creds(u), "POST", "/v5/position/trading-stop", { category: "linear", symbol: t.symbol, stopLoss: String(sl), slTriggerBy: "LastPrice", tpslMode: "Full", positionIdx: 0 });
    }
    await q`UPDATE trades SET sl=${sl} WHERE id=${t.id}`;
    return json(await ownTrade(u, t.id));
  }
  if (method === "DELETE" && path === "/paper") {
    await q`DELETE FROM trades WHERE user_id=${u.id} AND mode='paper'`;
    return json({ ok: true });
  }
  throw new HttpError(404, "Not found");
}

export default async (req: Request): Promise<Response> => {
  try {
    return await route(req);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    console.error(e);
    return json({ error: "Something went wrong on the server. Please try again." }, 500);
  }
};

export const config = { path: "/api/*" };
