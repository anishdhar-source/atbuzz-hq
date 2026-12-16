/* What the old database triggers did, run around each insert / update / delete, in the same order
   (Postgres runs a table's triggers alphabetically by name; the names are kept below).
   Each function gets (x, op, n, o): x = who is asking, op = "insert" | "update" | "delete",
   n = the new row (changed in place), o = the old row. Throwing DbError refuses the change.
   x.role === null means the server itself (a scheduled job), which the old triggers let through.
   x.flags carries what the old server actions set for one call: portal, handover, billreq, note. */
import { DbError } from "./errors.js";
import { nextId } from "./seq.js";

const now = () => new Date().toISOString();
const istToday = () => new Date(Date.now() + 5.5 * 36e5).toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const isoDow = d => ((new Date(d + "T00:00:00Z").getUTCDay() + 6) % 7) + 1;
const refuse = msg => { throw new DbError(msg, "P0001", 400); };
const same = (a, b) => JSON.stringify(norm(a)) === JSON.stringify(norm(b));
const norm = v => v === undefined ? null : Array.isArray(v) ? v.map(norm) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map(k => [k, norm(v[k])])) : v;
/* to_jsonb(new) - allowed <> to_jsonb(old) - allowed */
const changedOutside = (n, o, allowed) => Object.keys({ ...n, ...o }).some(k => k !== "_id" && !allowed.includes(k) && !same(n[k], o[k]));
const uniqSorted = a => [...new Set((a || []).filter(v => v != null))].sort();
const fmtDM = d => d ? `${d.slice(8, 10)} ${MON[+d.slice(5, 7) - 1]}` : null;
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const isPortal = x => !!x.flags?.portal, isHandover = x => !!x.flags?.handover;
const activeStaff = (x, n) => x.people.some(p => p.name === n && p.active !== false && p.role !== "client");
const passRow = (op, n, o) => op === "delete" ? o : n;

/* ---------- emails (queue_email / queue_client_email) ---------- */

export async function queueEmail(x, person, kind, subject, body, link = null) {
  if (person == null) return;
  const p = x.people.find(q => q.name === person);
  if (!p || !p.email || p.active === false) return;
  const prefs = p.email_prefs || {};
  if (String(prefs[kind] ?? "true") === "false" || String(prefs.all ?? "true") === "false") return;
  if (person === x.name) return;
  const id = await nextId(x.db, "email_outbox");
  await x.db.collection("email_outbox").insertOne({ _id: String(id), id, to_email: p.email.toLowerCase(), to_name: p.name, kind, subject: String(subject).slice(0, 200), body: String(body ?? "").slice(0, 2000), link, created_at: now(), sent_at: null, attempts: 0, last_error: null });
}
export async function queueClientEmail(x, client, kind, subject, body) {
  if (!(await x.db.collection("clients").findOne({ name: client, portal_on: true }))) return;
  for (const p of x.people.filter(p => p.role === "client" && p.client === client && p.active !== false)) await queueEmail(x, p.name, kind, subject, body, null);
}
const clientRow = (x, name) => name == null ? null : x.db.collection("clients").findOne({ name });
export async function personTz(x, name) {
  const p = x.people.find(q => q.name === name);
  if (p?.timezone) return p.timezone;
  const o = p?.office != null ? await x.db.collection("offices").findOne({ name: p.office }) : null;
  return o?.timezone || "Asia/Kolkata";
}
/* to_char(ts at time zone tz, 'Dy DD Mon, HH12:MI am') */
function fmtMeeting(ts, tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: true }).formatToParts(new Date(ts)).map(p => [p.type, p.value]));
  return `${parts.weekday} ${parts.day} ${parts.month}, ${parts.hour.padStart(2, "0")}:${parts.minute} ${String(parts.dayPeriod).toLowerCase()}`;
}

