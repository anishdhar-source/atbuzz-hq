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
/* portal_client_for: a brand login gets its own brand; staff who manage the brand (and Finance) may preview it */
const portalClientFor = async (x, p) => x.role === "client" ? x.client : p != null && ((await canManageClient(x, p)) || x.role === "finance") ? p : null;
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
  async convert_lead(x, { p_lead, p_client, p_office, p_am }) {
    if (!x.admin) raise("Only Operations or the CEO can take over a new client");
    const o = owner(x), l = await one(o, "leads", [eq("id", p_lead)]), nm = t(p_client);
    if (!l) raise("Not found");
    if (l.client_name != null) raise("This is already a client: " + l.client_name);
    if (!nm) raise("Enter the client name");
    if ((await sel(o, "clients")).some(c => c.name.toLowerCase() === nm.toLowerCase())) raise(`A client called ${nm} already exists`);
    if (p_am == null || !x.people.some(p => p.name === p_am && p.active !== false && ["manager", "ops", "ceo"].includes(p.role))) raise("Choose an Account Manager");
    const today = dayIn("UTC"), m = today.slice(0, 7), utc = stampIn("UTC");
    await ins(o, "clients", { name: nm, office: t(p_office) || l.office || "Delhi", am: p_am, status: "Active" });
    await run(o, "reports", "upsert", { values: { id: m + "_" + slug(nm).replace(/^-+|-+$/g, ""), month: m, client: nm, am: p_am }, ignoreDuplicates: true });
    if (l.value != null) await run(o, "client_fees", "upsert", { values: { client: nm, monthly_fee: l.value, notes: ["From New wins (Business Development)", l.payment_terms != null ? "Payment terms: " + l.payment_terms : null, l.contract_months != null ? `Contract: ${l.contract_months} months` : null].filter(Boolean).join(" · "), updated_by: x.name }, ignoreDuplicates: true });
    if (/^https?:\/\/\S+\.\S+/i.test(l.doc_link ?? "")) await run(o, "client_mous", "upsert", { values: { client: nm, url: l.doc_link, label: "Proposal / contract from Business Development", added_by: x.name }, ignoreDuplicates: true });
    const n = Math.max(0, ...(await sel(o, "tasks", [["id", "like", "BD-%"]])).map(k => /^BD-(\d+)$/.exec(k.id)?.[1]).filter(Boolean).map(Number)) + 1;
    const tid = "BD-" + String(n).padStart(3, "0");
    const dm = d => d ? new Date(d + "T00:00:00Z").toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" }) : null;
    const plus3 = new Date(Date.parse(today + "T00:00:00Z") + 3 * 864e5).toISOString().slice(0, 10);
    const brief = ["Won by " + (l.owner ?? l.created_by ?? "Business Development") + ".",
      l.start_date && "Contract start: " + dm(l.start_date), l.contract_months != null && `Contract term: ${l.contract_months} months`,
      l.kickoff_date && "Kick-off call: " + dm(l.kickoff_date), l.golive_date && "First content live by: " + dm(l.golive_date),
      l.services != null && "Services: " + l.services, l.deliverables != null && "Monthly deliverables: " + l.deliverables,
      l.handles != null && "Handles / website: " + l.handles,
      l.contact_name != null && "Client contact: " + l.contact_name + (l.contact_phone != null ? " · " + l.contact_phone : "") + (l.contact_email != null ? " · " + l.contact_email : ""),
      l.approver != null && "Approves content on the client side: " + l.approver, l.notes != null && "Scope / notes: " + l.notes,
      l.promises != null && "Promised during the sale: " + l.promises,
      "Fees and the signed MOU are with Operations and Finance.",
      "Next: kick-off call, brand kit and logins, set the team in Clients & teams, set monthly scope, plan the first calendar."].filter(Boolean).join("\n");
    await ins(o, "tasks", { id: tid, raised: today, client: nm, am: p_am, dept: "Social Media", type: "Internal / admin", title: "Onboard new client: " + nm, brief, ref: null, raised_by: x.name, owner: p_am,
      due: l.kickoff_date && l.kickoff_date < plus3 ? l.kickoff_date : plus3, priority: "P1 - today", status: "Requested", revision: 0, log: [{ at: utc, by: x.name, text: "took over a new client from Business Development" }] });
    await upd(o, "leads", [eq("id", p_lead)], { stage: "Won", client_name: nm, log: [...(l.log || []), { at: utc, by: x.name, text: "took it over: client " + nm + ", Account Manager " + p_am }] });
    return tid;
  },
  async transfer_am(x, { p_from, p_to, p_clients = null }) {
    if (!x.admin) raise("Only the CEO or Operations can hand over clients");
    if (p_from == null || p_to == null || p_from === p_to) raise("Choose two different people");
    if (!x.people.some(p => p.name === p_to && p.active !== false && ["manager", "ops", "ceo"].includes(p.role))) raise(`${p_to} is not an Account Manager`);
    const o = owner(x), clients = await sel(o, "clients"), team = await sel(o, "client_team");
    const cl = [...new Set([...clients.filter(c => c.am === p_from || c.backup_am === p_from).map(c => c.name), ...team.filter(r => r.person === p_from && r.role === "am").map(r => r.client)])]
      .filter(c => p_clients == null || p_clients.includes(c)).sort();
    if (!cl.length) raise(`${p_from} has no clients to hand over`);
    const inCl = ["client", "in", cl], today = dayIn("UTC"), utc = stampIn("UTC");
    const n_cl = (await upd(o, "clients", [["name", "in", cl], eq("am", p_from)], { am: p_to })).length;
    let n_bk = 0;
    for (const c of await sel(o, "clients", [["name", "in", cl], eq("backup_am", p_from)])) { await upd(o, "clients", [eq("name", c.name)], { backup_am: c.am === p_to ? null : p_to }); n_bk++; }
    let n_co = 0;
    for (const r of team.filter(r => r.person === p_from && r.role === "am" && cl.includes(r.client))) {
      const k = [eq("client", r.client), eq("person", p_from), eq("role", "am")];
      if (team.some(q => q.client === r.client && q.person === p_to && q.role === "am")) await del(o, "client_team", k);
      else { await upd(o, "client_team", k, { person: p_to, added_by: x.name, added_at: now() }); n_co++; }
    }
    await upd(o, "tasks", [inCl, eq("am", p_from), ["status", "neq", "Done"]], { am: p_to });
    const owned = await sel(o, "tasks", [inCl, eq("owner", p_from), ["status", "neq", "Done"]]);
    for (const k of owned) await upd(o, "tasks", [eq("id", k.id)], { owner: p_to, log: [...(k.log || []), { at: utc, by: x.name, text: "handed over from " + p_from + " to " + p_to }] });
    const wk = new Date(Date.parse(today + "T00:00:00Z") - 7 * 864e5).toISOString().slice(0, 10);
    let n_p = 0;
    for (const p of await sel(o, "posts", [inCl, eq("am", p_from)])) if ((p.date ?? today) >= wk) { await upd(o, "posts", [eq("id", p.id)], { am: p_to }); n_p++; }
    await upd(o, "reports", [inCl, eq("am", p_from), ["month", "gte", dayIn("Asia/Kolkata").slice(0, 7)]], { am: p_to });
    const LBL = { main: "Main brand folder", gtm: "01 GTM, MOU & Core Briefs", kt: "02 KT", brand_kit: "03 Logo & Brand Guidelines", calendar: "05 Social Media Calendar, Data & Edit Brief", mom: "07 MOM", seo: "08 SEO", pm: "09 Performance Marketing", shoot: "10 Shoot Brief", approval: "11 Content Approval" };
    const ORD = Object.keys(LBL), links = await sel(o, "client_links", [inCl]);
    const brief = cl.map(c => {
      const ls = links.filter(l => l.client === c).sort((a, b) => (ORD.indexOf(a.kind) + 1 || 99) - (ORD.indexOf(b.kind) + 1 || 99));
      return c + (ls.length ? "\n" + ls.map(l => "  • " + (l.label ?? LBL[l.kind] ?? l.kind) + ": " + l.url + (l.shared_drive ? "" : "  (personal owner, move to atbuzzexecutions)")).join("\n") : "\n  • No links saved yet");
    }).join("\n\n");
    const n = Math.max(0, ...(await sel(o, "tasks", [["id", "like", "HO-%"]])).map(k => /^HO-(\d+)$/.exec(k.id)?.[1]).filter(Boolean).map(Number)) + 1;
    const tid = "HO-" + String(n).padStart(3, "0");
    await ins(o, "tasks", { id: tid, raised: today, client: "Internal (At Buzz team)", am: p_to, dept: "Social Media", type: "Internal / admin",
      title: `Hand-over from ${p_from}: ${cl.length} brand${cl.length > 1 ? "s" : ""}`,
      brief: "You now handle these brands. For each one: read the 02 KT folder first, check every Drive link opens for you, introduce yourself to the client, and review open tasks.\n\n" + brief + `\n\nIf any folder has a personal owner, ask Operations to move it to atbuzzexecutions before ${p_from}'s Google account is closed.`,
      raised_by: x.name, owner: p_to, due: new Date(Date.parse(today + "T00:00:00Z") + 2 * 864e5).toISOString().slice(0, 10), priority: "P1 - today", status: "Requested", revision: 0,
      log: [{ at: utc, by: x.name, text: `handed over ${cl.length} brands from ${p_from}` }] });
    return { clients: cl, am: n_cl, backup: n_bk, coam: n_co, tasks: owned.length, posts: n_p, task_id: tid };
  },
  async client_forms_for_portal(x, { p_client = null }) {
    const c = await portalClientFor(x, p_client);
    if (c == null) return [];
    return (await sel(owner(x), "client_forms", [eq("client", c)], { order: [["kind", true]] })).map(f => ({ kind: f.kind, status: f.status, client_answers: f.client_answers, client_submitted_at: f.client_submitted_at }));
  },
  async client_portal(x, { p_client = null }) {
    const c = await portalClientFor(x, p_client);
    if (c == null) raise("You do not have access to this client portal");
    const o = owner(x), cl = await one(o, "clients", [eq("name", c)]);
    if (!cl) raise("Client not found");
    if (x.role === "client" && !cl.portal_on) raise("Your portal is not switched on yet. Please contact your Account Manager.");
    const today = dayIn("UTC"), [Y, M] = today.split("-").map(Number);
    const ws = new Date(Date.UTC(Y, M - 3, 1)).toISOString().slice(0, 10);
    const monthsAgo = n => { const d = new Date(Date.parse(today + "T00:00:00Z")); d.setUTCMonth(d.getUTCMonth() - n); return d.toISOString().slice(0, 7); };
    const recent = k => k.status !== "Done" || (k.done_on != null && k.done_on >= ws);
    const byDue = (a, b) => a.due == null ? 1 : b.due == null ? -1 : String(a.due).localeCompare(String(b.due));
    const tasks = (cl.portal_work || cl.portal_shoots || cl.portal_creators) ? (await sel(o, "tasks", [eq("client", c), eq("client_hidden", false)])).filter(recent).sort(byDue) : [];
    const sh = k => k.shoot || {};
    const links = cl.portal_creators ? (await sel(o, "client_links", [eq("client", c), ["kind", "in", ["influencer", "models"]]])).filter(l => l.url != null).sort((a, b) => a.kind.localeCompare(b.kind) || String(a.label ?? "").localeCompare(String(b.label ?? ""))) : [];
    const mou = cl.portal_mou && (x.role === "client" || x.seeBills) ? await one(o, "client_mous", [eq("client", c)]) : null;
    return {
      client: cl.name, am: cl.am, note: cl.portal_note, portal_on: cl.portal_on, me: x.name,
      mou: mou ? { url: mou.url, extra_url: mou.extra_url, signed_on: mou.signed_on } : null,
      scope: cl.scope,
      show: { mou: cl.portal_mou, work: cl.portal_work, calendar: cl.portal_calendar, reports: cl.portal_reports, ads: cl.portal_ads, bills: cl.portal_bills, shoots: cl.portal_shoots, creators: cl.portal_creators },
      tasks: cl.portal_work ? tasks.map(k => ({ id: k.id, title: k.title, type: k.type, dept: k.dept, status: k.status, due: k.due, done_on: k.done_on, post_date: k.post_date, revision: k.revision, platform: k.platform, size: k.size, post_id: k.post_id,
        output: ["Client approval", "Done"].includes(k.status) ? k.output : null, client_notes: (k.log || []).filter(l => l?.client === "1") })) : [],
      posts: cl.portal_calendar ? (await sel(o, "posts", [eq("client", c), ["date", "gte", ws]], { order: [["date", true], ["post_time", true, false]] })).map(p => ({
        id: p.id, date: p.date, platform: p.platform, format: p.format, pillar: p.pillar, caption: p.caption, status: p.status, client_feedback: p.client_feedback, time: p.post_time,
        url: p.status === "Published" ? p.url : null, posted_at: p.posted_at, media: ["Client approval", "Scheduled", "Published"].includes(p.status) ? p.media : null })) : [],
      reports: cl.portal_reports ? (await sel(o, "reports", [eq("client", c), ["month", "gte", monthsAgo(6)]], { order: [["month", false]] })).map(r => ({
        month: r.month, followers: r.followers, er: r.er, kw: r.kw, sessions: r.sessions, notes: r.notes, social_link: r.social_link, seo_link: r.seo_link,
        ads_link: cl.portal_ads ? r.ads_link : null, spend: cl.portal_ads ? r.spend : null, results: cl.portal_ads ? r.results : null, revenue: cl.portal_ads ? r.revenue : null })) : [],
      bills: cl.portal_bills && (["client", "ceo", "finance"].includes(x.role) || x.opsManager) ? (await sel(o, "bills", [eq("client", c), ["month", "gte", monthsAgo(12)]], { order: [["month", false]] })).map(b => ({
        month: b.month, pi_no: b.pi_no, amount: b.amount, pi_link: b.pi_link, invoice_no: b.invoice_no, invoice_link: b.invoice_link, status: b.status, paid_on: b.paid_on })) : [],
      /* the brand's own shoots: no remarks, comments, MOU/budget, approvals or crew */
      shoots: cl.portal_shoots ? tasks.filter(k => k.type === "Shoot" || k.dept === "Production").map(k => ({ id: k.id, title: k.title, due: k.due, status: k.status, done_on: k.done_on,
        kind: sh(k).kind ?? null, location: sh(k).location ?? null, call_time: sh(k).callTime ?? null, deliverables: sh(k).deliverables ?? null, moodboard: sh(k).moodboard ?? null,
        confirmed: sh(k).ackBy != null, shot_on: sh(k).shotOn ?? null, raw: k.status === "Done" ? k.raw ?? k.output ?? null : null })) : [],
      creators: cl.portal_creators ? { links: links.map(l => ({ kind: l.kind, label: l.label, url: l.url })), tasks: tasks.filter(k => k.dept === "Influencer Marketing").map(k => ({ id: k.id, title: k.title, status: k.status, due: k.due, done_on: k.done_on })) } : { links: [], tasks: [] },
    };
  },
  async daily_digest(x, { p_day = null }) {
    if (!x.service && x.role !== "ceo") raise("Only the CEO can see the daily digest");
    const o = owner(x), d = p_day || dayIn("Asia/Kolkata"), ist = v => v ? stampIn("Asia/Kolkata", new Date(v)) : null, hm = v => ist(v)?.slice(11) ?? null;
    const [tasks, posts, outs, att, wd, wu, leaves, offices] = await Promise.all(["tasks", "posts", "output_updates", "official_attendance", "workdays", "work_updates", "leaves", "offices"].map(tb => sel(o, tb)));
    const works = off => { const dow = new Date(d + "T00:00:00Z").getUTCDay(); if (dow === 0) return false; if (dow !== 6) return true; const of = offices.find(z => z.name === off); if (!of) return true;
      return of.sat_rule === "none" ? false : of.sat_rule === "all" ? true : of.sat_anchor == null || Math.trunc((Date.parse(d) - Date.parse(of.sat_anchor)) / (7 * 864e5)) % 2 === 0; };
    const rows = [];
    for (const p of x.people.filter(p => p.active !== false && !["client", "ceo"].includes(p.role ?? ""))) {
      const mine = tasks.filter(k => k.owner === p.name), done = mine.filter(k => k.done_on === d).sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
      const done_t = done.slice(0, 3).map(k => ((k.client != null ? k.client + ": " : "") + k.title).slice(0, 45)).join("; ");
      const moved = tasks.filter(k => (k.log || []).some(e => e?.by === p.name && String(e.at ?? "").slice(0, 10) === d) && (k.done_on ?? "1900-01-01") !== d).length;
      const raised = tasks.filter(k => k.raised_by === p.name && k.raised === d && (k.owner ?? "") !== p.name).length;
      const open = mine.filter(k => k.status !== "Done"), over = open.filter(k => k.due != null && k.due < d).length;
      const postsN = posts.filter(q => q.posted_by === p.name && q.posted_at === d).length;
      const linksN = outs.filter(q => q.person === p.name && ist(q.updated_at)?.slice(0, 10) === d).length;
      const a = att.find(q => q.person === p.name && q.day === d), w = wd.find(q => q.person === p.name && q.day === d);
      const punch = a && a.first_in ? hm(a.first_in) + "–" + (hm(a.last_out) ?? "?") : null;
      const hq = w && w.start_at ? hm(w.start_at) + "–" + (hm(w.end_at ?? w.last_seen_at) ?? "?") : null;
      const saidAll = wu.filter(q => q.person === p.name && q.day === d).sort((m, n) => String(m.at).localeCompare(String(n.at))).map(q => t(q.other)).filter(Boolean).join(" / ");
      const said = saidAll ? saidAll.slice(0, 110) : null, summary = t(w?.summary);
      const onLeave = leaves.some(l => l.person === p.name && l.from_date <= d && d <= l.to_date);
      const act = done.length + moved + raised + postsN + linksN, quiet = act === 0 && said == null && !summary;
      if (!((p.daily_log !== false && works(p.office)) || onLeave || act > 0 || said != null || summary)) continue;
      const line = onLeave ? "On leave" : [
        done.length && `✅ ${done.length} done (${done_t}${done.length > 3 ? " …" : ""})`, moved && `➡️ ${moved} moved forward`, raised && `📤 ${raised} raised`,
        postsN && `📣 ${postsN} post${postsN > 1 ? "s" : ""} live`, linksN && "🔗 output links added", `📋 ${open.length} open${over ? ` (${over} overdue)` : ""}`,
        (punch ?? hq) && "⏱ " + (punch ?? hq), (summary || said) && `📝 "${(summary || said).slice(0, 110)}"`].filter(Boolean).join(" · ");
      rows.push({ person: p.name, dept: p.dept, office: p.office, manager: p.reports_to, line, flag: onLeave ? "leave" : quiet ? "quiet" : over ? "overdue" : "ok", _o: onLeave ? 3 : quiet ? 2 : 1 });
    }
    return rows.sort((a, b) => a._o - b._o || String(a.dept ?? "").localeCompare(String(b.dept ?? "")) || a.person.localeCompare(b.person)).map(({ _o, ...r }) => r);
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
