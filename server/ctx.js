/* Who is asking. These are the JavaScript versions of the old database helpers
   (my_name, my_role, my_clients, my_tree, involved_clients ...), worked out once per request. */
const OPS_MGR = /^\s*operations manager/i, PROD_COORD = /^\s*production coordinator\s*$/i;
const MAP_COLS = ["am", "designer", "designer2", "pm", "seo", "web", "inf", "prod", "backup_am", "direct_lead", "direct_poc"];

export async function makeCtx(db, email) {
  const C = t => db.collection(t);
  const people = await C("people").find({}).toArray();
  const e = String(email || "").trim().toLowerCase();
  const me = e ? people.find(p => p.active !== false && p.email && p.email.toLowerCase() === e) || null : null;
  const name = me?.name ?? null, role = me?.role ?? null, dept = me?.dept ?? null;
  const memo = new Map(), once = (k, f) => { if (!memo.has(k)) memo.set(k, f()); return memo.get(k); };
  const clients = () => once("clients", () => C("clients").find({}).toArray());
  const team = () => once("team", () => C("client_team").find({}).toArray());
  const byId = (t, id) => once(t + ":" + id, () => C(t).findOne({ _id: String(id) }));

  const x = {
    db, me, name, role, dept, email: e, people, flags: {},
    staff: !!name && role !== "client",
    admin: role === "ceo" || role === "ops",
    client: role === "client" ? me.client ?? null : null,
    office: me?.office ?? null,
    coordinator: !!me && role !== "client" && me.desk === "Design",
    prodCoordinator: !!me && role !== "client" && PROD_COORD.test(me.position || ""),
    opsManager: !!me && role === "ops" && OPS_MGR.test(me.position || ""),
    person: n => people.find(p => p.name === n) || null,
    clients, team, byId,
  };
  x.bd = x.staff && (x.admin || dept === "Business Development");
  x.seeBills = x.staff && (role === "ceo" || role === "finance" || x.opsManager);
  x.seeRevenue = x.seeBills;
  x.editBills = x.staff && role === "ceo";
  x.editShootCost = x.staff && (role === "ceo" || x.opsManager);
  x.editSops = role === "ceo" || role === "hr";
  x.manageVault = x.staff && (role === "ceo" || (role === "ops" && ["Operations", "Tech"].includes(dept)));

  /* my_clients: brands I am Account Manager (or backup / direct lead) for */
  x.myClients = () => once("myClients", async () => {
    if (!name) return [];
    const s = new Set((await clients()).filter(c => c.am === name || c.backup_am === name || (c.direct_dept != null && (c.direct_lead === name || c.direct_poc === name))).map(c => c.name));
    (await team()).filter(t => t.person === name && t.role === "am").forEach(t => s.add(t.client));
    return [...s];
  });
  /* mapped_clients: any brand I am on, in any role */
  x.mappedClients = () => once("mapped", async () => {
    if (!name) return [];
    const s = new Set((await clients()).filter(c => MAP_COLS.some(k => c[k] === name)).map(c => c.name));
    (await team()).filter(t => t.person === name).forEach(t => s.add(t.client));
    return [...s];
  });
  /* involved_clients: mapped brands plus brands of tasks I own or raised */
  x.involvedClients = () => once("involved", async () => {
    if (!name) return [];
    const s = new Set(await x.mappedClients());
    (await C("tasks").find({ $or: [{ owner: name }, { raised_by: name }], client: { $ne: null } }, { projection: { client: 1 } }).toArray()).forEach(t => s.add(t.client));
    return [...s];
  });
  /* my_tree: me and everyone who reports to me, at any depth */
  x.tree = once("tree", () => {
    if (!name) return [];
    const out = new Set([name]); let grew = true;
    while (grew) { grew = false; for (const p of people) if (p.reports_to && out.has(p.reports_to) && !out.has(p.name)) { out.add(p.name); grew = true; } }
    return [...out];
  });
  x.inTree = n => x.tree.includes(n);
  /* coord_sees: the design coordinator sees work for brands (or people) in their office */
  x.coordSees = async (client, owner) => {
    if (!x.coordinator) return false;
    const c = client != null ? (await clients()).find(k => k.name === client) : null;
    const office = c?.office ?? x.person(owner)?.office ?? x.office;
    return office === x.office;
  };
  x.inRoom = room => once("room:" + room, async () => x.staff && !!(await C("chat_members").findOne({ room_id: room, person: name })));
  x.onTeam = async (client, person, r) => {
    if ((await team()).some(t => t.client === client && t.person === person && t.role === r)) return true;
    const c = (await clients()).find(k => k.name === client); if (!c) return false;
    const col = { am: "am", pm: "pm", seo: "seo", web: "web", inf: "inf", prod: "prod", designer: "designer" }[r];
    return (col && c[col] === person) || (r === "am" && c.backup_am === person);
  };
  x.canSetKra = p => {
    const t = x.person(p);
    return x.staff && !!t && t.active !== false && !["ceo", "client"].includes(t.role) && !["HR", "Finance", "Business Development", "Leadership", "Founder's Office", "Client"].includes(t.dept || "")
      && (role === "ceo" || (role === "hr" && p !== name));
  };
  x.useVault = () => once("vault", async () => x.manageVault || (x.staff && me.active !== false && !!(await C("vault_access").findOne({ person: name }))));
  x.canClientForm = async client => x.staff && (x.admin || (await x.myClients()).includes(client));
  return x;
}
