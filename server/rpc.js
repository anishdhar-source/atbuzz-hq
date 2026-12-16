/* The old database's server actions (supabase .rpc), one function each, with the same checks and messages.
   They run "as the owner" like SECURITY DEFINER: access rules are skipped, but every trigger still runs,
   and the person calling is still who the triggers see. */
import { runQuery, DbError } from "./rest.js";
import { queueEmail, personTz } from "./hooks.js";
import { nextId } from "./seq.js";

export const raise = m => { throw new DbError(m, "P0001", 400); };
export const owner = (x, flags = {}) => ({ ...x, sys: true, flags: { ...flags } });
const run = (o, table, op, extra) => runQuery(o, { table, op, returning: true, ...extra });
export const sel = async (o, table, filters = [], extra = {}) => (await run(o, table, "select", { filters, ...extra })).data;
export const one = async (o, table, filters = [], extra = {}) => (await sel(o, table, filters, { ...extra, limit: 1 }))[0] || null;
export const upd = async (o, table, filters, values) => (await run(o, table, "update", { filters, values })).data;
export const ins = async (o, table, values) => (await run(o, table, "insert", { values })).data[0];
export const del = async (o, table, filters) => (await run(o, table, "delete", { filters })).data;
const eq = (c, v) => [c, "eq", v];
const now = () => new Date().toISOString();
const t = v => String(v ?? "").trim();
const NO_MEDIA = /data:(image|video|audio|application)\//i;
const MONTH = /^\d{4}-\d{2}$/;
export const dayIn = (tz, d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
export const myToday = async x => dayIn(await personTz(x, x.name));
/* to_char(now() at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') */
export const stampIn = (tz = "Asia/Kolkata", d = new Date()) => { const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d).map(z => [z.type, z.value])); return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`; };
const validTz = z => { try { new Intl.DateTimeFormat("en", { timeZone: z }); return true; } catch { return false; } };
const activeStaff = (x, n) => x.people.some(p => p.name === n && p.active !== false && (p.role ?? "") !== "client");
const canManageClient = async (x, c) => x.admin || (x.role === "manager" && (await x.myClients()).includes(c));
const canApproveDelivery = x => x.role === "ceo" || (x.role === "ops" && !["Founder's Office", "Tech"].includes(x.dept ?? ""));
const canEditShoot = x => x.role === "ceo" || x.opsManager || (x.dept ?? "") === "Production";
const canManageShoot = async (x, k) => !!x.name && (canEditShoot(x) || [k.raised_by, k.am].includes(x.name) || (await x.myClients()).includes(k.client));
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-");
const staffOnly = x => { if (!x.staff) raise("Sign in again"); };
const pushLog = (log, by, text) => [...(Array.isArray(log) ? log : []), { at: stampIn(), by, text }];

export const RPC = {
  async account_cycle(x, { p_month }) {
    if (!x.staff || !MONTH.test(String(p_month ?? ""))) return [];
    const o = owner(x), bills = x.seeBills;
    const mine = new Set([...(await x.myClients()), ...(await x.mappedClients())]);
    const all = ["ceo", "ops", "finance", "hr"].includes(x.role);
    const clients = (await sel(o, "clients", [], { order: [["name", true]] })).filter(c => all || mine.has(c.name));
    const checks = await sel(o, "delivery_checks", [eq("month", p_month)], { order: [["updated_at", false, false]] });
    const bl = bills ? await sel(o, "bills", [eq("month", p_month)]) : [];
    return clients.map(c => {
      const d = checks.find(k => k.client === c.name) || {}, b = bl.filter(k => k.client === c.name);
      const raised = b.filter(k => (k.pi_no ?? k.pi_link ?? k.invoice_no) != null), paid = b.filter(k => k.status === "Paid");
      const minAt = raised.map(k => k.updated_at).sort()[0] ?? null, maxPaid = paid.map(k => k.paid_on).filter(Boolean).sort().pop() ?? null;
      return {
        client: c.name, approved: d.approved_by != null || !!d.verified, approved_by: d.approved_by ?? null, approved_at: d.approved_at ?? null,
        billed: bills ? !!d.invoiced || raised.length > 0 : null, billed_at: bills ? d.invoiced_at ?? minAt : null,
        paid: bills ? paid.length > 0 : null, paid_on: bills ? maxPaid : null,
      };
    });
  },
  async ack_sop(x, { p_sop }) {
    staffOnly(x); const o = owner(x);
    const s = await one(o, "sops", [eq("id", p_sop), eq("status", "Approved")]);
    if (!s) raise("This document is not published");
    return (await run(o, "sop_acks", "upsert", { values: { sop_id: s.id, person: x.name, version: s.version, at: now() }, onConflict: "sop_id,person" })).data[0];
  },
  async add_client_contact(x, { p_client, p_name, p_email }) {
    if (!(await canManageClient(x, p_client))) raise("You cannot add contacts for this client");
    const o = owner(x), cl = await one(o, "clients", [eq("name", p_client)]);
    if (!cl) raise("Client not found");
    const nm = t(p_name), em = t(p_email).toLowerCase();
    if (!nm) raise("Enter the contact's name");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) raise("That email doesn't look right");
    if (x.people.some(p => (p.email || "").toLowerCase() === em)) raise("This email is already used by someone");
    const pid = "client-" + slug(p_client + "-" + nm);
    await ins(o, "people", { id: pid, name: `${nm} (${p_client})`, email: em, office: cl.office, dept: "Client", position: "Client contact", reports_to: cl.am, role: "client", client: p_client });
    return pid;
  },
  async assign_shoot_team(x, { p_id, p_people, p_mode, p_note }) {
    if (!x.name || x.role === "client") raise("Sign in as a team member");
    const o = owner(x), k = await one(o, "tasks", [eq("id", p_id)]);
    if (!k) raise("Task not found");
    if (!(k.type === "Shoot" || k.dept === "Production")) raise("This is only for shoots");
    if (!(await canManageShoot(x, k))) raise("Only Production, the Operations Manager and the brand's Account Manager can change who is on a shoot");
    const ppl = [...new Set((p_people || []).filter(v => t(v)))]; /* first pick order kept */
    if (!ppl.length) raise("Pick at least one person");
    if (ppl.length > 3) raise("Pick up to 3 people");
    if (ppl.some(n => !activeStaff(x, n))) raise("Pick active team members only");
    const helpers = k.helpers || [];
    let newowner, newhelp, msg;
    if (p_mode === "replace") {
      newowner = ppl[0]; newhelp = ppl.slice(1);
      msg = "replaced " + (k.owner ?? "nobody") + (helpers.length ? " and " + helpers.join(", ") : "") + " with " + ppl.join(", ");
    } else if (p_mode === "add") {
      newowner = k.owner ?? ppl[0];
      newhelp = [...new Set([...helpers, ...ppl])].filter(n => n !== newowner).sort();
      if (newhelp.length > 4) raise("A shoot can have up to 5 people");
      msg = "added " + ppl.filter(n => n !== k.owner && !helpers.includes(n)).join(", ") + " alongside " + (k.owner ?? "nobody");
    } else raise("Choose replace or add");
    if (t(p_note)) msg += " · " + t(p_note);
    const out = (await upd(owner(x, { portal: true, note: t(p_note).slice(0, 300) }), "tasks", [eq("id", p_id)], { owner: newowner, helpers: newhelp, log: pushLog(k.log, x.name, msg) }))[0];
    if (k.owner != null && k.owner !== newowner)
      await queueEmail(x, k.owner, "task_reassigned", "No longer yours: " + k.title, (k.client ?? "") + " · moved to " + newowner + " by " + x.name + (t(p_note) ? " · " + t(p_note) : ""));
    return out;
  },
  async billing_add_client(x, { p_name, p_from }) {
    if (!x.editBills) raise("Only Finance and the CEO can add clients here");
    const name = t(p_name);
    if (!name || name.length > 80) raise("Type the client name");
    if (!MONTH.test(String(p_from ?? ""))) raise("Pick the first billing month");
    const o = owner(x), ex = (await sel(o, "clients")).find(c => c.name.toLowerCase() === name.toLowerCase());
    if (ex) await upd(o, "clients", [eq("name", ex.name)], { billing_from: ex.billing_from && ex.billing_from < p_from ? ex.billing_from : p_from, billing_until: null });
    else await ins(o, "clients", { name, status: "Active", billing_from: p_from });
    return null;
  },
  async billing_stop_client(x, { p_name, p_last }) {
    if (!x.editBills) raise("Only Finance and the CEO can remove clients here");
    if (p_last != null && !MONTH.test(p_last)) raise("Pick the last billing month");
    const o = owner(x), c = await one(o, "clients", [eq("name", p_name)]);
    if (!c) raise("Client not found");
    await upd(o, "clients", [eq("name", p_name)], { billing_until: p_last ?? null, billing_from: p_last != null && c.billing_from > p_last ? p_last : c.billing_from });
    return null;
  },
  async calendar_range(x, { p_from, p_to }) {
    const a = new Date(p_from), b = new Date(p_to);
    if (!x.staff || isNaN(a) || isNaN(b) || b - a > 70 * 864e5) return [];
    const rows = (await sel(owner(x), "calendar_blocks")).filter(r => new Date(r.ends_at) > a && new Date(r.starts_at) < b).sort((m, n) => String(m.starts_at).localeCompare(String(n.starts_at)));
    return rows.map(r => {
      const ok = !r.private || r.owner === x.name || (r.attendees || []).includes(x.name) || x.role === "ceo";
      return { id: r.id, owner: r.owner, attendees: r.attendees, declined: r.declined, starts_at: r.starts_at, ends_at: r.ends_at, kind: r.kind, title: ok ? r.title : "Busy", client: ok ? r.client : null, link: ok ? r.link : null, private: r.private, created_by: r.created_by, can_see: ok };
    });
  },
  async chat_overview(x) {
    if (!x.staff) return [];
    const o = owner(x), mine = await sel(o, "chat_members", [eq("person", x.name)]), out = [];
    for (const me of mine) {
      const r = await one(o, "chat_rooms", [eq("id", me.room_id)]); if (!r) continue;
      const members = (await sel(o, "chat_members", [eq("room_id", r.id)])).map(m => m.person).sort();
      const msgs = await sel(o, "chat_messages", [eq("room_id", r.id)], { order: [["created_at", false]] });
      const l = msgs[0];
      out.push({ id: r.id, kind: r.kind, name: r.name, created_by: r.created_by, last_at: r.last_at, members, last: l ? { sender: l.sender, body: String(l.body).slice(0, 120), at: l.created_at } : null, unread: msgs.filter(m => m.created_at > me.last_read && m.sender !== me.person).length });
    }
    return out.sort((a, b) => String(b.last_at).localeCompare(String(a.last_at)));
  },
  async client_feedback_add(x, { p_about_kind, p_about_id, p_about_label, p_body }) {
    const c = x.client;
    if (x.role !== "client" || c == null) raise("Only brand logins can send feedback here");
    const o = owner(x);
    if (!(await one(o, "clients", [eq("name", c), eq("portal_on", true)]))) raise("Your portal is not switched on");
    if (NO_MEDIA.test(p_body ?? "")) raise("Please share files as links (Google Drive, Dropbox)");
    return ins(o, "client_feedback", { client: c, author: x.name ?? "Client", about_kind: t(p_about_kind) || "general", about_id: t(p_about_id) || null, about_label: t(p_about_label).slice(0, 160) || null, body: t(p_body) });
  },
  async client_feedback_reply(x, { p_id, p_reply, p_close = false }) {
    const o = owner(x), r = await one(o, "client_feedback", [eq("id", p_id)]);
    if (!r) raise("Not found");
    if (!(x.staff && (x.admin || (await x.myClients()).includes(r.client)))) raise("Only the brand's AM, Operations or the CEO can reply");
    if (NO_MEDIA.test(p_reply ?? "")) raise("Share files as links");
    const rep = t(p_reply);
    return (await upd(o, "client_feedback", [eq("id", p_id)], {
      reply: rep || r.reply, replied_by: rep ? x.name : r.replied_by, replied_at: rep ? now() : r.replied_at,
      status: p_close ? "Closed" : rep ? "Answered" : r.status,
    }))[0];
  },
  async client_form_save(x, { p_kind, p_answers, p_submit = false }) {
    const c = x.client;
    if (x.role !== "client" || c == null) raise("Only client logins can answer here");
    if (!p_answers || typeof p_answers !== "object" || Array.isArray(p_answers) || JSON.stringify(p_answers).length > 60000) raise("Answers are too long");
    if (NO_MEDIA.test(JSON.stringify(p_answers))) raise("Please share files as links (Google Drive, Dropbox)");
    const o = owner(x), f = await one(o, "client_forms", [eq("client", c), eq("kind", p_kind), eq("status", "Open")]);
    if (!f) raise("This form is not open");
    await upd(o, "client_forms", [eq("id", f.id)], { client_answers: p_answers, client_submitted_at: p_submit ? now() : f.client_submitted_at });
    return true;
  },
  async create_group(x, { p_name, p_members = [] }) {
    staffOnly(x);
    if (t(p_name).length < 2) raise("Name the group");
    const o = owner(x), r = await ins(o, "chat_rooms", { kind: "group", name: t(p_name), created_by: x.name });
    for (const n of new Set([x.name, ...(p_members || [])])) if (activeStaff(x, n)) await run(o, "chat_members", "upsert", { values: { room_id: r.id, person: n, added_by: x.name }, onConflict: "room_id,person", ignoreDuplicates: true });
    return r.id;
  },
  async end_day(x, { p_summary, p_blockers = null }) {
    staffOnly(x);
    if (t(p_summary).length < 5) raise("Write what you got done today");
    const o = owner(x), d = await myToday(x);
    const prev = new Date(Date.parse(d + "T00:00:00Z") - 864e5).toISOString().slice(0, 10);
    let w = (await sel(o, "workdays", [eq("person", x.name), ["start_at", "not.is", null], ["end_at", "is", null], ["day", "gte", prev]], { order: [["day", false]] }))[0];
    if (!w) { w = await one(o, "workdays", [eq("person", x.name), eq("day", d), ["start_at", "not.is", null]]); if (!w) raise("Start your day first"); }
    const since = w.start_at ?? new Date(Date.now() - 12 * 36e5).toISOString();
    const n = (await sel(o, "tasks", [eq("owner", x.name), ["status", "in", ["Done", "Internal review", "Client approval"]], ["updated_at", "gte", since]])).length;
    const out = (await upd(o, "workdays", [eq("id", w.id)], { end_at: now(), last_seen_at: now(), summary: t(p_summary), blockers: t(p_blockers) || null, tasks_done: n }))[0];
    await upd(o, "people", [eq("name", x.name)], { presence: "offline", presence_note: null, presence_at: now() });
    return out;
  },
  async heartbeat(x) {
    if (!x.staff) return null;
    const o = owner(x), d = await myToday(x), at = now();
    await run(o, "presence_pings", "upsert", { values: { person: x.name, last_seen: at } });
    /* The CEO and Finance don't punch in here; Finance starts the day in Atraski HQ. */
    if (["ceo", "finance"].includes(x.role)) return at;
    const w = await one(o, "workdays", [eq("person", x.name), eq("day", d)]);
    if (w) await upd(o, "workdays", [eq("id", w.id)], { start_at: w.start_at ?? at, first_seen_at: w.first_seen_at ?? at, last_seen_at: at });
    else await ins(o, "workdays", { id: x.name + "|" + d, person: x.name, day: d, start_at: at, first_seen_at: at, last_seen_at: at });
    return at;
  },
  async manage_group(x, { p_room, p_add = [], p_remove = [], p_name = null }) {
    const o = owner(x), r = await one(o, "chat_rooms", [eq("id", p_room)]);
    if (!r || r.kind !== "group") raise("Group not found");
    p_add = p_add || []; p_remove = p_remove || [];
    if (!(r.created_by === x.name || x.admin)) {
      if (!p_add.length && p_remove.length === 1 && p_remove[0] === x.name && p_name == null) { await del(o, "chat_members", [eq("room_id", p_room), eq("person", x.name)]); return true; }
      raise("Only the group creator, CEO or Operations can change this group");
    }
    for (const n of p_add) if (activeStaff(x, n)) await run(o, "chat_members", "upsert", { values: { room_id: p_room, person: n, added_by: x.name }, onConflict: "room_id,person", ignoreDuplicates: true });
    if (p_remove.length) await del(o, "chat_members", [eq("room_id", p_room), ["person", "in", p_remove]]);
    if (p_name != null && t(p_name).length >= 2) await upd(o, "chat_rooms", [eq("id", p_room)], { name: t(p_name) });
    return true;
  },
  async open_dm(x, { p_person }) {
    staffOnly(x);
    if (p_person === x.name) raise("Pick someone else");
    if (!activeStaff(x, p_person)) raise("Person not found");
    const [a, b] = [x.name, p_person].sort(), k = a + "|" + b, o = owner(x);
    const ex = await one(o, "chat_rooms", [eq("dm_key", k)]);
    if (ex) return ex.id;
    const r = await ins(o, "chat_rooms", { kind: "dm", dm_key: k, created_by: x.name });
    await ins(o, "chat_members", [{ room_id: r.id, person: x.name, added_by: x.name }, { room_id: r.id, person: p_person, added_by: x.name }]);
    return r.id;
  },
  async reassign_task(x, { p_id, p_to, p_note = null }) {
    if (x.name == null || x.role === "client") raise("Sign in as a team member");
    const o = owner(x), k = await one(o, "tasks", [eq("id", p_id)]);
    if (!k) raise("Task not found");
    if (!(["ceo", "ops", "manager"].includes(x.role) || [k.raised_by, k.owner, k.am].includes(x.name)
      || (x.coordinator && ["Design", "Video Editing"].includes(k.dept)) || (x.prodCoordinator && (k.dept === "Production" || k.type === "Shoot"))))
      raise("Only the person who gave this task, its owner, the AM or a manager can reassign it");
    if (!activeStaff(x, p_to)) raise("Pick an active team member");
    if (p_to === k.owner) raise(`${p_to} already has this task`);
    const msg = "reassigned this task" + (k.owner != null ? " from " + k.owner : "") + " to " + p_to + (t(p_note) ? " · " + t(p_note) : "");
    const out = (await upd(owner(x, { portal: true, note: t(p_note).slice(0, 300) }), "tasks", [eq("id", p_id)], { owner: p_to, log: pushLog(k.log, x.name, msg) }))[0];
    if (k.owner != null) await queueEmail(x, k.owner, "task_reassigned", "No longer yours: " + k.title, (k.client ?? "") + " · moved to " + p_to + " by " + x.name + (t(p_note) ? " · " + t(p_note) : ""));
    return out;
  },
  async remove_client_contact(x, { p_id }) {
    const o = owner(x), p = await one(o, "people", [eq("id", p_id), eq("role", "client")]);
    if (!p) raise("Contact not found");
    if (!(await canManageClient(x, p.client))) raise("You cannot remove contacts for this client");
    await del(o, "people", [eq("id", p_id)]);
    return true;
  },
  async request_billing(x, { p_client, p_month, p_note = null, p_undo = false }) {
    if (!canApproveDelivery(x)) raise("Only Operations or the CEO can approve delivery");
    if (!MONTH.test(String(p_month ?? ""))) raise("Choose the month");
    const o = owner(x, { billreq: true });
    if (!(await one(o, "clients", [eq("name", p_client)]))) raise("Brand not found");
    const r = (await sel(o, "delivery_checks", [eq("month", p_month), eq("client", p_client)], { order: [["updated_at", false, false]] }))[0];
    const note = t(p_note).slice(0, 1000) || null;
    if (p_undo) {
      if (!r) return null;
      if (r.invoiced) raise("Finance has already raised this bill");
      return (await upd(o, "delivery_checks", [eq("id", r.id)], { verified: false, approved_by: null, approved_at: null, approval_note: null, bill_requested_at: null, checked_by: x.name }))[0];
    }
    if (r) return (await upd(o, "delivery_checks", [eq("id", r.id)], { verified: true, approved_by: x.name, approved_at: now(), approval_note: note, bill_requested_at: now(), checked_by: x.name }))[0];
    const rid = p_month + "_" + slug(p_client).replace(/^-+|-+$/g, "").slice(0, 60);
    return ins(o, "delivery_checks", { id: rid, month: p_month, client: p_client, verified: true, approved_by: x.name, approved_at: now(), approval_note: note, bill_requested_at: now(), checked_by: x.name });
  },
  async respond_block(x, { p_id, p_decline }) {
    const o = owner(x), b = await one(o, "calendar_blocks", [eq("id", p_id)]);
    if (!b || !(b.attendees || []).includes(x.name)) raise("You are not invited to this");
    const declined = p_decline ? [...new Set([...(b.declined || []), x.name])] : (b.declined || []).filter(n => n !== x.name);
    return (await upd(o, "calendar_blocks", [eq("id", p_id)], { declined }))[0];
  },
  async set_capacity(x, { p_name, p_units }) {
    if (!(x.admin || x.coordinator)) raise("Only the design coordinator or Operations can set capacity");
    if (p_units != null && (p_units < 0 || p_units > 200)) raise("Enter a number between 0 and 200");
    if (!(await upd(owner(x), "people", [eq("name", p_name), eq("dept", "Creative")], { capacity: p_units ?? null })).length) raise("Capacity is only for the design team");
    return true;
  },
  async set_my_email_prefs(x, { p_prefs }) {
    if (x.name == null) raise("Sign in again");
    if (!p_prefs || typeof p_prefs !== "object" || Array.isArray(p_prefs) || JSON.stringify(p_prefs).length > 2000) raise("Bad settings");
    await upd(owner(x), "people", [eq("name", x.name)], { email_prefs: p_prefs });
    return p_prefs;
  },
  async set_my_timezone(x, { p_tz }) {
    staffOnly(x);
    if (p_tz && !validTz(p_tz)) raise("Unknown time zone");
    await upd(owner(x), "people", [eq("name", x.name)], { timezone: p_tz || null });
    return true;
  },
  async set_presence(x, { p_status, p_note = null }) {
    staffOnly(x);
    if (!["active", "away", "meeting", "leave", "unavailable", "offline"].includes(p_status)) raise("Unknown status");
    await upd(owner(x), "people", [eq("name", x.name)], { presence: p_status, presence_note: t(p_note) || null, presence_at: now() });
    return true;
  },
  async start_day(x, { p_plan }) {
    staffOnly(x);
    if (t(p_plan).length < 5) raise("Write what you plan to work on today");
    const o = owner(x), d = await myToday(x), at = now(), w = await one(o, "workdays", [eq("person", x.name), eq("day", d)]);
    const out = w ? (await upd(o, "workdays", [eq("id", w.id)], { plan: t(p_plan), start_at: w.start_at ?? at, first_seen_at: w.first_seen_at ?? at, last_seen_at: at }))[0]
      : await ins(o, "workdays", { id: x.name + "|" + d, person: x.name, day: d, start_at: at, plan: t(p_plan), first_seen_at: at, last_seen_at: at });
    await upd(o, "people", [eq("name", x.name)], { presence: "active", presence_note: null, presence_at: at });
    return out;
  },
  async submit_kra_review(x, { p_kra, p_half, p_rating, p_note = null }) {
    staffOnly(x);
    const o = owner(x), k = await one(o, "kras", [eq("id", p_kra)]);
    if (!k) raise("KRA not found");
    if (![1, 2].includes(Number(p_half))) raise("Pick 1st-15th or 16th-month end");
    if (p_rating == null || !(p_rating >= 1 && p_rating <= 5)) raise("Rating must be 1 to 5");
    const lay = k.person === x.name ? "self" : x.role === "ceo" ? "ceo" : x.role === "hr" ? "hr" : x.inTree(k.person) ? "manager" : raise("You can only rate your own KRAs or your team's");
    const ex = await one(o, "kra_reviews", [eq("kra_id", p_kra), eq("half", Number(p_half)), eq("layer", lay)]);
    const v = { rating: Math.trunc(p_rating), note: t(p_note) || null, by_name: x.name };
    return ex ? (await upd(o, "kra_reviews", [eq("id", ex.id)], { ...v, at: now() }))[0] : ins(o, "kra_reviews", { kra_id: p_kra, half: Number(p_half), layer: lay, ...v });
  },
  async submit_work_update(x, { p_items = [], p_other = null }) {
    staffOnly(x);
    const items = p_items ?? [];
    if (!Array.isArray(items)) raise("Bad update");
    if (!items.length && t(p_other).length < 5) raise("Tick what you worked on, or write what else you did");
    if (NO_MEDIA.test(p_other ?? "")) raise("Share files as links");
    const o = owner(x), d = await myToday(x), stamp = stampIn("UTC"), kept = [];
    for (const it of items) {
      const k = await one(o, "tasks", [eq("id", it?.task)]);
      if (!k || !([k.owner, k.raised_by, k.am].includes(x.name) || x.admin)) continue;
      const note = t(it.note).slice(0, 300), blocked = it.blocked === true || it.blocked === "true";
      await upd(o, "tasks", [eq("id", k.id)], {
        status: blocked ? "Blocked" : ["Requested", "Blocked"].includes(k.status) && k.owner === x.name ? "In progress" : k.status,
        remarks: blocked && note ? note : k.remarks,
        log: [...(k.log || []), { at: stamp, by: x.name, text: "work update" + (blocked ? " (blocked)" : "") + (note ? ": " + note : "") }],
      });
      kept.push({ task: k.id, title: k.title, client: k.client, note: note || null, blocked });
    }
    const r = await ins(o, "work_updates", { person: x.name, day: d, items: kept, other: t(p_other).slice(0, 2000) || null });
    await upd(o, "workdays", [eq("person", x.name), eq("day", d)], { last_seen_at: now() });
    await run(o, "presence_pings", "upsert", { values: { person: x.name, last_seen: now() } });
    return r;
  },
  async handover_person(x, { p_from, p_to = null, p_exit = false }) {
    if (x.role !== "ceo" && x.role !== "hr") raise("Only the CEO or HR can hand over or move people");
    const o = owner(x, { handover: true, portal: true }), P = n => x.people.find(p => p.name === n);
    if (p_from == null || !P(p_from)) raise("Pick who is leaving");
    if (p_to != null && !(P(p_to) && P(p_to).active !== false)) raise("Pick an active person to take over");
    if (p_from === p_to) raise("Pick two different people");
    if (p_from === x.name && p_exit) raise("You cannot remove your own access");
    const s = {};
    if (p_to == null) { const r = P(P(p_from).reports_to); if (r && r.active !== false && r.name !== p_from) p_to = r.name; }
    for (const f of ["am", "backup_am", "designer", "designer2", "pm", "seo", "web", "inf", "prod"]) {
      const n = (await upd(o, "clients", [eq(f, p_from)], { [f]: p_to })).length;
      if (n) s["brands_" + f] = n;
    }
    for (const c of await sel(o, "clients", [["backup_am", "not.is", null]])) if (c.backup_am === c.am) await upd(o, "clients", [eq("name", c.name)], { backup_am: null });
    const team = await sel(o, "client_team");
    for (const r of team.filter(r => r.person === p_from)) {
      const clash = p_to != null && team.some(q => q.client === r.client && q.role === r.role && q.person === p_to);
      if (p_to == null || clash) await del(o, "client_team", [eq("client", r.client), eq("person", r.person), eq("role", r.role)]);
      else await upd(o, "client_team", [eq("client", r.client), eq("person", r.person), eq("role", r.role)], { person: p_to });
    }
    const stamp = stampIn(), open = await sel(o, "tasks", [eq("owner", p_from), ["status", "neq", "Done"]]);
    for (const k of open) await upd(o, "tasks", [eq("id", k.id)], { owner: p_to, updated_at: now(), log: [...(k.log || []), { at: stamp, by: x.name ?? "HQ", text: "handed over from " + p_from + (p_to != null ? " to " + p_to : " (unassigned)") }] });
    s.open_tasks = open.length;
    if (p_to != null) await upd(o, "tasks", [eq("am", p_from), ["status", "neq", "Done"]], { am: p_to });
    const today = dayIn("UTC");
    if (p_to != null) await upd(o, "posts", [eq("am", p_from), ["date", "gte", today]], { am: p_to });
    s.upcoming_posts = (await upd(o, "posts", [eq("designer", p_from), ["date", "gte", today], ["status", "neq", "Published"]], { designer: p_to })).length;
    const fallback = P(p_from).reports_to ?? null;
    s.reports = (await upd(o, "people", [eq("reports_to", p_from), eq("active", true), ["name", "neq", p_to ?? ""]], { reports_to: p_to ?? fallback })).length;
    if (P(p_from).desk != null && p_to != null) { await upd(o, "people", [eq("name", p_to)], { desk: P(p_from).desk }); s.desk = true; }
    if (p_exit) { await upd(o, "people", [eq("name", p_from)], { active: false, desk: null }); await del(o, "vault_access", [eq("person", p_from)]); s.access_removed = true; }
    s.to = p_to;
    await ins(o, "handover_log", { by_name: x.name, from_name: p_from, to_name: p_to, exited: !!p_exit, summary: s });
    return s;
  },
};
export { nextId };
