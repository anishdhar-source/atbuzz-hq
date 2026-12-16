/* The 32 server actions (old supabase .rpc), ported in Phase 3. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { MongoClient } from "mongodb";
import { makeCtx } from "../server/ctx.js";
import { keyOf } from "../server/rest.js";
import { prepare } from "../server/constraints.js";
import { RPC, dayIn } from "../server/rpc.js";

const uri = process.env.MONGO_TEST_URI || "mongodb://127.0.0.1:27017";
let client, db;
const P = (id, name, role, extra = {}) => ({ id, name, email: id + "@t.in", role, active: true, office: "Kolkata", email_prefs: {}, daily_log: true, created_at: "2026-01-01T00:00:00.000Z", ...extra });
const PEOPLE = [
  P("p1", "Anish CEO", "ceo"),
  P("p2", "Vineet Kumar", "ops", { dept: "Operations", position: "Operations Manager" }),
  P("p4", "Hema HR", "hr", { dept: "HR" }),
  P("p5", "Amit Negi", "manager", { dept: "Account Management" }),
  P("p11", "Khushi AM", "manager", { dept: "Account Management" }),
  P("p6", "Renu Mawri", "employee", { dept: "Design", reports_to: "Amit Negi" }),
  P("p7", "Ravi Shoot", "employee", { dept: "Production" }),
  P("p8", "Rachit Fin", "finance", { dept: "Finance" }),
  P("p10", "Brand Alpha", "client", { client: "Alpha" }),
  P("p12", "Brand Beta", "client", { client: "Beta" }),
];
const T = (id, extra) => ({ id, title: "Task " + id, status: "In progress", log: [], client_hidden: false, helpers: [], created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z", ...extra });
const C = (name, extra) => ({ name, office: "Kolkata", status: "Active", scope: {}, portal_on: true, portal_work: true, portal_mou: true, portal_calendar: true, portal_reports: true, portal_ads: false, portal_bills: false, portal_shoots: true, portal_creators: false, cycle_day: 1, ...extra });
const today = dayIn("UTC");
const SEED = {
  people: PEOPLE,
  clients: [C("Alpha", { am: "Amit Negi" }), C("Beta", { am: "Khushi AM", portal_on: false })],
  tasks: [
    T("AB-001", { client: "Alpha", owner: "Renu Mawri", raised_by: "Amit Negi", am: "Amit Negi", dept: "Design", type: "Static", output: "https://drive.google.com/x", remarks: "internal note" }),
    T("AB-002", { client: "Alpha", owner: "Ravi Shoot", raised_by: "Amit Negi", am: "Amit Negi", dept: "Production", type: "Shoot", due: "2026-12-20", shoot: { location: "Studio", ackBy: "Ravi Shoot", budget: 5000 } }),
    T("AB-003", { client: "Alpha", owner: "Renu Mawri", dept: "Design", type: "Static", client_hidden: true }),
    T("BE-001", { client: "Beta", owner: "Renu Mawri", am: "Khushi AM", dept: "Design", type: "Static" }),
  ],
  posts: [{ id: "P-1", client: "Alpha", date: today, status: "Planned", media: "https://canva.com/a", url: "https://ig/x", updated_at: "2026-12-01T00:00:00.000Z" }],
  sops: [{ id: "s1", title: "Shoots", body: "v1", status: "Approved", version: 2, kind: "sop", audience: "Everyone", sort: 1, updated_at: "2026-12-01T00:00:00.000Z" }],
  calendar_blocks: [
    { id: "b1", owner: "Amit Negi", title: "Salary talk", kind: "meeting", starts_at: today + "T05:00:00.000Z", ends_at: today + "T06:00:00.000Z", attendees: ["Renu Mawri"], declined: [], private: true, created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z" },
  ],
  leads: [{ id: "L1", company: "Gamma Foods", stage: "Negotiation", value: 40000, payment_terms: "Advance", doc_link: "https://drive.google.com/mou", log: [], created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z" }],
};
const as = async name => makeCtx(db, name ? PEOPLE.find(p => p.name === name).email : null);
const call = async (name, fn, args = {}) => RPC[fn](await as(name), args);
const outbox = () => db.collection("email_outbox").find({}).sort({ id: 1 }).toArray();

before(async () => {
  client = new MongoClient(uri); await client.connect(); db = client.db("atbuzz_rpc_" + process.pid);
  await prepare(db);
  for (const [t, rows] of Object.entries(SEED)) await db.collection(t).insertMany(rows.map(r => ({ ...r, _id: keyOf(t, r) })));
});
after(async () => { await db.dropDatabase(); await client.close(); });

test("start day, heartbeat, end day", async () => {
  await assert.rejects(call("Renu Mawri", "end_day", { p_summary: "did things" }), /Start your day first/);
  await assert.rejects(call("Renu Mawri", "start_day", { p_plan: "hi" }), /Write what you plan/);
  const w = await call("Renu Mawri", "start_day", { p_plan: "Diwali statics" });
  assert.equal(w.plan, "Diwali statics"); assert.equal(w.id, "Renu Mawri|" + dayIn("Asia/Kolkata"));
  assert.ok(await call("Renu Mawri", "heartbeat"));
  assert.equal((await db.collection("workdays").countDocuments({ person: "Renu Mawri" })), 1);
  const e = await call("Renu Mawri", "end_day", { p_summary: "3 statics out" });
  assert.ok(e.end_at); assert.equal(e.summary, "3 statics out");
  assert.equal((await db.collection("people").findOne({ name: "Renu Mawri" })).presence, "offline");
  await call("Rachit Fin", "heartbeat");
  assert.equal(await db.collection("workdays").countDocuments({ person: "Rachit Fin" }), 0, "Finance doesn't punch in here");
  assert.equal(await call(null, "heartbeat"), null);
});

test("reassign a task: who may, history, email", async () => {
  await assert.rejects(call("Ravi Shoot", "reassign_task", { p_id: "AB-001", p_to: "Ravi Shoot" }), /Only the person who gave this task/);
  await assert.rejects(call("Amit Negi", "reassign_task", { p_id: "AB-001", p_to: "Brand Alpha" }), /Pick an active team member/);
  const t = await call("Amit Negi", "reassign_task", { p_id: "AB-001", p_to: "Ravi Shoot", p_note: "Renu is on leave" });
  assert.equal(t.owner, "Ravi Shoot");
  assert.match(t.log.at(-1).text, /from Renu Mawri to Ravi Shoot · Renu is on leave/);
  assert.ok((await outbox()).some(m => m.to_name === "Renu Mawri" && m.kind === "task_reassigned"));
  const h = await db.collection("task_history").find({ task_id: "AB-001", field: "owner" }).toArray();
  assert.equal(h.at(-1).note, "Renu is on leave");
  await call("Amit Negi", "reassign_task", { p_id: "AB-001", p_to: "Renu Mawri" });
});

test("shoot team: replace and add, up to 5", async () => {
  await assert.rejects(call("Renu Mawri", "assign_shoot_team", { p_id: "AB-002", p_people: ["Renu Mawri"], p_mode: "add" }), /Only Production/);
  await assert.rejects(call("Amit Negi", "assign_shoot_team", { p_id: "AB-001", p_people: ["Ravi Shoot"], p_mode: "add" }), /only for shoots/);
  const t = await call("Amit Negi", "assign_shoot_team", { p_id: "AB-002", p_people: ["Renu Mawri", "Hema HR"], p_mode: "add" });
  assert.equal(t.owner, "Ravi Shoot"); assert.deepEqual(t.helpers, ["Hema HR", "Renu Mawri"]);
  const r = await call("Vineet Kumar", "assign_shoot_team", { p_id: "AB-002", p_people: ["Renu Mawri", "Ravi Shoot"], p_mode: "replace" });
  assert.equal(r.owner, "Renu Mawri"); assert.deepEqual(r.helpers, ["Ravi Shoot"]);
});

test("chat: DM once, groups, overview with unread", async () => {
  const a = await call("Amit Negi", "open_dm", { p_person: "Renu Mawri" });
  assert.equal(await call("Renu Mawri", "open_dm", { p_person: "Amit Negi" }), a, "same room both ways");
  await assert.rejects(call("Amit Negi", "open_dm", { p_person: "Brand Alpha" }), /Person not found/);
  const g = await call("Amit Negi", "create_group", { p_name: "Alpha team", p_members: ["Renu Mawri", "Brand Alpha"] });
  assert.deepEqual((await db.collection("chat_members").find({ room_id: g }).toArray()).map(m => m.person).sort(), ["Amit Negi", "Renu Mawri"], "brand logins are never added");
  await db.collection("chat_messages").insertOne({ _id: "9", id: 9, room_id: g, sender: "Amit Negi", body: "hello", created_at: new Date(Date.now() + 1000).toISOString() });
  const ov = await call("Renu Mawri", "chat_overview");
  assert.equal(ov.find(r => r.id === g).unread, 1);
  await assert.rejects(call("Renu Mawri", "manage_group", { p_room: g, p_add: ["Ravi Shoot"] }), /Only the group creator/);
  assert.equal(await call("Renu Mawri", "manage_group", { p_room: g, p_remove: ["Renu Mawri"] }), true, "anyone may leave");
});

test("client portal: own brand only, nothing internal", async () => {
  const p = await call("Brand Alpha", "client_portal", { p_client: "Beta" });
  assert.equal(p.client, "Alpha", "a brand login always gets its own brand");
  assert.deepEqual(p.tasks.map(t => t.id).sort(), ["AB-001", "AB-002"], "hidden tasks stay hidden");
  assert.ok(!("remarks" in p.tasks[0]) && p.tasks.find(t => t.id === "AB-001").output === null);
  assert.equal(p.posts[0].url, null, "no live link before Published"); assert.equal(p.posts[0].media, null);
  assert.equal(p.shoots[0].location, "Studio"); assert.equal(p.shoots[0].confirmed, true); assert.ok(!("budget" in p.shoots[0]));
  await assert.rejects(call("Brand Beta", "client_portal"), /not switched on/);
  await assert.rejects(call("Amit Negi", "client_portal", { p_client: "Beta" }), /do not have access/);
  assert.equal((await call("Khushi AM", "client_portal", { p_client: "Beta" })).client, "Beta", "the AM previews their brand even when it's off");
});

test("brand feedback and replies", async () => {
  const f = await call("Brand Alpha", "client_feedback_add", { p_about_kind: "post", p_about_id: "P-1", p_body: "Make the logo bigger" });
  assert.equal(f.client, "Alpha"); assert.equal(f.author, "Brand Alpha");
  await assert.rejects(call("Amit Negi", "client_feedback_add", { p_body: "x" }), /Only brand logins/);
  await assert.rejects(call("Khushi AM", "client_feedback_reply", { p_id: f.id, p_reply: "ok" }), /Only the brand's AM/);
  const r = await call("Amit Negi", "client_feedback_reply", { p_id: f.id, p_reply: "Done, see v2" });
  assert.equal(r.status, "Answered"); assert.equal(r.replied_by, "Amit Negi");
});

test("calendar: private meetings show as Busy", async () => {
  const from = today + "T00:00:00Z", to = today + "T23:59:00Z";
  assert.equal((await call("Ravi Shoot", "calendar_range", { p_from: from, p_to: to }))[0].title, "Busy");
  assert.equal((await call("Renu Mawri", "calendar_range", { p_from: from, p_to: to }))[0].title, "Salary talk");
  assert.deepEqual(await call("Renu Mawri", "calendar_range", { p_from: "2026-01-01T00:00:00Z", p_to: "2026-06-01T00:00:00Z" }), [], "no more than 70 days");
  const b = await call("Renu Mawri", "respond_block", { p_id: "b1", p_decline: true });
  assert.deepEqual(b.declined, ["Renu Mawri"]);
  await assert.rejects(call("Ravi Shoot", "respond_block", { p_id: "b1", p_decline: true }), /not invited/);
});

test("delivery approval asks Finance for the bill, and can be undone", async () => {
  await assert.rejects(call("Amit Negi", "request_billing", { p_client: "Alpha", p_month: "2026-12" }), /Only Operations or the CEO/);
  const r = await call("Vineet Kumar", "request_billing", { p_client: "Alpha", p_month: "2026-12", p_note: "all 12 live" });
  assert.equal(r.id, "2026-12_alpha"); assert.equal(r.approved_by, "Vineet Kumar"); assert.ok(r.bill_requested_at);
  const cyc = await call("Rachit Fin", "account_cycle", { p_month: "2026-12" });
  assert.equal(cyc.find(c => c.client === "Alpha").approved, true); assert.equal(cyc.find(c => c.client === "Alpha").billed, false);
  assert.equal((await call("Amit Negi", "account_cycle", { p_month: "2026-12" })).find(c => c.client === "Alpha").billed, null, "the AM sees approval, not bill details");
  assert.equal((await call("Renu Mawri", "account_cycle", { p_month: "2026-12" })).length, 0, "only brands you are on");
  const u = await call("Vineet Kumar", "request_billing", { p_client: "Alpha", p_month: "2026-12", p_undo: true });
  assert.equal(u.verified, false); assert.equal(u.approved_by, null);
});

test("brand contacts: AM of the brand only", async () => {
  await assert.rejects(call("Khushi AM", "add_client_contact", { p_client: "Alpha", p_name: "Neha", p_email: "neha@alpha.in" }), /cannot add contacts/);
  const id = await call("Amit Negi", "add_client_contact", { p_client: "Alpha", p_name: "Neha", p_email: "Neha@Alpha.in" });
  const p = await db.collection("people").findOne({ id });
  assert.equal(p.name, "Neha (Alpha)"); assert.equal(p.email, "neha@alpha.in"); assert.equal(p.role, "client");
  await assert.rejects(call("Amit Negi", "add_client_contact", { p_client: "Alpha", p_name: "N2", p_email: "neha@alpha.in" }), /already used/);
  assert.equal(await call("Amit Negi", "remove_client_contact", { p_id: id }), true);
});

test("SOP read receipts and KRA ratings by layer", async () => {
  const a = await call("Renu Mawri", "ack_sop", { p_sop: "s1" });
  assert.equal(a.version, 2);
  await db.collection("kras").insertOne({ _id: "k1", id: "k1", person: "Renu Mawri", period: "2026-12", kra: "Output", updated_at: "2026-12-01T00:00:00.000Z" });
  assert.equal((await call("Renu Mawri", "submit_kra_review", { p_kra: "k1", p_half: 1, p_rating: 4 })).layer, "self");
  assert.equal((await call("Amit Negi", "submit_kra_review", { p_kra: "k1", p_half: 1, p_rating: 3 })).layer, "manager");
  const again = await call("Amit Negi", "submit_kra_review", { p_kra: "k1", p_half: 1, p_rating: 5 });
  assert.equal(again.rating, 5); assert.equal(await db.collection("kra_reviews").countDocuments({ kra_id: "k1" }), 2);
  await assert.rejects(call("Ravi Shoot", "submit_kra_review", { p_kra: "k1", p_half: 1, p_rating: 3 }), /your own KRAs or your team's/);
});

test("work update moves your tasks and logs it", async () => {
  const r = await call("Renu Mawri", "submit_work_update", { p_items: [{ task: "BE-001", note: "waiting for brand kit", blocked: true }, { task: "AB-001" }, { task: "HO-999" }] });
  /* AB-001 is Renu's again; HO-999 doesn't exist */
  assert.equal(r.items.length, 2, "tasks that don't exist are skipped");
  const other = await call("Ravi Shoot", "submit_work_update", { p_items: [{ task: "AB-001" }], p_other: "" }).catch(e => e);
  assert.equal(other.items?.length ?? 0, 0, "someone else's task is skipped");
  const t = await db.collection("tasks").findOne({ id: "BE-001" });
  assert.equal(t.status, "Blocked"); assert.equal(t.remarks, "waiting for brand kit");
});

