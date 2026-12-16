/* The Supabase -> MongoDB copy, against a stand-in for Supabase's REST API. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { MongoClient } from "mongodb";
import { copyFromSupabase } from "../server/migrate.js";
import { TABLES } from "../server/rest.js";
import { createApp } from "../server/app.js";

const uri = process.env.MONGO_TEST_URI || "mongodb://127.0.0.1:27017";
let client, db, srv, url, extraColumn = false;
const DATA = {
  tasks: Array.from({ length: 2500 }, (_, i) => ({ id: "AB-" + i, title: "T" + i, status: "Done", log: [], helpers: [], client_hidden: false, created_at: "2026-12-01T10:00:00.123456+00:00", updated_at: "2026-12-01T10:00:00+00:00", raised: "2026-12-01" })),
  task_history: [{ id: 41, task_id: "AB-1", actor: "A", action: "status", at: "2026-12-01T10:00:00+00:00" }],
  bills: [{ id: "b1", client: "Alpha", month: "2026-12", status: "Paid", amount: "1500.50", updated_at: "2026-12-01T10:00:00+00:00" }],
};
before(async () => {
  client = new MongoClient(uri); await client.connect(); db = client.db("atbuzz_copy_" + process.pid);
  srv = http.createServer((req, res) => {
    if (req.headers.apikey !== "k" || req.headers.authorization !== "Bearer k") { res.writeHead(401); return res.end("{}"); }
    const t = new URL(req.url, "http://x").pathname.split("/").pop(), all = (DATA[t] || []).map(r => extraColumn && t === "bills" ? { ...r, surprise: 1 } : r);
    const [a, b] = req.headers.range.split("-").map(Number), page = all.slice(a, b + 1);
    res.writeHead(200, { "content-type": "application/json", "content-range": `${a}-${a + page.length - 1}/${all.length}` }); res.end(JSON.stringify(page));
  }).listen(0); url = "http://127.0.0.1:" + srv.address().port;
});
after(async () => { srv.close(); await db.dropDatabase(); await client.close(); });

test("copies every table, in pages, with types and ids kept", async () => {
  const rep = await copyFromSupabase(db, { url, key: "k", log: () => {} });
  assert.equal(rep.tasks, 2500); assert.equal(rep.bills, 1); assert.equal(Object.keys(rep).length, TABLES.length);
  const b = await db.collection("bills").findOne({ _id: "b1" });
  assert.equal(b.amount, 1500.5); assert.equal(b.updated_at, "2026-12-01T10:00:00.000Z");
  assert.equal((await db.collection("tasks").findOne({ _id: "AB-7" })).created_at, "2026-12-01T10:00:00.123Z");
  assert.equal((await db.collection("_counters").findOne({ _id: "task_history" })).n, 41);
  assert.ok((await db.collection("_meta").findOne({ _id: "copy" })).at);
});
test("running it again replaces the copy instead of doubling it", async () => {
  DATA.tasks = DATA.tasks.slice(0, 10);
  await copyFromSupabase(db, { url, key: "k", log: () => {} });
  assert.equal(await db.collection("tasks").countDocuments(), 10);
});
test("a column the server doesn't know stops the copy, and keeps the last good copy", async () => {
  extraColumn = true;
  await assert.rejects(copyFromSupabase(db, { url, key: "k", log: () => {} }), /does not exist/);
  assert.equal(await db.collection("bills").countDocuments(), 1); extraColumn = false;
});
test("the server answers health, and gives no data to anyone not signed in", async () => {
  const app = createApp({ client, dbName: db.databaseName }), s = app.listen(0), base = "http://127.0.0.1:" + s.address().port;
  try {
    assert.equal((await (await fetch(base + "/api/health")).json()).ok, true);
    const r = await (await fetch(base + "/api/rest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ table: "tasks", op: "select" }) })).json();
    assert.deepEqual(r.data, []);
    const w = await fetch(base + "/api/rest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ table: "bills", op: "insert", values: { client: "x", month: "2026-12" }, returning: true }) });
    assert.equal(w.status, 403);
  } finally { s.close(); }
});
