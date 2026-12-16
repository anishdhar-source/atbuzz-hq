/* Checks the access rules and the query engine on a local MongoDB.
   MONGO_TEST_URI=mongodb://127.0.0.1:27017 npm test */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { MongoClient } from "mongodb";
import { makeCtx } from "../server/ctx.js";
import { runQuery, keyOf } from "../server/rest.js";
import { prepare } from "../server/constraints.js";

const uri = process.env.MONGO_TEST_URI || "mongodb://127.0.0.1:27017";
let client, db;
const P = (id, name, role, extra = {}) => ({ id, name, email: id + "@t.in", role, active: true, office: "Kolkata", dept: null, position: null, reports_to: null, client: null, desk: null, email_prefs: {}, daily_log: true, created_at: "2026-01-01T00:00:00.000Z", ...extra });
const PEOPLE = [
  P("p1", "Anish CEO", "ceo", { dept: "Leadership" }),
  P("p2", "Vineet Kumar", "ops", { dept: "Operations", position: "Operations Manager", reports_to: "Anish CEO" }),
  P("p3", "Priyanka Basu", "ops", { dept: "Operations", position: "Operations Lead", reports_to: "Vineet Kumar" }),
  P("p4", "Rachit Saha", "finance", { dept: "Finance", reports_to: "Anish CEO" }),
  P("p5", "Amit Negi", "manager", { dept: "Account Management", reports_to: "Vineet Kumar", office: "Delhi" }),
  P("p6", "Renu Mawri", "employee", { dept: "Design", reports_to: "Amit Negi", office: "Delhi" }),
  P("p7", "Ravi Shoot", "employee", { dept: "Production", position: "Production Head", reports_to: "Vineet Kumar" }),
  P("p8", "Brand Alpha", "client", { client: "Alpha" }),
  P("p9", "Brand Beta", "client", { client: "Beta" }),
  P("p10", "Deepika Desk", "employee", { dept: "Design", desk: "Design", office: "Kolkata" }),
  P("p11", "Old Person", "employee", { active: false }),
];
const T = (id, extra) => ({ id, title: "Task " + id, status: "In progress", log: [], client_hidden: false, helpers: [], created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z", ...extra });
const SEED = {
  people: PEOPLE,
  clients: [
    { name: "Alpha", am: "Amit Negi", office: "Delhi", status: "Active", designer: "Renu Mawri", scope: {}, portal_on: true },
    { name: "Beta", am: "Priyanka Basu", office: "Kolkata", status: "Active", scope: {}, portal_on: true },
  ],
  client_team: [],
  tasks: [
    T("t1", { client: "Alpha", owner: "Renu Mawri", raised_by: "Amit Negi", dept: "Design", type: "Static" }),
    T("t2", { client: "Beta", owner: "Priyanka Basu", raised_by: "Priyanka Basu", dept: "Content", type: "Copy" }),
    T("t3", { client: "Beta", owner: "Ravi Shoot", raised_by: "Priyanka Basu", dept: "Production", type: "Shoot" }),
    T("t4", { client: "Beta", owner: "Deepika Desk", raised_by: "Priyanka Basu", dept: "Design", type: "Static", due: null }),
  ],
  bills: [{ id: "b1", client: "Alpha", month: "2026-12", status: "Unpaid", amount: 1000, updated_at: "2026-12-01T00:00:00.000Z" }],
  shoot_costs: [{ task_id: "t3", models: 5000, location: 0, props: 0, travel: 0, other: 0, updated_at: "2026-12-01T00:00:00.000Z" }],
  task_history: [
    { id: 1, task_id: "t2", actor: "Priyanka Basu", action: "reassign", old_value: "Renu Mawri", new_value: "Priyanka Basu", at: "2026-12-01T00:00:00.000Z" },
    { id: 2, task_id: "t2", actor: "Priyanka Basu", action: "status", at: "2026-12-01T00:00:00.000Z" },
  ],
  client_links: [{ id: "l1", client: "Alpha", kind: "drive", url: "https://x", shared_drive: true, updated_at: "2026-12-01T00:00:00.000Z" }, { id: "l2", client: "Beta", kind: "drive", url: "https://y", shared_drive: true, updated_at: "2026-12-01T00:00:00.000Z" }],
  sops: [{ id: "s1", title: "A", status: "Approved", version: 2, kind: "sop", audience: "Everyone", body: "", sort: 1, updated_at: "2026-12-01T00:00:00.000Z" }, { id: "s2", title: "B", status: "Draft", version: 1, kind: "sop", audience: "Everyone", body: "", sort: 2, updated_at: "2026-12-01T00:00:00.000Z" }],
};
const as = name => makeCtx(db, name ? PEOPLE.find(p => p.name === name).email : null);
const q = async (name, query) => runQuery(await as(name), { returning: true, ...query });
const ids = r => r.data.map(x => x.id ?? x.task_id ?? x.name).sort();

before(async () => {
  client = new MongoClient(uri); await client.connect();
  db = client.db("atbuzz_test_" + process.pid);
  await prepare(db);
  for (const [t, rows] of Object.entries(SEED)) if (rows.length) await db.collection(t).insertMany(rows.map(r => ({ ...r, _id: keyOf(t, r) })));
});
after(async () => { await db.dropDatabase(); await client.close(); });

test("nobody signed in sees nothing", async () => {
  for (const t of ["people", "clients", "tasks", "bills", "client_links", "sops"]) assert.equal((await q(null, { table: t, op: "select" })).data.length, 0, t);
});
test("a brand login sees only its own person row, and no staff data", async () => {
  assert.deepEqual((await q("Brand Alpha", { table: "people", op: "select" })).data.map(p => p.name), ["Brand Alpha"]);
  for (const t of ["clients", "tasks", "bills", "client_links", "task_history"]) assert.equal((await q("Brand Alpha", { table: t, op: "select" })).data.length, 0, t);
});
test("bills: CEO, Finance and the Operations Manager only; only the CEO edits", async () => {
  for (const n of ["Anish CEO", "Rachit Saha", "Vineet Kumar"]) assert.equal((await q(n, { table: "bills", op: "select" })).data.length, 1, n);
  for (const n of ["Priyanka Basu", "Amit Negi", "Renu Mawri"]) assert.equal((await q(n, { table: "bills", op: "select" })).data.length, 0, n);
  await assert.rejects(q("Rachit Saha", { table: "bills", op: "insert", values: { client: "Beta", month: "2026-12" } }), /row-level security/);
  assert.equal((await q("Rachit Saha", { table: "bills", op: "update", values: { amount: 1 }, filters: [["id", "eq", "b1"]] })).count, 0);
  const r = await q("Anish CEO", { table: "bills", op: "update", values: { status: "Paid" }, filters: [["id", "eq", "b1"]] });
  assert.equal(r.data[0].status, "Paid"); assert.match(r.data[0].paid_on, /^\d{4}-\d\d-\d\d$/); assert.equal(r.data[0].updated_by, "Anish CEO");
});
test("shoot spend: Vineet and the CEO enter it, Rachit only reads, others see nothing", async () => {
  const r = await q("Vineet Kumar", { table: "shoot_costs", op: "upsert", values: { task_id: "t3", models: 8000 }, onConflict: "task_id" });
  assert.equal(r.data[0].models, 8000); assert.equal(r.data[0].updated_by, "Vineet Kumar");
  assert.equal((await q("Rachit Saha", { table: "shoot_costs", op: "select" })).data.length, 1);
  await assert.rejects(q("Rachit Saha", { table: "shoot_costs", op: "upsert", values: { task_id: "t3", models: 1 } }), /row-level security/);
  for (const n of ["Ravi Shoot", "Priyanka Basu", "Amit Negi", "Brand Beta"]) assert.equal((await q(n, { table: "shoot_costs", op: "select" })).data.length, 0, n);
  await assert.rejects(q("Vineet Kumar", { table: "shoot_costs", op: "insert", values: { task_id: "t1" } }), /row-level security/); // not a shoot
});
test("tasks: who sees which", async () => {
  assert.deepEqual(ids(await q("Amit Negi", { table: "tasks", op: "select" })), ["t1", "t2", "t3", "t4"]); // managers see all
  assert.deepEqual(ids(await q("Renu Mawri", { table: "tasks", op: "select" })), ["t1", "t3"]); // own + shoots
  assert.deepEqual(ids(await q("Ravi Shoot", { table: "tasks", op: "select" })), ["t3"]);
  assert.deepEqual(ids(await q("Deepika Desk", { table: "tasks", op: "select" })), ["t2", "t3", "t4"]); // owns a Beta task, so sees Beta's work, as today
});
test("tasks: changes are limited, and refused rows are skipped silently", async () => {
  assert.equal((await q("Renu Mawri", { table: "tasks", op: "update", values: { status: "Done" }, filters: [["id", "eq", "t2"]] })).count, 0);
  assert.equal((await q("Renu Mawri", { table: "tasks", op: "update", values: { remarks: "ok" }, filters: [["id", "eq", "t1"]] })).count, 1);
  assert.equal((await q("Ravi Shoot", { table: "tasks", op: "update", values: { remarks: "shot" }, filters: [["id", "eq", "t3"]] })).count, 1);
  await assert.rejects(q("Renu Mawri", { table: "tasks", op: "insert", values: { id: "t9", title: "x", raised_by: "Amit Negi" } }), /row-level security/);
  const ok = await q("Renu Mawri", { table: "tasks", op: "insert", values: { id: "t9", title: "x", raised_by: "Renu Mawri", owner: "Renu Mawri" } });
  assert.equal(ok.data[0].status, "Requested"); assert.deepEqual(ok.data[0].helpers, []); assert.match(ok.data[0].raised, /^\d{4}-\d\d-\d\d$/);
  assert.equal((await q("Renu Mawri", { table: "tasks", op: "delete", filters: [["id", "eq", "t1"]] })).count, 0);
});
test("task history follows the task, plus your own reassignments", async () => {
  assert.deepEqual((await q("Renu Mawri", { table: "task_history", op: "select", filters: [["task_id", "eq", "t2"]] })).data.map(h => h.id), [1]);
  assert.equal((await q("Amit Negi", { table: "task_history", op: "select", filters: [["task_id", "eq", "t2"]] })).data.length, 2);
  assert.equal((await q("Ravi Shoot", { table: "task_history", op: "select", filters: [["task_id", "eq", "t1"]] })).data.length, 0);
});
test("brand links: AM of the brand and anyone mapped to it", async () => {
  assert.deepEqual(ids(await q("Amit Negi", { table: "client_links", op: "select" })).length, 1);
  assert.deepEqual((await q("Renu Mawri", { table: "client_links", op: "select" })).data.map(l => l.client), ["Alpha"]);
  assert.equal((await q("Ravi Shoot", { table: "client_links", op: "select" })).data.length, 0);
  assert.equal((await q("Priyanka Basu", { table: "client_links", op: "select" })).data.length, 2); // ops = admin
});
test("SOPs: staff see approved; CEO/HR see drafts; acks only for the current approved version", async () => {
  assert.deepEqual(ids(await q("Renu Mawri", { table: "sops", op: "select" })), ["s1"]);
  assert.deepEqual(ids(await q("Anish CEO", { table: "sops", op: "select" })), ["s1", "s2"]);
  await assert.rejects(q("Renu Mawri", { table: "sop_acks", op: "insert", values: { sop_id: "s1", person: "Renu Mawri", version: 1 } }), /row-level security/);
  assert.equal((await q("Renu Mawri", { table: "sop_acks", op: "insert", values: { sop_id: "s1", person: "Renu Mawri", version: 2 } })).data.length, 1);
});
test("filters keep Postgres meaning (nulls, or, in, order, limit)", async () => {
  const ceo = "Anish CEO";
  assert.deepEqual(ids(await q(ceo, { table: "tasks", op: "select", filters: [["dept", "neq", "Design"]] })), ["t2", "t3"]);
  assert.deepEqual(ids(await q(ceo, { table: "tasks", op: "select", or: ["due.is.null,status.eq.Done"] })).includes("t4"), true);
  assert.deepEqual(ids(await q(ceo, { table: "tasks", op: "select", filters: [["id", "in", ["t1", "t3"]]] })), ["t1", "t3"]);
  const o = await q(ceo, { table: "tasks", op: "select", order: [["id", false]], limit: 2 });
  assert.deepEqual(o.data.map(t => t.id), ["t9", "t4"]);
  const s = await q(ceo, { table: "tasks", op: "select", select: "id,title", filters: [["id", "eq", "t1"]] });
  assert.deepEqual(Object.keys(s.data[0]), ["id", "title"]);
  await assert.rejects(q(ceo, { table: "tasks", op: "select", select: "nope" }), /does not exist/);
  await assert.rejects(q(ceo, { table: "tasks", op: "update", values: { status: "Done" } }), /WHERE/);
});
test("defaults and time stamps on insert", async () => {
  const r = await q("Renu Mawri", { table: "todos", op: "insert", values: { person: "Renu Mawri", text: "call", done: true } });
  const t = r.data[0];
  assert.match(t.id, /^[0-9a-f-]{36}$/); assert.match(t.day, /^\d{4}-\d\d-\d\d$/); assert.ok(t.done_at); assert.equal(t.sort, 0);
  await assert.rejects(q("Renu Mawri", { table: "todos", op: "insert", values: { person: "Amit Negi", text: "x" } }), /row-level security/);
});