test("new win becomes a client with an onboarding task", async () => {
  await assert.rejects(call("Amit Negi", "convert_lead", { p_lead: "L1", p_client: "Gamma", p_am: "Amit Negi" }), /Only Operations or the CEO/);
  const tid = await call("Vineet Kumar", "convert_lead", { p_lead: "L1", p_client: "Gamma", p_office: "", p_am: "Khushi AM" });
  assert.equal(tid, "BD-001");
  assert.equal((await db.collection("clients").findOne({ name: "Gamma" })).am, "Khushi AM");
  assert.equal((await db.collection("client_fees").findOne({ client: "Gamma" })).monthly_fee, 40000);
  assert.equal((await db.collection("leads").findOne({ id: "L1" })).stage, "Won");
  await assert.rejects(call("Vineet Kumar", "convert_lead", { p_lead: "L1", p_client: "Gamma2", p_am: "Khushi AM" }), /already a client/);
});

test("AM hand-over moves brands, open work and writes a KT task", async () => {
  const r = await call("Vineet Kumar", "transfer_am", { p_from: "Khushi AM", p_to: "Amit Negi" });
  assert.deepEqual(r.clients, ["Beta", "Gamma"]); assert.equal(r.task_id, "HO-001");
  assert.equal((await db.collection("clients").findOne({ name: "Beta" })).am, "Amit Negi");
  assert.match((await db.collection("tasks").findOne({ id: "HO-001" })).brief, /Beta\n  • No links saved yet/);
});

