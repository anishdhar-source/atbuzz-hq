/* Every access rule from the old database, table by table. A table that is not listed here
   cannot be read or changed from the app at all (email_outbox, handover_log writes, ...).
   Each rule: on = which actions it covers; using = may this existing row be seen / changed / deleted;
   check = may the row look like this after the insert or change (falls back to using, as in Postgres).
   Several rules on one action are OR-ed, exactly like Postgres permissive policies. */
const has = (a, v) => Array.isArray(a) && a.includes(v);
const R = "read", I = "insert", U = "update", D = "delete", ALL = [R, I, U, D];
const rule = (on, using, check) => ({ on: Array.isArray(on) ? on : [on], using, check });

export const POLICIES = {
  app_settings: [rule(ALL, x => x.role === "ceo"), rule(R, x => x.staff)],
  autopost_runs: [rule(R, x => x.staff)],
  bills: [rule(ALL, x => x.editBills), rule(R, x => x.seeBills)],
  brand_socials: [
    rule([I, U, D, R], async (x, r) => x.staff && (x.admin || has(await x.myClients(), r.client))),
    rule(R, async (x, r) => x.staff && has(await x.mappedClients(), r.client)),
  ],
  calendar_blocks: [
    rule(D, (x, r) => x.staff && (r.owner === x.name || x.role === "ceo")),
    rule(I, null, (x, r) => x.staff && r.owner === x.name),
    rule(R, (x, r) => x.staff && (r.owner === x.name || has(r.attendees, x.name) || x.role === "ceo")),
    rule(U, (x, r) => x.staff && (r.owner === x.name || x.role === "ceo")),
  ],
  chat_members: [rule(R, (x, r) => x.inRoom(r.room_id)), rule(U, (x, r) => r.person === x.name)],
  chat_messages: [rule(I, null, async (x, r) => (await x.inRoom(r.room_id)) && r.sender === x.name), rule(R, (x, r) => x.inRoom(r.room_id))],
  chat_rooms: [rule(R, (x, r) => x.inRoom(r.id))],
  client_feedback: [rule(R, async (x, r) => (x.staff && (x.admin || has(await x.myClients(), r.client))) || (x.role === "client" && r.client === x.client))],
  client_fees: [rule(ALL, x => x.seeRevenue && x.role !== "finance"), rule(R, x => x.seeRevenue)],
  client_forms: [rule(ALL, (x, r) => x.canClientForm(r.client))],
  client_links: [
    rule(ALL, async (x, r) => x.staff && (x.admin || has(await x.myClients(), r.client))),
    rule(R, async (x, r) => x.staff && has(await x.mappedClients(), r.client)),
  ],
  client_mous: [rule(ALL, x => x.seeBills && x.role !== "finance"), rule(R, x => x.seeBills)],
  client_team: [rule(ALL, x => x.admin), rule(R, x => x.staff)],
  clients: [
    rule(ALL, x => x.admin), rule(R, x => x.staff),
    rule(U, async (x, r) => ["manager", "ops", "employee"].includes(x.role) && has(await x.myClients(), r.name)),
  ],
  delivery_checks: [rule(ALL, x => x.role === "ceo"), rule(R, x => ["ceo", "finance"].includes(x.role) || (x.role === "ops" && x.dept !== "Tech"))],
  designer_drive: [rule(ALL, x => ["ceo", "ops"].includes(x.role)), rule(R, x => x.staff)],
  handover_log: [rule(R, x => ["ceo", "hr"].includes(x.role))],
  kra_reviews: [rule(R, async (x, r) => { const k = await x.byId("kras", r.kra_id); return !!k && (k.person === x.name || x.canSetKra(k.person) || x.inTree(k.person)); })],
  kras: [
    rule(D, (x, r) => x.canSetKra(r.person)), rule(I, null, (x, r) => x.canSetKra(r.person)),
    rule(R, (x, r) => r.person === x.name || x.canSetKra(r.person) || x.inTree(r.person)),
    rule(U, (x, r) => r.person === x.name || x.canSetKra(r.person)),
  ],
  leads: [
    rule(D, x => x.role === "ceo"), rule(I, null, (x, r) => x.bd && r.created_by === x.name), rule(R, x => x.bd),
    rule(U, (x, r) => x.bd && (x.admin || r.client_name == null), x => x.bd),
  ],
  leaves: [rule(ALL, (x, r) => x.staff && (x.admin || x.coordinator || r.person === x.name)), rule(R, x => x.staff)],
  notes: [
    rule(D, (x, r) => x.staff && r.owner === x.name), rule(I, null, (x, r) => x.staff && r.owner === x.name),
    rule(R, (x, r) => x.staff && (r.owner === x.name || has(r.shared_with, x.name) || r.shared_all === true)),
    rule(U, (x, r) => x.staff && (r.owner === x.name || has(r.shared_with, x.name)), x => x.staff),
  ],
  offices: [rule(ALL, x => x.admin), rule(R, x => x.staff)],
  official_attendance: [rule(R, (x, r) => x.staff && (r.person === x.name || ["ceo", "ops", "hr"].includes(x.role) || x.inTree(r.person)))],
  output_updates: [
    rule(D, (x, r) => r.person === x.name || ["ceo", "ops"].includes(x.role)),
    rule(I, null, (x, r) => x.staff && (r.person === x.name || ["ceo", "ops"].includes(x.role))),
    rule(R, x => x.staff),
    rule(U, (x, r) => r.person === x.name || ["ceo", "ops"].includes(x.role)),
  ],
  people: [
    rule(ALL, x => x.role === "ceo"),
    rule(I, null, (x, r) => x.role === "ops" && r.role === "employee" && r.active === true),
    rule(R, (x, r) => x.staff || (!!r.email && r.email.toLowerCase() === x.email)),
    rule(U, (x, r) => x.role === "ops" && !["ceo", "ops", "client"].includes(r.role)),
  ],
  posting_slots: [rule(ALL, async (x, r) => x.staff && (x.admin || has(await x.myClients(), r.client))), rule(R, x => x.staff)],
  posts: [
    rule(ALL, async (x, r) => x.admin || (x.role === "manager" && has(await x.myClients(), r.client))),
    rule(R, async (x, r) => (x.staff && (["ceo", "ops", "manager", "hr", "finance"].includes(x.role) || r.designer === x.name || x.inTree(r.designer)
      || (await x.coordSees(r.client, r.designer)) || (has(await x.involvedClients(), r.client) && x.dept !== "Production")))
      || (x.staff && String(r.id).startsWith("DUMMY-"))),
    rule(U, async (x, r) => x.staff && (r.designer === x.name || (await x.coordSees(r.client, r.designer)))),
  ],
  presence_pings: [rule(R, x => x.staff)],
  punch_sync_runs: [rule(R, x => ["ceo", "hr", "ops"].includes(x.role))],
  reports: [
    rule(I, null, x => x.admin),
    rule([R, U], async (x, r) => x.admin || has(await x.myClients(), r.client)
      || (x.dept === "Performance Marketing" && (await x.onTeam(r.client, x.name, "pm"))) || (x.dept === "SEO" && (await x.onTeam(r.client, x.name, "seo")))),
    rule(R, x => x.role === "finance"),
  ],
  shoot_comments: [
    rule(I, null, async (x, r) => { if (!x.staff || r.by_name !== x.name) return false; const t = await x.byId("tasks", r.task_id); return !!t && (t.type === "Shoot" || t.dept === "Production"); }),
    rule(R, x => x.staff),
  ],
  shoot_costs: [
    rule([U, D], x => x.editShootCost),
    rule(I, null, async (x, r) => x.editShootCost && (await x.byId("tasks", r.task_id))?.type === "Shoot"),
    rule(R, x => x.seeBills),
  ],
  sop_acks: [
    rule(I, null, async (x, r) => { if (!x.staff || r.person !== x.name) return false; const s = await x.byId("sops", r.sop_id); return !!s && s.status === "Approved" && s.version === r.version; }),
    rule(R, (x, r) => x.staff && (r.person === x.name || x.editSops)),
  ],
  sops: [rule(ALL, x => x.editSops), rule(R, (x, r) => x.staff && (r.status === "Approved" || x.editSops))],
  task_history: [rule(R, async (x, r) => x.staff && (["ceo", "ops", "manager", "hr"].includes(x.role)
    || (await canSeeTask(x, r.task_id))
    || (["assign", "reassign", "unassign"].includes(r.action) && (r.old_value === x.name || r.new_value === x.name))))],
  tasks: [
    rule(D, async (x, r) => x.staff && (x.admin || r.raised_by === x.name || (x.role === "manager" && (r.am === x.name || has(await x.myClients(), r.client) || x.inTree(r.owner))))),
    rule(I, null, (x, r) => x.staff && r.raised_by === x.name),
    rule(R, (x, r) => taskRead(x, r)),
    rule(U, async (x, r) => x.staff && (x.admin
      || (x.role === "manager" && (r.am === x.name || r.raised_by === x.name || has(await x.myClients(), r.client) || x.inTree(r.owner)))
      || r.owner === x.name || r.raised_by === x.name
      || (["Design", "Video Editing"].includes(r.dept) && (await x.coordSees(r.client, r.owner)))
      || ((x.prodCoordinator || (x.dept || "") === "Production") && (r.dept === "Production" || r.type === "Shoot")))),
  ],
  todos: [
    rule(D, (x, r) => r.person === x.name), rule(I, null, (x, r) => x.staff && r.person === x.name),
    rule(R, (x, r) => x.staff && (r.person === x.name || x.role === "ceo" || (["Operations", "Tech"].includes(x.dept) && x.me?.active !== false) || x.inTree(r.person))),
    rule(U, (x, r) => r.person === x.name),
  ],
  vault_access: [rule(ALL, x => x.manageVault), rule(R, x => x.useVault())],
  vault_items: [rule(D, x => x.manageVault), rule([I, R, U], x => x.useVault())],
  vault_log: [rule(I, null, async (x, r) => (await x.useVault()) && r.person === x.name), rule(R, x => x.manageVault)],
  vault_meta: [rule(I, null, x => x.manageVault), rule(R, x => x.useVault())],
  work_updates: [rule(R, (x, r) => x.staff && (r.person === x.name || x.admin || x.role === "hr" || x.inTree(r.person)))],
  workdays: [
    rule(R, (x, r) => x.staff && (r.person === x.name || ["ceo", "ops", "hr"].includes(x.role) || x.inTree(r.person))),
    rule(U, x => ["ceo", "hr"].includes(x.role)),
  ],
};