/* ---------- designers (task_auto_assign helpers) ---------- */
const UNITS = { Static: 1, Story: 0.5, Carousel: 2, Reel: 3, Motion: 3, "Banner / ad creative": 1, Calendar: 1, "Caption / copy": 0.5 };
export function taskUnits(type, count) {
  const base = UNITS[type] ?? 1;
  if (!["Static", "Story", "Banner / ad creative"].includes(type)) return base;
  const digits = String(count ?? "").replace(/\D/g, "");
  return base * Math.max(1, Math.min(20, digits ? parseInt(digits, 10) : 1));
}
async function designers(x) {
  const leaves = await x.db.collection("leaves").find({}).toArray();
  const onLeave = (n, d) => leaves.some(l => l.person === n && l.from_date <= d && d <= l.to_date);
  const can = (n, video, due) => { const p = x.people.find(q => q.name === n); return !!p && p.active !== false && p.dept === "Creative" && !(video && /static/i.test(p.position || "")) && !onLeave(n, due); };
  const cap = (n, ws) => { const p = x.people.find(q => q.name === n); let off = 0; for (let i = 0; i <= 5; i++) if (onLeave(n, addDays(ws, i))) off++; return (p?.capacity ?? 25) * (6 - off) / 6; };
  const load = async (n, ws) => (await x.db.collection("tasks").find({ owner: n, dept: { $in: ["Design", "Video Editing"] }, due: { $gte: ws, $lte: addDays(ws, 6) }, status: { $ne: "On hold" } }).toArray()).reduce((a, t) => a + taskUnits(t.type, t.count), 0);
  return { can, cap, load };
}

/* ---------- task history (task_history_log) ---------- */
const HIST_FIELDS = ["title", "brief", "client", "dept", "type", "due", "priority", "ref", "remarks", "output", "feedback", "revision", "post_date", "approved_by", "platform", "size", "count", "caption", "text_on", "raw", "duration", "music", "subtitles", "vo", "backup", "qc_by", "client_hidden", "done_on", "helpers"];
const asText = v => v == null ? null : typeof v === "object" ? JSON.stringify(v) : String(v);
async function history(x, rows) {
  for (const r of rows) {
    const id = await nextId(x.db, "task_history");
    await x.db.collection("task_history").insertOne({ _id: String(id), id, at: now(), field: null, old_value: null, new_value: null, note: null, ...r });
  }
}

