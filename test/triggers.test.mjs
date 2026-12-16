/* The old database triggers and value rules, ported in Phase 1b. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { MongoClient } from "mongodb";
import { makeCtx } from "../server/ctx.js";
import { runQuery, keyOf } from "../server/rest.js";
import { prepare } from "../server/constraints.js";

const uri = process.env.MONGO_TEST_URI || "mongodb://127.0.0.1:27017";
let client, db;
const P = (id, name, role, extra = {}) => ({ id, name, email: id + "@t.in", role, active: true, office: "Kolkata", email_prefs: {}, daily_log: true, created_at: "2026-01-01T00:00:00.000Z", ...extra });
const PEOPLE = [
  P("p1", "Anish CEO", "ceo"),
  P("p2", "Vineet Kumar", "ops", { dept: "Operations", position: "Operations Manager" }),
  P("p3", "Priyanka Basu", "ops", { dept: "Operations" }),
  P("p4", "Hema HR", "hr", { dept: "HR" }),
  P("p5", "Amit Negi", "manager", { dept: "Account Management" }),
  P("p6", "Renu Mawri", "employee", { dept: "Design" }),
  P("p7", "Ravi Shoot", "employee", { dept: "Production" }),
  P("p8", "Kiran Creative", "employee", { dept: "Creative", capacity: 25 }),
  P("p9", "Sonu Creative", "employee", { dept: "Creative", capacity: 25, office: "Delhi" }),
  P("p10", "Brand Alpha", "client", { client: "Alpha" }),
];
const T = (id, extra) => ({ id, title: "Task " + id, status: "In progress", log: [], client_hidden: false, helpers: [], created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z", ...extra });
const SEED = {
  people: PEOPLE,
  clients: [{ name: "Alpha", am: "Amit Negi", office: "Kolkata", status: "Active", designer: "Kiran Creative", scope: {}, portal_on: true, portal_work: true, portal_mou: true, portal_calendar: true, portal_reports: true, portal_ads: true, portal_bills: false, portal_shoots: false, portal_creators: false, cycle_day: 1 }],
  tasks: [
    T("AB-001", { client: "Alpha", owner: "Renu Mawri", raised_by: "Amit Negi", dept: "Design", type: "Static" }),
    T("AB-002", { client: "Alpha", owner: "Renu Mawri", raised_by: "Amit Negi", dept: "Production", type: "Shoot", due: "2026-12-20" }),
  ],
  shoot_costs: [{ task_id: "AB-002", models: 100, location: 0, props: 0, travel: 0, other: 0, updated_at: "2026-12-01T00:00:00.000Z" }],
  shoot_comments: [{ id: "c1", task_id: "AB-002", by_name: "Ravi Shoot", body: "ok", at: "2026-12-01T00:00:00.000Z" }],
  sops: [{ id: "s1", title: "Shoots", body: "v1", status: "Approved", version: 1, kind: "sop", audience: "Everyone", sort: 1, updated_at: "2026-12-01T00:00:00.000Z" }],
};
const as = name => makeCtx(db, name ? PEOPLE.find(p => p.name === name).email : null);
const q = async (name, query) => runQuery(await as(name), { returning: true, ...query });
const outbox = () => db.collection("email_outbox").find({}).sort({ id: 1 }).toArray();

before(async () => {
  client = new MongoClient(uri); await client.connect(); db = client.db("atbuzz_trig_" + process.pid);
  await prepare(db);
  for (const [t, rows] of Object.entries(SEED)) await db.collection(t).insertMany(rows.map(r => ({ ...r, _id: keyOf(t, r) })));
});
after(async () => { await db.dropDatabase(); await client.close(); });

test("a designer may only move status, output and remarks on a task given to them", async () => {
  assert.equal((await q("Renu Mawri", { table: "tasks", op: "update", values: { status: "Internal review", output: "https://drive.google.com/x" }, filters: [["id", "eq", "AB-001"]] })).count, 1);
  await assert.rejects(q("Renu Mawri", { table: "tasks", op: "update", values: { title: "renamed" }, filters: [["id", "eq", "AB-001"]] }), /only update status, output link and remarks/);
  await assert.rejects(q("Renu Mawri", { table: "tasks", op: "update", values: { status: "Client approval" }, filters: [["id", "eq", "AB-001"]] }), /Account Manager sends work to the client/);
});
test("shoot lock: someone outside Production can only add a remark to a shoot", async () => {
  await assert.rejects(q("Renu Mawri", { table: "tasks", op: "update", values: { status: "Done" }, filters: [["id", "eq", "AB-002"]] }), /Add a remark instead/);
  assert.equal((await q("Renu Mawri", { table: "tasks", op: "update", values: { remarks: "on my way" }, filters: [["id", "eq", "AB-002"]] })).count, 1);
  assert.equal((await q("Ravi Shoot", { table: "tasks", op: "update", values: { status: "Done", raw: "https://drive.google.com/raw" }, filters: [["id", "eq", "AB-002"]] })).count, 1);
});
test("every task change is written to the history, with who and what", async () => {
  const h = (await db.collection("task_history").find({ task_id: "AB-002" }).toArray());
  const status = h.find(r => r.action === "status" && r.new_value === "Done");
  assert.equal(status.actor, "Ravi Shoot"); assert.equal(status.old_value, "In progress");
  assert.ok(h.some(r => r.action === "edit" && r.field === "raw" && r.new_value === "https://drive.google.com/raw"));
  assert.ok(h.some(r => r.action === "edit" && r.field === "remarks" && r.actor === "Renu Mawri"));
});
test("task numbers: a taken id gets the next free number", async () => {
  const r = await q("Amit Negi", { table: "tasks", op: "insert", values: { id: "AB-001", title: "Copy", raised_by: "Amit Negi", owner: "Amit Negi", client: "Alpha", dept: "Content" } });
  assert.equal(r.data[0].id, "AB-003");
  const add = await db.collection("task_history").findOne({ task_id: "AB-003", action: "add" });
  assert.equal(add.actor, "Amit Negi");
});
test("design tasks without an owner go to the brand's designer, with a due date and a log line", async () => {
  const r = await q("Amit Negi", { table: "tasks", op: "insert", values: { id: "AB", title: "Diwali post", raised_by: "Amit Negi", client: "Alpha", dept: "Design", type: "Static", count: "2" } });
  const t = r.data[0];
  assert.equal(t.owner, "Kiran Creative"); assert.match(t.due, /^\d{4}-\d\d-\d\d$/);
  assert.match(t.log.at(-1).text, /due date set automatically to .*; auto-assigned to Kiran Creative \(primary designer\)/);
  await db.collection("people").updateOne({ name: "Kiran Creative" }, { $set: { capacity: 1 } });
  await db.collection("people").updateOne({ name: "Sonu Creative" }, { $set: { office: "Kolkata" } }); // same office first, then most room, as in the old rule
  const r2 = await q("Amit Negi", { table: "tasks", op: "insert", values: { id: "AB", title: "Carousel", raised_by: "Amit Negi", client: "Alpha", dept: "Design", type: "Carousel", due: t.due } });
  assert.equal(r2.data[0].owner, "Sonu Creative"); assert.match(r2.data[0].log.at(-1).text, /most room that week/);
});
test("emails: the new owner is told; you are never emailed about your own action; the Ops Manager hears about new shoots", async () => {
  await db.collection("email_outbox").deleteMany({});
  await q("Amit Negi", { table: "tasks", op: "insert", values: { id: "AB", title: "Studio shoot", raised_by: "Amit Negi", owner: "Ravi Shoot", client: "Alpha", dept: "Production", type: "Shoot", due: "2026-12-24", helpers: ["Renu Mawri"] } });
  const m = await outbox();
  assert.deepEqual(m.map(e => [e.to_name, e.kind]).sort(), [["Ravi Shoot", "task_assigned"], ["Renu Mawri", "shoot_added"], ["Vineet Kumar", "task_assigned"]]);
  assert.match(m.find(e => e.to_name === "Vineet Kumar").subject, /^Shoot raised: Alpha · 24 Dec$/);
  await db.collection("email_outbox").deleteMany({});
  await q("Amit Negi", { table: "tasks", op: "insert", values: { id: "AB", title: "Self", raised_by: "Amit Negi", owner: "Amit Negi", client: "Alpha", dept: "Content" } });
  assert.equal((await outbox()).length, 0);
});
test("portal switches are CEO-only; an AM may change only the portal message and scope", async () => {
  await assert.rejects(q("Amit Negi", { table: "clients", op: "update", values: { portal_bills: true }, filters: [["name", "eq", "Alpha"]] }), /Only the CEO decides/);
  await assert.rejects(q("Priyanka Basu", { table: "clients", op: "update", values: { portal_shoots: true }, filters: [["name", "eq", "Alpha"]] }), /Only the CEO decides/);
  assert.equal((await q("Amit Negi", { table: "clients", op: "update", values: { portal_note: "Hello" }, filters: [["name", "eq", "Alpha"]] })).count, 1);
  await assert.rejects(q("Amit Negi", { table: "clients", op: "update", values: { designer: "Sonu Creative" }, filters: [["name", "eq", "Alpha"]] }), /Account Managers can only change/);
  assert.equal((await q("Anish CEO", { table: "clients", op: "update", values: { portal_shoots: true }, filters: [["name", "eq", "Alpha"]] })).data[0].portal_shoots, true);
});
test("SOPs: editing the text makes a new version; only the CEO can approve", async () => {
  const hr = await q("Hema HR", { table: "sops", op: "update", values: { body: "v2" }, filters: [["id", "eq", "s1"]] });
  assert.equal(hr.data[0].version, 2); assert.equal(hr.data[0].status, "Draft"); assert.equal(hr.data[0].approved_by, null);
  const ceo = await q("Anish CEO", { table: "sops", op: "update", values: { status: "Approved" }, filters: [["id", "eq", "s1"]] });
  assert.equal(ceo.data[0].approved_by, "Anish CEO"); assert.equal(ceo.data[0].version, 2);
});
test("value rules: links, times and allowed values are checked", async () => {
  await assert.rejects(q("Amit Negi", { table: "client_links", op: "insert", values: { client: "Alpha", kind: "drive", url: "drive.google.com/x" } }), /check constraint/);
  await assert.rejects(q("Amit Negi", { table: "posting_slots", op: "insert", values: { client: "Alpha", platform: "Instagram", times: ["7pm"] } }), /Use times like 19:30/);
  const s = await q("Amit Negi", { table: "posting_slots", op: "insert", values: { client: "Alpha", platform: "Instagram", times: ["19:30", "09:00", "19:30"], days: [5, 1, 9] } });
  assert.deepEqual(s.data[0].times, ["09:00", "19:30"]); assert.deepEqual(s.data[0].days, [1, 5]);
  await assert.rejects(q("Amit Negi", { table: "tasks", op: "update", values: { status: "Finished" }, filters: [["id", "eq", "AB-003"]] }), /check constraint/);
  await assert.rejects(q("Anish CEO", { table: "tasks", op: "insert", values: { id: "DUMMY-9", title: "x", raised_by: "Anish CEO" } }), /reserved for the learning example/);
});
test("unique keys hold", async () => {
  await q("Anish CEO", { table: "reports", op: "insert", values: { id: "r1", month: "2026-12", client: "Alpha" } });
  await assert.rejects(q("Anish CEO", { table: "reports", op: "insert", values: { id: "r2", month: "2026-12", client: "Alpha" } }), /duplicate key/);
});
test("deleting a shoot also deletes its spend and comments", async () => {
  assert.equal((await q("Vineet Kumar", { table: "tasks", op: "delete", filters: [["id", "eq", "AB-002"]] })).count, 1);
  assert.equal(await db.collection("shoot_costs").countDocuments({ task_id: "AB-002" }), 0);
  assert.equal(await db.collection("shoot_comments").countDocuments({ task_id: "AB-002" }), 0);
  assert.ok(await db.collection("task_history").findOne({ task_id: "AB-002", action: "delete", actor: "Vineet Kumar" }));
});
