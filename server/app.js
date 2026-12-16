/* At Buzz HQ web server: sign-in, the data API (and, from Phase 3, the app itself).
   A request counts as the person whose session cookie it carries; without one it is "nobody" and gets no data. */
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MongoClient } from "mongodb";
import { makeCtx } from "./ctx.js";
import { runQuery, DbError } from "./rest.js";
import { copyFromSupabase } from "./migrate.js";
import { prepare } from "./constraints.js";
import { makeAuth } from "./auth.js";
import { RPC } from "./rpc.js";
import { bus } from "./live.js";
import { allowed } from "./policies.js";
import { PK } from "./rest.js";

const COOKIE = "hq_session";
const readCookie = req => { const m = String(req.headers.cookie || "").match(/(?:^|;\s*)hq_session=([0-9a-f]{64})/); return m ? m[1] : null; };

export function createApp({ uri, dbName = "atbuzz_hq", client = null, identify = null, supabase = {}, setupCode = "", appUrl = "" } = {}) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use((req, res, next) => { res.set({ "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY", "X-Robots-Tag": "noindex, nofollow" }); next(); });

  let ready = null, auth = null;
  const connect = () => ready ??= (async () => {
    if (!client && !uri) throw new Error("MONGODB_URI is not set");
    const c = client || new MongoClient(uri, { serverSelectionTimeoutMS: 8000, maxPoolSize: 10 });
    if (!client) await c.connect();
    const db = c.db(dbName);
    await prepare(db);
    auth = makeAuth(db, { setupCode, appUrl });
    await auth.prepare();
    /* First start with the Supabase key present: copy the data once. */
    if (supabase.url && supabase.key && !(await db.collection("_meta").findOne({ _id: "copy" })))
      copyFromSupabase(db, { url: supabase.url, key: supabase.key }).catch(e => console.error(new Date().toISOString(), "copy failed:", e.message));
    return db;
  })().catch(e => { ready = null; throw e; });

  /* The app itself: the same index.html as GitHub Pages, with the Supabase library swapped for hq-client.js. */
  const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const page = (file, type) => (req, res) => res.set("Cache-Control", "no-cache").type(type).sendFile(path.join(ROOT, file));
  app.get(["/", "/index.html"], page("index.html", "html"));
  app.get("/setup", page("public/setup.html", "html"));
  app.get("/vendor/supabase.js", page("public/hq-client.js", "js"));
  app.get("/config.js", (req, res) => res.set("Cache-Control", "no-cache").type("js").send('window.ABHQ_CONFIG={supabaseUrl:"same-site",supabaseAnonKey:"signed-in-by-cookie",server:true};'));
  app.use("/brand", express.static(path.join(ROOT, "brand"), { maxAge: "7d", index: false }));
  const api = express.Router();
  app.use("/api", api);
  api.use((req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); });
  api.use(express.json({ limit: "1mb" }));
  /* Forms posted from another site are refused, so a page elsewhere can't act for a signed-in person. */
  api.use((req, res, next) => {
    if (req.method === "GET") return next();
    const o = req.headers.origin;
    if (o && o !== "null") { try { if (new URL(o).host !== req.headers.host) return res.status(403).json({ error: { message: "Not allowed from another site", code: "403" } }); } catch { return res.status(403).end(); } }
    else if (!req.is("application/json")) return res.status(415).json({ error: { message: "Send JSON", code: "415" } });
    next();
  });
  const who = identify || (async req => auth.whoIs(readCookie(req)));
  const setCookie = (req, res, t) => res.cookie(COOKIE, t, { httpOnly: true, secure: req.secure, sameSite: "lax", path: "/", maxAge: 30 * 864e5 });
  const send = (res, e) => {
    if (e instanceof DbError) return res.status(e.status).json({ data: null, error: { message: e.message, code: e.code } });
    console.error(new Date().toISOString(), e.message.replace(/mongodb(\+srv)?:\/\/\S+/g, "[address hidden]"));
    res.status(503).json({ data: null, error: { message: "The database is not reachable right now. Try again in a minute.", code: "503" } });
  };
  const route = (path, fn) => api.post(path, async (req, res) => { try { const db = await connect(); await fn(req, res, db, req.body || {}); } catch (e) { send(res, e); } });
  const signedIn = async (req, db) => { const email = await who(req, db); if (!email) throw new DbError("Sign in first", "AUTH", 401); return makeCtx(db, email); };
  const begin = (req, res, t) => { setCookie(req, res, t); res.json({ ok: true }); };

  api.get("/me", async (req, res) => {
    try {
      const db = await connect(), email = await who(req, db);
      if (!email) return res.json({ me: null, setup: await auth.setupOpen() });
      const x = await makeCtx(db, email);
      res.json({ me: x.me ? { email, name: x.name, role: x.role, dept: x.dept, client: x.client || null } : null });
    } catch (e) { send(res, e); }
  });
  route("/login", async (req, res, db, b) => begin(req, res, await auth.signIn(req.ip, b.email, b.password)));
  route("/logout", async (req, res) => { await auth.close(readCookie(req)); res.clearCookie(COOKIE, { path: "/" }); res.json({ ok: true }); });
  route("/send-link", async (req, res, db, b) => { await auth.sendSignInLink(req.ip, b.email); res.json({ ok: true }); });
  route("/forgot", async (req, res, db, b) => { await auth.sendReset(req.ip, b.email); res.json({ ok: true }); });
  route("/use-link", async (req, res, db, b) => begin(req, res, await auth.redeemSignIn(b.token)));
  route("/link-who", async (req, res, db, b) => res.json({ email: await auth.peekReset(b.token) }));
  route("/reset", async (req, res, db, b) => begin(req, res, await auth.redeemReset(b.token, b.password)));
  route("/password", async (req, res, db, b) => { const x = await signedIn(req, db); await auth.close(readCookie(req)); begin(req, res, await auth.changeOwn(x.email, b.password)); });
  route("/setup", async (req, res, db, b) => begin(req, res, await auth.setup(req.ip, b.code, b.password)));
  /* Team & access: status / create / reset / remove / invite (was the admin-users function). */
  route("/logins", async (req, res, db, b) => res.json(await auth.admin(await signedIn(req, db), b)));

  /* Server actions (was supabase .rpc): POST /api/rpc/<name> with the same named arguments. */
  api.post("/rpc/:name", async (req, res) => {
    try {
      const fn = Object.hasOwn(RPC, req.params.name) ? RPC[req.params.name] : null;
      if (!fn) return res.status(404).json({ data: null, error: { message: `Could not find the function public.${req.params.name}`, code: "PGRST202" } });
      const db = await connect(), x = await makeCtx(db, await who(req, db));
      const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
      res.json({ data: (await fn(x, body)) ?? null, error: null });
    } catch (e) { send(res, e); }
  });

  /* Live updates: a stream of the rows this person may read, as they change (Server-Sent Events). */
  const strip = r => { const o = {}; for (const k in r) if (k !== "_id") o[k] = r[k]; return o; };
  const keys = (t, r) => Object.fromEntries(PK[t].map(k => [k, r[k]]));
  api.get("/live", async (req, res) => {
    let db, x;
    try { db = await connect(); const email = await who(req, db); if (!email) return res.status(401).json({ error: { message: "Sign in first", code: "AUTH" } }); x = await makeCtx(db, email); }
    catch (e) { return send(res, e); }
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no", Connection: "keep-alive" });
    res.flushHeaders?.();
    res.write("retry: 5000\n\n");
    const email = x.email;
    let fresh = Date.now(), queue = Promise.resolve();
    const refresh = async () => { x = await makeCtx(db, email); fresh = Date.now(); if (!x.me) res.end(); };
    const onChange = ev => { queue = queue.then(async () => {
      try {
        /* who-sees-what depends on people, brands, brand teams, the tasks you're on and your chats: re-read them when they change, and every minute */
        if (["people", "clients", "client_team", "tasks", "chat_members"].includes(ev.table) || Date.now() - fresh > 60e3) await refresh();
        const canNew = ev.row && (await allowed(x, ev.table, "read", ev.row)), canOld = ev.old && (await allowed(x, ev.table, "read", ev.old));
        let msg = null;
        if (ev.op === "DELETE") { if (canOld) msg = { eventType: "DELETE", new: {}, old: keys(ev.table, ev.old) }; }
        else if (canNew) msg = { eventType: ev.op, new: strip(ev.row), old: ev.old ? keys(ev.table, ev.old) : {} };
        else if (canOld) msg = { eventType: "DELETE", new: {}, old: keys(ev.table, ev.old) };
        if (msg) res.write(`data: ${JSON.stringify({ table: ev.table, schema: "public", ...msg })}\n\n`);
      } catch (e) { console.error(new Date().toISOString(), "live", e.message); }
    }); };
    bus.on("change", onChange);
    const ping = setInterval(() => res.write(": ping\n\n"), 25000);
    req.on("close", () => { bus.off("change", onChange); clearInterval(ping); });
  });

  /* The old edge functions (calendar import, live-post check, digest and report emails) move over in Phase 4. */
  api.post("/fn/:name", (req, res) => res.status(501).json({ data: null, error: { message: "This feature moves to the new server in the next step. Use the current HQ link for it until then.", code: "501" } }));

  api.get("/health", async (req, res) => {
    try { const db = await connect(); const copy = await db.collection("_meta").findOne({ _id: "copy" }); res.json({ ok: true, copied: copy ? copy.at : null }); }
    catch { res.status(503).json({ ok: false }); }
  });
  /* The data API: one call = one select / insert / update / upsert / delete. */
  api.post("/rest", async (req, res) => {
    try {
      const db = await connect();
      const x = await makeCtx(db, await who(req, db));
      const r = await runQuery(x, req.body || {});
      res.json({ data: r.data, count: r.count, error: null });
    } catch (e) { send(res, e); }
  });
  return app;
}
