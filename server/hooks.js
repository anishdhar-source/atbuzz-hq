/* What the old database triggers did, run around each insert / update / delete.
   before(x, table, action, row, old) may change the row or refuse with DbError; after(...) does follow-up work.
   Phase 1 covers the time stamps and chat room times. The guard, history and email triggers come in Phase 1b
   (listed at the bottom so none is forgotten). */
const now = () => new Date().toISOString(), istToday = () => new Date(Date.now() + 5.5 * 36e5).toISOString().slice(0, 10);
const ins = a => a === "insert";

/* BEFORE row triggers (row = the new row, old = the row before; null on insert). */
const before = {
  bills(x, a, n) { n.updated_at = now(); n.updated_by = x.name ?? n.updated_by; if (n.status === "Paid" && n.paid_on == null) n.paid_on = istToday(); if (n.status === "Unpaid") n.paid_on = null; },
  client_fees(x, a, n) { n.updated_by = x.name ?? n.updated_by; n.updated_at = now(); },
  client_mous(x, a, n) { n.added_by = x.name ?? n.added_by; n.updated_at = now(); },
  output_updates(x, a, n) { n.updated_by = x.name; n.updated_at = now(); },
  shoot_costs(x, a, n) { n.updated_by = x.name; n.updated_at = now(); },
  todos(x, a, n, o) { n.updated_at = now(); if (n.done && (ins(a) || !o.done)) n.done_at = now(); if (!n.done) n.done_at = null; },
  client_forms(x, a, n, o) { if (ins(a)) return; n.updated_at = now(); n.updated_by = x.name ?? n.updated_by; if (n.status === "Completed" && o.status !== "Completed") { n.completed_at = now(); n.completed_by = x.name; } if (n.status === "Open") { n.completed_at = null; n.completed_by = null; } },
  client_links(x, a, n) { n.updated_at = now(); n.added_by = n.added_by ?? x.name; },
  leads(x, a, n, o) { if (ins(a)) return; n.updated_at = now(); if (n.stage === "Won" && o.stage !== "Won" && n.won_on == null) n.won_on = istToday(); },
  posts(x, a, n) { if (!ins(a)) n.updated_at = now(); },
  vault_items(x, a, n) { if (ins(a)) { n.created_by = x.name; n.created_at = now(); } n.updated_by = x.name; n.updated_at = now(); },
  vault_meta(x, a, n) { n.set_by = x.name; n.set_at = now(); },
};
/* AFTER row triggers. */
const after = {
  async chat_messages(x, a, n) {
    if (!ins(a)) return;
    await x.db.collection("chat_rooms").updateOne({ _id: n.room_id }, { $set: { last_at: n.created_at } });
    await x.db.collection("chat_members").updateOne({ room_id: n.room_id, person: n.sender }, { $set: { last_read: n.created_at } });
  },
};

export const HOOKS = {
  async before(x, table, action, row, old) { if (row && before[table]) await before[table](x, action, row, old); return row; },
  async after(x, table, action, row, old) { if (after[table]) await after[table](x, action, row, old); },
};

/* Still to port in Phase 1b (old trigger -> what it does):
   bills_notify, delivery_checks_notify, client_feedback_notify, posts_notify, tasks_notify,
   calendar_blocks_notify, tasks_shoot_helpers       -> queue emails (email_outbox)
   clients_guard, people_guard, posts_guard, tasks_guard, reports_guard, kras_guard, notes_guard,
   sops_guard, posting_slots_guard, calendar_blocks_guard, delivery_checks_guard, tasks_shoot_lock,
   *_dummy_view_only, *_dummy_no_insert              -> field-level limits on who may change what
   tasks_aa_unique_id, tasks_auto_assign             -> task ids and default owners
   tasks_zz_history                                  -> task_history rows
   leads_start_onboarding                            -> onboarding form after a lead is won
*/
