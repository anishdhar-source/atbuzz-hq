/* The old database's own rules on values: unique keys, linked rows deleted together, and CHECK rules. */
import { DbError } from "./errors.js";

/* Unique keys besides the primary key. Rows where the key is empty don't count, as in Postgres. */
export const UNIQUE = {
  workdays: [["person", "day"]], chat_rooms: [["dm_key"]], kra_reviews: [["kra_id", "half", "layer"]], reports: [["month", "client"]],
  tasks: [["post_id"]], client_forms: [["client", "kind"]], delivery_checks: [["month", "client"]], people: [["name"], ["email"]],
  output_updates: [["kind", "client", "person", "period_start"]],
};
/* Deleting the row on the left deletes these rows too (ON DELETE CASCADE). */
export const CASCADE = {
  kras: [["kra_reviews", "kra_id", "id"]], chat_rooms: [["chat_members", "room_id", "id"], ["chat_messages", "room_id", "id"]],
  sops: [["sop_acks", "sop_id", "id"]], tasks: [["shoot_comments", "task_id", "id"], ["shoot_costs", "task_id", "id"]],
};
export async function prepare(db) {
  for (const [t, keys] of Object.entries(UNIQUE)) for (const k of keys)
    await db.collection(t).createIndex(Object.fromEntries(k.map(c => [c, 1])), { unique: true, name: "u_" + k.join("_"), partialFilterExpression: Object.fromEntries(k.map(c => [c, { $exists: true, $type: ["string", "number", "bool", "date"] }])) });
}