test("person hand-over is CEO / HR only and moves their work", async () => {
  await assert.rejects(call("Vineet Kumar", "handover_person", { p_from: "Ravi Shoot", p_to: "Renu Mawri" }), /Only the CEO or HR/);
  const s = await call("Hema HR", "handover_person", { p_from: "Ravi Shoot", p_to: "Renu Mawri", p_exit: true });
  assert.equal(s.to, "Renu Mawri"); assert.equal(s.access_removed, true);
  assert.equal((await db.collection("people").findOne({ name: "Ravi Shoot" })).active, false);
  assert.equal(await db.collection("handover_log").countDocuments(), 1);
});

test("daily digest: CEO only", async () => {
  await assert.rejects(call("Vineet Kumar", "daily_digest"), /Only the CEO/);
  const rows = await call("Anish CEO", "daily_digest", { p_day: dayIn("Asia/Kolkata") });
  const renu = rows.find(r => r.person === "Renu Mawri");
  assert.ok(renu && /open/.test(renu.line));
  assert.ok(!rows.some(r => r.person === "Brand Alpha" || r.person === "Anish CEO"));
});

test("small settings", async () => {
  assert.equal(await call("Renu Mawri", "set_presence", { p_status: "meeting", p_note: "client call" }), true);
  await assert.rejects(call("Renu Mawri", "set_presence", { p_status: "sleeping" }), /Unknown status/);
  await assert.rejects(call("Renu Mawri", "set_my_timezone", { p_tz: "Mars/Base" }), /Unknown time zone/);
  assert.equal(await call("Renu Mawri", "set_my_timezone", { p_tz: "Asia/Dubai" }), true);
  assert.deepEqual(await call("Renu Mawri", "set_my_email_prefs", { p_prefs: { all: "false" } }), { all: "false" });
  await assert.rejects(call("Renu Mawri", "set_capacity", { p_name: "Renu Mawri", p_units: 20 }), /Only the design coordinator/);
  await assert.rejects(call("Renu Mawri", "billing_add_client", { p_name: "X", p_from: "2026-12" }), /Only Finance and the CEO/);
  await call("Anish CEO", "billing_add_client", { p_name: "alpha", p_from: "2026-10" });
  assert.equal((await db.collection("clients").findOne({ name: "Alpha" })).billing_from, "2026-10");
});