/* tasks_read, kept as one function because task_history also uses it ("can I see that task?"). */
export async function taskRead(x, r) {
  if (!x.staff) return false;
  if (["ceo", "ops", "manager", "hr", "finance"].includes(x.role) || r.owner === x.name || r.raised_by === x.name || x.inTree(r.owner)) return true;
  if (["Design", "Video Editing"].includes(r.dept) && (await x.coordSees(r.client, r.owner))) return true;
  if (has(await x.involvedClients(), r.client) && (x.dept !== "Production" || r.dept === "Production")) return true;
  if (String(r.id).startsWith("DUMMY-")) return true;
  return r.dept === "Production" || r.type === "Shoot";
}

/* "EXISTS (select from tasks ...)" in the old rules was itself limited by the tasks rule. */
async function canSeeTask(x, id) { const t = await x.byId("tasks", id); return !!t && taskRead(x, t); }

/* May this person do this action on this row? phase: "using" (the row as it is) or "check" (the row as it will be). */
export async function allowed(x, table, action, row, phase = "using") {
  /* Server actions run as the database owner (SECURITY DEFINER): access rules are skipped, triggers still run. */
  if (x.sys) return true;
  const list = (POLICIES[table] || []).filter(p => p.on.includes(action));
  for (const p of list) {
    const f = phase === "check" ? (p.check || p.using) : p.using;
    if (f && (await f(x, row))) return true;
  }
  return false;
}
export const ACTIONS = { R, I, U, D };