const MEDIA = /data:(image|video|audio|application)\//i, MEDIA64 = /data:(image|video|audio|application)\/[a-z0-9.+-]+;base64,/i;
const URL_ = /^https?:\/\//i, len = s => (s ?? "").length, bytes = s => Buffer.byteLength(s ?? "", "utf8"), trim = s => (s ?? "").trim();
const oneOf = (...a) => v => a.includes(v);
const validTz = tz => { try { new Intl.DateTimeFormat("en", { timeZone: tz }); return true; } catch { return false; } };
const isoDow = d => ((new Date(d + "T00:00:00Z").getUTCDay() + 6) % 7) + 1;
/* [description, rule]. null values pass a check, as in Postgres (a CHECK that is NULL is not a failure). */
const C = {
  kra_reviews: [["rating", r => r.rating == null || (r.rating >= 1 && r.rating <= 5)], ["half", r => r.half == null || [1, 2].includes(r.half)], ["layer", r => r.layer == null || ["self", "manager", "hr", "ceo"].includes(r.layer)]],
  notes: [["body", r => !MEDIA.test(r.body ?? "") && bytes(r.body) < 100000], ["shared_with", r => (r.shared_with || []).length <= 60], ["title", r => len(r.title) <= 160]],
  tasks: [["status", r => oneOf("Requested", "In progress", "Internal review", "Client approval", "Done", "Blocked", "On hold")(r.status)], ["media", r => !MEDIA64.test([r.brief, r.ref, r.output, r.remarks, r.feedback].filter(v => v != null).join(" "))]],
  reports: [["links", r => ["ads_link", "seo_link", "social_link"].every(k => !MEDIA.test(r[k] ?? "") && (r[k] == null || URL_.test(r[k])))]],
  client_fees: [["monthly_fee", r => r.monthly_fee == null || r.monthly_fee >= 0]],
  people: [["role", r => oneOf("ceo", "ops", "manager", "employee", "client", "hr", "finance")(r.role)], ["timezone", r => r.timezone == null || validTz(r.timezone)]],
  leaves: [["dates", r => r.to_date == null || r.from_date == null || r.to_date >= r.from_date]],
  client_forms: [["kind", r => oneOf("onboarding", "offboarding")(r.kind)], ["status", r => oneOf("Open", "Completed")(r.status)], ["size", r => bytes(JSON.stringify(r.answers)) < 60000 && bytes(JSON.stringify(r.client_answers)) < 60000], ["media", r => !MEDIA.test(JSON.stringify(r.answers)) && !MEDIA.test(JSON.stringify(r.client_answers))]],
  leads: [["stage", r => oneOf("New lead", "Pitch / meeting", "Proposal sent", "Negotiation", "Won", "Lost")(r.stage)]],
  kras: [["rating", r => r.rating == null || (r.rating >= 1 && r.rating <= 5)]],
  chat_rooms: [["kind", r => oneOf("dm", "group")(r.kind)]],
  chat_messages: [["body", r => len(r.body) >= 1 && len(r.body) <= 4000 && !MEDIA64.test(r.body)]],
  posts: [["media", r => !MEDIA64.test([r.media, r.url, r.caption].filter(v => v != null).join(" "))], ["post_time", r => r.post_time == null || /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(r.post_time)], ["detected_by", r => r.detected_by == null || oneOf("auto", "manual")(r.detected_by)]],
  bills: [["links", r => !MEDIA.test(r.pi_link ?? "") && !MEDIA.test(r.invoice_link ?? "")], ["status", r => oneOf("Unpaid", "Partial", "Paid")(r.status)], ["amounts", r => (r.paid_amount ?? 0) >= 0 && (r.tds ?? 0) >= 0]],
  client_links: [["url", r => URL_.test(r.url) && !MEDIA.test(r.url)]],
  client_team: [["role", r => oneOf("am", "designer", "video", "pm", "seo", "web", "inf", "prod")(r.role)]],
  offices: [["day_start", r => /^[0-2][0-9]:[0-5][0-9]$/.test(r.day_start)], ["grace_min", r => r.grace_min >= 0 && r.grace_min <= 180], ["timezone", r => validTz(r.timezone)], ["sat_rule", r => oneOf("all", "none", "alternate")(r.sat_rule)], ["sat_anchor", r => r.sat_anchor == null || isoDow(r.sat_anchor) === 6]],
  work_updates: [["size", r => bytes(JSON.stringify(r.items)) < 20000 && bytes(r.other) < 4000]],
  sops: [["kind", r => oneOf("sop", "policy")(r.kind)], ["title", r => trim(r.title).length >= 3 && trim(r.title).length <= 120], ["body", r => bytes(r.body) < 60000 && !MEDIA.test(r.body ?? "")], ["status", r => oneOf("Draft", "Approved", "Archived")(r.status)]],
  calendar_blocks: [["title", r => trim(r.title).length >= 1 && trim(r.title).length <= 140], ["kind", r => oneOf("meeting", "client", "focus", "shoot", "travel", "leave", "busy")(r.kind)],
    ["times", r => { const a = Date.parse(r.starts_at), b = Date.parse(r.ends_at); return b > a && b - a <= 14 * 864e5; }], ["link", r => r.link == null || URL_.test(r.link)],
    ["notes", r => bytes(r.notes) < 4000 && !MEDIA.test(r.notes ?? "")], ["attendees", r => (r.attendees || []).length <= 40]],
  posting_slots: [["size", r => (r.times || []).length <= 8 && (r.days || []).length <= 7 && bytes(r.note) < 500]],
  clients: [["cycle_day", r => r.cycle_day >= 1 && r.cycle_day <= 28], ["billing", r => (r.billing_from == null || /^\d{4}-\d{2}$/.test(r.billing_from)) && (r.billing_until == null || /^\d{4}-\d{2}$/.test(r.billing_until)) && (r.billing_from == null || r.billing_until == null || r.billing_until >= r.billing_from)]],
  client_feedback: [["about_kind", r => oneOf("general", "post", "task", "report")(r.about_kind)], ["body", r => trim(r.body).length >= 2 && trim(r.body).length <= 3000 && !MEDIA.test(r.body) && !MEDIA.test(r.reply ?? "")], ["status", r => oneOf("Open", "Answered", "Closed")(r.status)]],
  brand_socials: [["platform", r => oneOf("Instagram", "Facebook", "YouTube")(r.platform)], ["account_id", r => len(r.account_id) >= 2 && len(r.account_id) <= 80]],
  vault_meta: [["id", r => r.id === "main"]],
  vault_items: [["kind", r => oneOf("password", "link")(r.kind)], ["title", r => trim(r.title).length >= 1 && trim(r.title).length <= 120], ["enc_ct", r => len(r.enc_ct) < 20000]],
  vault_log: [["action", r => oneOf("viewed", "copied", "opened", "created", "edited", "deleted", "granted", "removed", "key set")(r.action)]],
  client_mous: [["url", r => /^https?:\/\/\S+\.\S+/i.test(r.url)], ["extra_url", r => r.extra_url == null || /^https?:\/\/\S+\.\S+/i.test(r.extra_url)]],
  designer_drive: [["url", r => /^https:\/\/drive\.google\.com\//i.test(r.url)], ["kind", r => oneOf("root", "month", "day")(r.kind)]],
  output_updates: [["kind", r => oneOf("am_weekly", "designer_fortnight")(r.kind)], ["url", r => /^https:\/\//i.test(r.url)], ["more_links", r => len(r.more_links) <= 4000], ["note", r => len(r.note) <= 2000], ["period", r => r.period_end >= r.period_start], ["client", r => r.kind !== "am_weekly" || r.client !== ""]],
  task_history: [["action", r => oneOf("add", "edit", "delete", "status", "assign", "reassign", "unassign")(r.action)]],
  todos: [["text", r => trim(r.text).length >= 1 && trim(r.text).length <= 300 && !MEDIA.test(r.text)]],
  shoot_comments: [["body", r => trim(r.body).length >= 1 && trim(r.body).length <= 2000 && !MEDIA.test(r.body)]],
  shoot_costs: [["amounts", r => ["models", "location", "props", "travel", "other"].every(k => r[k] >= 0)], ["note", r => len(r.note) <= 1000], ["receipt", r => r.receipt == null || /^https:\/\//i.test(r.receipt)]],
};
export function checkRow(table, row) {
  for (const [name, ok] of C[table] || []) if (!ok(row)) throw new DbError(`new row for relation "${table}" violates check constraint "${table}_${name}_check"`, "23514", 400);
}
