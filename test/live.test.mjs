/* Live updates: each browser gets only the rows its person may read. Also the app page and server actions over HTTP. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { MongoClient } from "mongodb";
import { createApp } from "../server/app.js";

const uri = process.env.MONGO_TEST_URI || "mongodb://127.0.0.1:27017";
const CODE = "live-setup-code-1234";
let client, db, srv, base;
const P = (id, name, role, extra = {}) => ({ _id: id, id, name, email: id + "@t.in", role, active: true, office: "Kolkata", email_prefs: {}, daily_log: true, created_at: "2026-12-01T00:00:00.000Z", ...extra });
before(async () => {
  client = new MongoClient(uri); await client.connect(); db = client.db("atbuzz_live_" + process.pid);
  await db.collection("people").insertMany([P("ceo", "CEO", "ceo"), P("des", "Des", "employee", { dept: "Design" }), P("bra", "Brand A", "client", { client: "Alpha" })]);
  await db.collection("clients").insertMany([{ _id: "Alpha", name: "Alpha", portal_on: true, scope: {}, portal_work: true, portal_calendar: true, portal_reports: true, portal_ads: true, portal_bills: false, portal_mou: true, portal_shoots: false, portal_creators: false, cycle_day: 1 }]);
  await db.collection("tasks").insertMany([{ _id: "T1", id: "T1", title: "One", client: "Alpha", owner: "Des", status: "In progress", log: [], helpers: [], client_hidden: false, dept: "Design", created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z" },
    { _id: "T2", id: "T2", title: "Two", client: "Beta", owner: "CEO", status: "In progress", log: [], helpers: [], client_hidden: false, dept: "SEO", created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z" }]);
  srv = createApp({ client, dbName: db.databaseName, setupCode: CODE }).listen(0); base = "http://127.0.0.1:" + srv.address().port;
});
after(async () => { srv.close(); await db.dropDatabase(); await client.close(); });

const post = async (cookie, path, body) => { const r = await fetch(base + "/api" + path, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) }); return { status: r.status, cookie: (r.headers.get("set-cookie") || "").split(";")[0], json: await r.json() }; };
/* Reads a live stream for a while and returns the events. */
async function listen(cookie, ms) {
  const ac = new AbortController(), r = await fetch(base + "/api/live", { headers: { cookie }, signal: ac.signal }), got = [];
  (async () => { const dec = new TextDecoder(); let buf = ""; try { for await (const ch of r.body) { buf += dec.decode(ch); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const m = buf.slice(0, i); buf = buf.slice(i + 2); if (m.startsWith("data: ")) got.push(JSON.parse(m.slice(6))); } } } catch {} })();
  return { got, stop: () => ac.abort(), wait: () => new Promise(res => setTimeout(res, ms)) };
}

test("live stream: only rows you may read, and a lost row becomes a delete", async () => {
  const ceo = (await post("", "/setup", { code: CODE, password: "ceo pass 123" })).cookie;
  await post(ceo, "/logins", { action: "create", email: "des@t.in", password: "des pass 123" });
  const des = (await post("", "/login", { email: "des@t.in", password: "des pass 123" })).cookie;
  assert.equal((await fetch(base + "/api/live")).status, 401, "not signed in, no stream");
  const L = await listen(des, 400); await new Promise(r => setTimeout(r, 150));
  await post(ceo, "/rest", { table: "tasks", op: "update", filters: [["id", "eq", "T1"]], values: { title: "One v2" } });
  await post(ceo, "/rest", { table: "tasks", op: "update", filters: [["id", "eq", "T2"]], values: { title: "Two v2" } });
  await post(ceo, "/rest", { table: "tasks", op: "update", filters: [["id", "eq", "T1"]], values: { owner: "CEO", dept: "SEO" } });
  await L.wait(); L.stop();
  assert.deepEqual(L.got.map(e => [e.table, e.eventType, e.new.title ?? e.old.id]), [["tasks", "UPDATE", "One v2"], ["tasks", "DELETE", "T1"]],
    "Des sees their task change, never the CEO's SEO task, and T1 leaves their screen when it is moved away");
});

test("the server serves the app with the connector in place of the Supabase library", async () => {
  const html = await (await fetch(base + "/")).text();
  assert.match(html, /<script src="vendor\/supabase.js"><\/script>/);
  assert.match(await (await fetch(base + "/vendor/supabase.js")).text(), /At Buzz HQ: the browser side of the new server/);
  assert.match(await (await fetch(base + "/config.js")).text(), /server:true/);
  assert.equal((await fetch(base + "/setup")).status, 200);
});

test("server actions over HTTP: unknown name, errors and results", async () => {
  const des = (await post("", "/login", { email: "des@t.in", password: "des pass 123" })).cookie;
  assert.equal((await post(des, "/rpc/drop_everything", {})).status, 404);
  const bad = await post(des, "/rpc/set_presence", { p_status: "sleeping" });
  assert.equal(bad.status, 400); assert.equal(bad.json.error.message, "Unknown status");
  assert.deepEqual((await post(des, "/rpc/set_presence", { p_status: "away" })).json, { data: true, error: null });
  assert.equal((await post("", "/rpc/set_presence", { p_status: "away" })).json.error.message, "Sign in again");
});