/* ---------- the triggers, table by table, in Postgres order ---------- */
const T = {
  bills: [
    ["bills_notify", "A", "IU", async (x, op, n, o) => {
      const cl = await clientRow(x, n.client); if (!cl?.portal_bills) return;
      if (n.pi_link != null && (op === "insert" || o.pi_link !== n.pi_link)) await queueClientEmail(x, n.client, "bill_ready", "Your At Buzz invoice for " + n.month, "You can view it in the Bills section of your portal.");
    }],
    ["bills_touch", "B", "IU", (x, op, n) => { n.updated_at = now(); n.updated_by = x.name ?? n.updated_by; if (n.status === "Paid" && n.paid_on == null) n.paid_on = istToday(); if (n.status === "Unpaid") n.paid_on = null; }],
  ],
  calendar_blocks: [
    ["calendar_blocks_guard", "B", "IU", (x, op, n, o) => {
      n.updated_at = now();
      if (op === "insert") { n.created_by = x.name ?? n.created_by; n.created_at = now(); n.declined = []; }
      if (op === "update" && n.owner !== o.owner && x.role !== "ceo" && x.role != null) refuse("You cannot move a block to someone else");
      n.attendees = uniqSorted(n.attendees).filter(a => a !== n.owner && activeStaff(x, a));
      n.declined = uniqSorted(n.declined).filter(d => n.attendees.includes(d));
    }],
    ["calendar_blocks_notify", "A", "IU", async (x, op, n, o) => {
      for (const a of n.attendees || []) if (op === "insert" || !(o.attendees || []).includes(a))
        await queueEmail(x, a, "meeting_invite", "Meeting: " + n.title, fmtMeeting(n.starts_at, await personTz(x, a)) + " · from " + n.owner + (n.link != null ? " · join: " + n.link : ""));
    }],
  ],
  chat_messages: [
    ["chat_touch", "A", "I", async (x, op, n) => {
      await x.db.collection("chat_rooms").updateOne({ _id: n.room_id }, { $set: { last_at: n.created_at } });
      await x.db.collection("chat_members").updateOne({ room_id: n.room_id, person: n.sender }, { $set: { last_read: n.created_at } });
    }],
  ],
  client_feedback: [
    ["client_feedback_notify", "A", "IU", async (x, op, n, o) => {
      const cl = await clientRow(x, n.client), subj = "Feedback from " + n.client + (n.about_label != null ? " about " + n.about_label : "");
      if (op === "insert") {
        await queueEmail(x, cl?.am, "client_feedback", subj, n.body);
        for (const t of await x.db.collection("client_team").find({ client: n.client, role: "am" }).toArray()) await queueEmail(x, t.person, "client_feedback", subj, n.body);
      } else if (n.reply !== o.reply && n.reply != null) await queueEmail(x, n.author, "feedback_reply", "Your At Buzz team replied", n.reply);
    }],
  ],
  client_fees: [["client_fees_stamp", "B", "IU", (x, op, n) => { n.updated_by = x.name ?? n.updated_by; n.updated_at = now(); }]],
  client_forms: [["client_forms_touch", "B", "U", (x, op, n, o) => {
    n.updated_at = now(); n.updated_by = x.name ?? n.updated_by;
    if (n.status === "Completed" && o.status !== "Completed") { n.completed_at = now(); n.completed_by = x.name; }
    if (n.status === "Open") { n.completed_at = null; n.completed_by = null; }
  }]],
  client_links: [["client_links_touch", "B", "IU", (x, op, n) => { n.updated_at = now(); n.added_by = n.added_by ?? x.name; }]],
  client_mous: [["client_mous_stamp", "B", "IU", (x, op, n) => { n.added_by = x.name ?? n.added_by; n.updated_at = now(); }]],
  clients: [["clients_guard", "B", "U", (x, op, n, o) => {
    if (isHandover(x) || x.role == null || x.role === "ceo") return;
    for (const k of ["portal_on", "portal_mou", "portal_work", "portal_calendar", "portal_reports", "portal_ads", "portal_bills", "portal_shoots", "portal_creators"])
      if (!same(n[k], o[k])) refuse("Only the CEO decides what clients can see in their portal");
    if (x.admin) return;
    if (changedOutside(n, o, ["portal_note", "scope"])) refuse("Account Managers can only change the portal message and monthly scope. Ask Operations to change the client team.");
  }]],
  delivery_checks: [
    ["delivery_checks_guard", "B", "IU", (x, op, n, o) => {
      n.updated_at = now();
      if (!x.flags?.billreq && x.role != null && x.role !== "ceo") {
        if (op === "insert") { n.approved_by = null; n.approved_at = null; n.approval_note = null; n.bill_requested_at = null; }
        else if (["approved_by", "approved_at", "approval_note", "bill_requested_at", "verified"].some(k => !same(n[k], o[k]))) refuse("Operations approves the delivery");
      }
      if (n.invoiced && (op === "insert" || !o.invoiced)) n.invoiced_at = now();
      if (!n.invoiced) n.invoiced_at = null;
    }],
    ["delivery_checks_notify", "A", "IU", async (x, op, n, o) => {
      if (n.bill_requested_at != null && (op === "insert" || o.bill_requested_at !== n.bill_requested_at) && !n.invoiced)
        for (const f of x.people.filter(p => p.role === "finance" && p.active !== false))
          await queueEmail(x, f.name, "bill_request", `Raise the bill: ${n.client} (${n.month} cycle)`, (n.approved_by ?? "Operations") + " approved the delivery." + (n.approval_note != null ? " Note: " + n.approval_note : ""));
    }],
  ],
  kras: [["kras_guard", "B", "U", (x, op, n, o) => {
    n.updated_at = now();
    if (x.role == null || x.canSetKra(o.person)) return;
    if (changedOutside(n, o, ["actual", "self_note", "updated_by", "updated_at"])) refuse("You can fill in your result and comment. Your manager sets the KRA, target and rating.");
  }]],
  leads: [
    ["leads_start_onboarding", "A", "U", async (x, op, n, o) => {
      if (n.client_name == null || o.client_name != null) return;
      if (await x.db.collection("client_forms").findOne({ client: n.client_name, kind: "onboarding" })) return;
      const answers = Object.fromEntries(Object.entries({ services: n.services, retainer: n.value, start_date: n.start_date, scope: n.notes, contract_link: n.doc_link }).filter(([, v]) => v != null));
      const { randomUUID } = await import("node:crypto"), id = randomUUID(), at = now();
      await x.db.collection("client_forms").insertOne({ _id: id, id, client: n.client_name, kind: "onboarding", status: "Open", answers, client_answers: {}, client_submitted_at: null, started_by: x.name, started_at: at, completed_by: null, completed_at: null, updated_by: null, updated_at: at });
    }],
    ["leads_touch", "B", "U", (x, op, n, o) => { n.updated_at = now(); if (n.stage === "Won" && o.stage !== "Won" && n.won_on == null) n.won_on = istToday(); }],
  ],
  notes: [["notes_guard", "B", "IU", (x, op, n, o) => {
    const me = x.name;
    n.updated_at = now(); n.updated_by = me ?? n.updated_by;
    if (op === "insert") { n.created_at = now(); n.pinned_by = []; }
    if (op === "update" && me != null && o.owner !== me) {
      if (n.owner !== o.owner || !same(n.shared_with, o.shared_with) || n.shared_all !== o.shared_all || n.block_id !== o.block_id) refuse("Only the owner can change who this note is shared with");
      const others = a => (a || []).filter(v => v !== me).sort();
      if (!same(others(n.pinned_by), others(o.pinned_by))) refuse("You can only pin notes for yourself");
    }
    if (op === "update" && me != null && o.owner === me && n.owner !== o.owner) refuse("You cannot give away a note");
    n.shared_with = uniqSorted(n.shared_with).filter(a => a !== n.owner && activeStaff(x, a));
  }]],
  output_updates: [["output_updates_stamp", "B", "IU", (x, op, n) => { n.updated_by = x.name; n.updated_at = now(); }]],
  people: [["people_guard", "B", "U", (x, op, n, o) => {
    if (x.role !== "ops") return;
    if (n.role !== o.role) refuse("Only the CEO can change access levels");
    if (n.active !== o.active) refuse("Only the CEO can remove or restore people");
    if (n.desk !== o.desk || n.id !== o.id || n.name !== o.name) refuse("Only the CEO can change this");
  }]],
  posting_slots: [["posting_slots_guard", "B", "IU", (x, op, n) => {
    if ((n.times || []).some(t => !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(t ?? ""))) refuse("Use times like 19:30");
    n.times = uniqSorted(n.times); n.days = [...new Set((n.days || []).filter(d => d >= 0 && d <= 6))].sort((a, b) => a - b);
    n.updated_at = now(); n.updated_by = x.name ?? n.updated_by;
  }]],
  posts: [
    ["posts_dummy_no_insert", "B", "I", (x, op, n) => { if (x.email && String(n.id).startsWith("DUMMY-")) throw new DbError("DUMMY IDs are reserved for the learning example.", "42501", 403); }],
    ["posts_dummy_view_only", "B", "UD", (x, op, n, o) => dummyViewOnly(x, op, n, o)],
    ["posts_guard", "B", "U", async (x, op, n, o) => {
      if (isPortal(x)) return;
      if (x.role == null || x.admin || (x.role === "manager" && (await x.myClients()).includes(o.client))) return;
      let allowed = ["status", "media", "url", "int_approval", "client_approval"];
      if (x.coordinator) allowed = o.designer !== x.name ? ["designer"] : [...allowed, "designer"];
      if (changedOutside(n, o, allowed)) refuse("You can only update the stage and links of your design pieces");
    }],
    ["posts_notify", "A", "U", async (x, op, n, o) => {
      if (n.status === o.status) return;
      const cl = await clientRow(x, n.client);
      if (n.status === "Client approval" && cl?.portal_calendar)
        await queueClientEmail(x, n.client, "client_approval", `Post waiting for your approval (${n.platform ?? ""}, ${fmtDM(n.date) ?? ""})`, (n.caption ?? n.format ?? "A post") + ". Please review it in your At Buzz portal.");
      if (o.status === "Client approval" && ["Scheduled", "In design", "Planned"].includes(n.status) && isPortal(x))
        await queueEmail(x, cl?.am ?? n.am, "client_response", n.client + (n.status === "Scheduled" ? " approved a post" : " asked for changes on a post"), (n.caption ?? "") + (n.client_feedback != null ? " · " + n.client_feedback : ""));
    }],
    ["posts_touch", "B", "U", (x, op, n) => { n.updated_at = now(); }],
  ],
  reports: [["reports_guard", "B", "U", async (x, op, n, o) => {
    if (x.role == null || x.admin) return;
    let allowed = ["updated_by", "updated_at"];
    if (x.dept === "Performance Marketing" && (await x.onTeam(o.client, x.name, "pm"))) allowed = [...allowed, "spend", "results", "revenue", "ads_link"];
    if (x.dept === "SEO" && (await x.onTeam(o.client, x.name, "seo"))) allowed = [...allowed, "kw", "sessions", "seo_link"];
    if ((await x.myClients()).includes(o.client)) allowed = [...allowed, "followers", "er", "notes", "social_link"];
    if (changedOutside(n, o, allowed)) refuse("You can only edit your own team's part of this report");
  }]],
  shoot_costs: [["shoot_costs_stamp", "B", "IU", (x, op, n) => { n.updated_by = x.name; n.updated_at = now(); }]],
  sops: [["sops_guard", "B", "IU", (x, op, n, o) => {
    const ceo = x.role === "ceo";
    n.updated_at = now(); n.updated_by = x.name ?? n.updated_by;
    if (op === "update") n.version = (n.title !== o.title || n.body !== o.body) ? o.version + 1 : o.version;
    if (!ceo && x.role != null) {
      if (n.status === "Approved" && (op === "insert" || o.status !== "Approved" || ["title", "body", "audience", "kind", "department"].some(k => n[k] !== o[k]))) n.status = "Draft";
      if (op === "update" && o.status === "Approved" && n.status === "Archived") refuse("Only the CEO can archive an approved document");
    }
    if (n.status === "Approved" && (op === "insert" || o.status !== "Approved" || n.version !== o.version)) { n.approved_by = x.name; n.approved_at = now(); }
    if (n.status === "Draft") { n.approved_by = null; n.approved_at = null; }
  }]],
  tasks: [
    ["tasks_aa_unique_id", "B", "I", async (x, op, n) => {
      const col = x.db.collection("tasks");
      if (n.id != null && !(await col.findOne({ _id: String(n.id) }))) return;
      const pre = String(n.id ?? "").replace(/-\d+$/, "") || "AB";
      const ids = (await col.find({ id: { $regex: "^" + pre.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "-\\d+$" } }, { projection: { id: 1 } }).toArray()).map(t => parseInt(t.id.match(/-(\d+)$/)[1], 10));
      n.id = pre + "-" + String((ids.length ? Math.max(...ids) : 0) + 1).padStart(3, "0");
    }],
    ["tasks_auto_assign", "B", "I", async (x, op, n) => {
      if (!["Design", "Video Editing"].includes(n.dept)) return;
      if ((n.status ?? "Requested") !== "Requested") return;
      const notes = [];
      if (n.due == null) {
        const v = (await x.db.collection("app_settings").findOne({ id: "lead_days" }))?.value, lead = /^\d+$/.test(v ?? "") ? parseInt(v, 10) : 3, today = istToday();
        const want = n.post_date != null ? addDays(n.post_date, -(lead + 2)) : addDays(today, lead);
        n.due = want > today ? want : today;
        notes.push("due date set automatically to " + fmtDM(n.due));
      }
      if ((n.owner ?? "") === "") {
        const c = await clientRow(x, n.client) || {}, vid = ["Reel", "Motion"].includes(n.type) || n.dept === "Video Editing", u = taskUnits(n.type, n.count), ws = addDays(n.due, -(isoDow(n.due) - 1));
        const d = await designers(x); let who = null, why = null;
        for (const [cand, lbl] of [[c.designer, "primary designer"], [c.designer2, "secondary designer"]]) {
          if (cand == null) continue;
          if (d.can(cand, vid, n.due) && (await d.load(cand, ws)) + u <= d.cap(cand, ws)) { who = cand; why = lbl; break; }
        }
        if (who == null) {
          const pool = [];
          for (const p of x.people.filter(p => p.active !== false && p.dept === "Creative")) {
            const cap = d.cap(p.name, ws);
            if (d.can(p.name, vid, n.due) && cap > 0) pool.push({ name: p.name, home: (p.office ?? null) === (c.office ?? null) ? 1 : 0, fill: ((await d.load(p.name, ws)) + u) / cap });
          }
          pool.sort((a, b) => b.home - a.home || a.fill - b.fill || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
          if (pool.length) { who = pool[0].name; why = "most room that week (usual designers full or away)"; }
        }
        if (who != null) { n.owner = who; notes.push(`auto-assigned to ${who} (${why})`); }
        else notes.push("no designer has room: waiting on the Design desk");
      }
      if (notes.length) n.log = [...(n.log || []), { at: now().slice(0, 16).replace("T", " "), by: "HQ", text: notes.join("; ") }];
    }],
    ["tasks_dummy_no_insert", "B", "I", (x, op, n) => { if (x.email && String(n.id).startsWith("DUMMY-")) throw new DbError("DUMMY IDs are reserved for the learning example.", "42501", 403); }],
    ["tasks_dummy_view_only", "B", "UD", (x, op, n, o) => dummyViewOnly(x, op, n, o)],
    ["tasks_guard", "B", "U", (x, op, n, o) => {
      const r = x.role, me = x.name;
      n.updated_at = now();
      if (isPortal(x) || ["ceo", "ops", "manager"].includes(r) || r == null) return;
      if (r === "client") refuse("Use the portal buttons to respond");
      if (o.raised_by === me) { if (n.raised_by !== o.raised_by) refuse("You cannot change who raised a task"); return; }
      const base = ["status", "output", "remarks", "log", "updated_at", "done_on"];
      const toClient = () => { if (n.status !== o.status && n.status === "Client approval") refuse("The Account Manager sends work to the client"); };
      if (x.coordinator && ["Design", "Video Editing"].includes(o.dept)) {
        if (changedOutside(n, o, [...base, "owner", "due", "priority", "feedback", "revision", "qc_by"])) refuse("On the Design desk you can change the designer, due date, priority and feedback");
        return toClient();
      }
      if ((x.prodCoordinator || (x.dept ?? "") === "Production") && (o.dept === "Production" || o.type === "Shoot")) {
        if (changedOutside(n, o, [...base, "owner", "due", "priority", "feedback", "shoot", "raw"])) refuse("As Production Coordinator you can change who shoots, the shoot date, priority and status");
        return toClient();
      }
      if (changedOutside(n, o, base)) refuse("You can only update status, output link and remarks on tasks assigned to you");
      toClient();
    }],
    ["tasks_notify", "A", "IU", async (x, op, n, o) => {
      const cl = await clientRow(x, n.client);
      if (n.owner != null && (op === "insert" || n.owner !== o.owner))
        await queueEmail(x, n.owner, "task_assigned", "New task: " + n.title, (n.client ?? "") + " · due " + (fmtDM(n.due) ?? "no date") + " · from " + (n.raised_by ?? x.name ?? "HQ"));
      if (op === "insert" && (n.type === "Shoot" || n.dept === "Production"))
        for (const p of x.people.filter(p => p.active !== false && p.role === "ops" && /^\s*operations manager/i.test(p.position || "") && p.name !== n.owner))
          await queueEmail(x, p.name, "task_assigned", "Shoot raised: " + (n.client ?? "") + " · " + (fmtDM(n.due) ?? "no date"), n.title + " · raised by " + (n.raised_by ?? "HQ") + ". Open the Shoot plan in HQ.");
      if (op === "update" && n.status !== o.status) {
        if (n.status === "In progress" && ["Internal review", "Client approval"].includes(o.status)) {
          await queueEmail(x, n.owner, "changes_asked", "Changes asked: " + n.title, (n.client ?? "") + " · " + (n.feedback ?? "See the task for the feedback"));
          if ((n.feedback ?? "").startsWith("Client:")) await queueEmail(x, cl?.am, "client_response", n.client + " asked for changes: " + n.title, n.feedback);
        }
        if (n.status === "Done" && (n.approved_by ?? "").startsWith("Client:")) await queueEmail(x, cl?.am, "client_response", n.client + " approved: " + n.title, "Approved by " + n.approved_by.slice(8));
        if (n.status === "Client approval" && !n.client_hidden && cl?.portal_work) await queueClientEmail(x, n.client, "client_approval", "Waiting for your approval: " + n.title, "Please review it in your At Buzz portal and approve it or ask for changes.");
      }
    }],
    ["tasks_shoot_helpers", "A", "IU", async (x, op, n, o) => {
      for (const h of n.helpers || []) if (op === "insert" || !(o.helpers || []).includes(h))
        await queueEmail(x, h, "shoot_added", "Added to a shoot: " + (n.client ?? "") + " · " + (fmtDM(n.due) ?? "date tbc"), (n.title ?? "") + " · with " + (n.owner ?? "—") + ". Open My tasks in At Buzz HQ for the brief." + (x.flags?.note ? " · Note: " + x.flags.note : ""));
    }],
    ["tasks_shoot_lock", "B", "UD", async (x, op, n, o) => {
      if (isPortal(x) || isHandover(x) || x.role == null) return;
      if (!(o.type === "Shoot" || o.dept === "Production")) return;
      if (x.role === "ceo" || x.opsManager || (x.dept ?? "") === "Production") return;
      if (x.name != null && (x.name === o.raised_by || x.name === o.am || (await x.myClients()).includes(o.client))) return;
      if (op === "delete") refuse("Only Production, the Operations Manager and the brand's Account Manager can delete a shoot");
      if (changedOutside(n, o, ["remarks", "log", "updated_at"])) refuse("Only Production, the Operations Manager and the brand's Account Manager can change a shoot. Add a remark instead.");
    }],
    ["tasks_zz_history", "A", "IUD", async (x, op, n, o) => {
      const who = x.name ?? (isPortal(x) ? "Client portal" : null) ?? "System", note = x.flags?.note || null;
      if (op === "insert") {
        const rows = [{ task_id: n.id, task_title: n.title, actor: who, action: "add", new_value: n.title }];
        if (n.owner != null) rows.push({ task_id: n.id, task_title: n.title, actor: who, action: "assign", field: "owner", new_value: n.owner });
        if ((n.helpers || []).length) rows.push({ task_id: n.id, task_title: n.title, actor: who, action: "assign", field: "helpers", new_value: n.helpers.join(", ") });
        return history(x, rows);
      }
      if (op === "delete") return history(x, [{ task_id: o.id, task_title: o.title, actor: who, action: "delete", old_value: o.title }]);
      const rows = [];
      if (n.status !== o.status) rows.push({ task_id: n.id, task_title: n.title, actor: who, action: "status", field: "status", old_value: o.status, new_value: n.status, note });
      if (n.owner !== o.owner) rows.push({ task_id: n.id, task_title: n.title, actor: who, action: o.owner == null ? "assign" : n.owner == null ? "unassign" : "reassign", field: "owner", old_value: o.owner ?? null, new_value: n.owner ?? null, note });
      for (const f of HIST_FIELDS) {
        const ov = f === "helpers" ? (o.helpers || []).join(", ") : asText(o[f]), nv = f === "helpers" ? (n.helpers || []).join(", ") : asText(n[f]);
        if (ov !== nv) rows.push({ task_id: n.id, task_title: n.title, actor: who, action: "edit", field: f, old_value: ov == null ? null : ov.slice(0, 500), new_value: nv == null ? null : nv.slice(0, 500), note: f === "helpers" ? note : null });
      }
      return history(x, rows);
    }],
  ],
  todos: [["todos_stamp", "B", "IU", (x, op, n, o) => { n.updated_at = now(); if (n.done && (op === "insert" || !o.done)) n.done_at = now(); if (!n.done) n.done_at = null; }]],
  vault_items: [["vault_items_stamp", "B", "IU", (x, op, n) => { if (op === "insert") { n.created_by = x.name; n.created_at = now(); } n.updated_by = x.name; n.updated_at = now(); }]],
  vault_meta: [["vault_meta_stamp", "B", "I", (x, op, n) => { n.set_by = x.name; n.set_at = now(); }]],
};
function dummyViewOnly(x, op, n, o) {
  if (x.email && (String(o.id).startsWith("DUMMY-") || (op === "update" && String(n.id).startsWith("DUMMY-"))))
    throw new DbError("This is a DUMMY example for learning. It can only be viewed, not changed.", "42501", 403);
}
for (const list of Object.values(T)) list.sort((a, b) => a[0] < b[0] ? -1 : 1);
const OPS = { insert: "I", update: "U", delete: "D" };
async function fire(when, x, table, op, n, o) {
  for (const [, w, ops, fn] of T[table] || []) if (w === when && ops.includes(OPS[op])) await fn(x, op, n, o);
}
export const HOOKS = {
  before: (x, table, op, n, o) => fire("B", x, table, op, n, o),
  after: (x, table, op, n, o) => fire("A", x, table, op, n, o),
};
export const TRIGGERS = T;
