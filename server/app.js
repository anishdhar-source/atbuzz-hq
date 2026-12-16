/* At Buzz HQ web server: the data API (and, from Phase 3, the app itself).
   Phase 1: sign-in is not built yet, so every request counts as "nobody" and the rules give nobody any data. */
import express from "express";
import { MongoClient } from "mongodb";
import { makeCtx } from "./ctx.js";
import { runQuery, DbError } from "./rest.js";
import { copyFromSupabase } from "./migrate.js";
import { prepare } from "./constraints.js";

export function createApp({ uri, dbName = "atbuzz_hq", client = null, identify = async () => null, supabase = {} } = {}) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use((req, res, next) => { res.set({ "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY", "X-Robots-Tag": "noindex, nofollow" }); next(); });

  let ready = null;
  const connect = () => ready ??= (async () => {
    if (!client && !uri) throw new Error("MONGODB_URI is not set");
    const c = client || new MongoClient(uri, { serverSelectionTimeoutMS: 8000, maxPoolSize: 10 });
    if (!client) await c.connect();
    const db = c.db(dbName);
    await prepare(db);
    /* First start with the Supabase key present: copy the data once. */
    if (supabase.url && supabase.key && !(await db.collection("_meta").findOne({ _id: "copy" })))
      copyFromSupabase(db, { url: supabase.url, key: supabase.key }).catch(e => console.error(new Date().toISOString(), "copy failed:", e.message));
    return db;
  })().catch(e => { ready = null; throw e; });

  app.get("/", (req, res) => res.type("text").send("At Buzz HQ: new server, being set up."));
  const api = express.Router();
  app.use("/api", api);
  api.use((req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); });
  api.use(express.json({ limit: "1mb" }));
  api.get("/health", async (req, res) => {
    try { const db = await connect(); const copy = await db.collection("_meta").findOne({ _id: "copy" }); res.json({ ok: true, copied: copy ? copy.at : null }); }
    catch { res.status(503).json({ ok: false }); }
  });
  /* The data API: one call = one select / insert / update / upsert / delete. */
  api.post("/rest", async (req, res) => {
    try {
      const db = await connect();
      const x = await makeCtx(db, await identify(req, db));
      const r = await runQuery(x, req.body || {});
      res.json({ data: r.data, count: r.count, error: null });
    } catch (e) {
      if (e instanceof DbError) return res.status(e.status).json({ data: null, error: { message: e.message, code: e.code } });
      console.error(new Date().toISOString(), "rest", e.message.replace(/mongodb(\+srv)?:\/\/\S+/g, "[address hidden]"));
      res.status(503).json({ data: null, error: { message: "The database is not reachable right now. Try again in a minute.", code: "503" } });
    }
  });
  return app;
}
