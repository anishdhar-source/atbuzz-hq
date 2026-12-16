/* Emails and scheduled jobs (were the Supabase edge functions send-emails, daily-digest, check-posts, sync-punches,
   email-report and the database schedules). Keys come from Hostinger's environment variables, never from this repo.
   Every job runs "as the owner" (like the old service key): access rules are skipped, triggers still run. */
import { makeCtx } from "./ctx.js";
import { runQuery } from "./rest.js";
import { RPC, owner, sel, upd, ins, del } from "./rpc.js";
import { queueEmail } from "./hooks.js";
import { matchPosts } from "./match.js";

export class FnError extends Error { constructor(status, body) { super(body.error || "error"); this.status = status; this.body = body; } }
const no = (status, error) => { throw new FnError(status, { error }); };
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const dayOf = ms => iso(ms).slice(0, 10);
const appOf = cfg => cfg.appUrl || "https://anishdhar-source.github.io/atbuzz-hq/";
const eq = (c, v) => [c, "eq", v];

/* Settings from the environment (server.js passes process.env). */
export const jobsConfig = env => ({
  resendKey: env.RESEND_API_KEY || "", from: env.REPORT_FROM_EMAIL || "", digestFrom: env.DIGEST_FROM_EMAIL || "", digestTo: env.DIGEST_TO || "",
  appUrl: env.APP_URL || "", metaToken: env.META_TOKEN || "", youtubeKey: env.YOUTUBE_API_KEY || "",
  peopleKey: env.PEOPLE_KEY || "", peopleUrl: env.PEOPLE_URL || "https://vqulrucfatgbfqirkmwf.supabase.co",
  peoplePublicKey: env.PEOPLE_PUBLIC_KEY || "sb_publishable_9lZzAiUW_67brwNbQh8o7w_2hP8q-Vi",
  cronSecret: env.CRON_SECRET || "", schedule: String(env.JOBS || "").toLowerCase() === "on",
});

/* The server itself, acting like the old service key. */
export const service = async db => owner({ ...(await makeCtx(db, null)), service: true });

async function resend(cfg, msg) {
  const f = cfg.fetch || fetch;
  const r = await f("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${cfg.resendKey}`, "Content-Type": "application/json" }, body: JSON.stringify(msg), signal: AbortSignal.timeout(20000) });
  return r.ok ? { ok: true } : { ok: false, text: (await r.text()).slice(0, 300) };
}

/* ---------- send-emails: the queued notification emails, one bundle per person ---------- */
const LABEL = {
  task_assigned: "New task", changes_asked: "Changes asked", client_response: "Client response", client_approval: "Waiting for your approval",
  meeting_invite: "Meeting", bill_request: "Raise the bill", post_missing: "Post not found live", client_feedback: "Client feedback", feedback_reply: "Reply from your team", bill_ready: "Invoice",
};
const ACCOUNT = ["signin_link", "password_reset"];
const shell = (inner, foot = "") => `<div style="font-family:Arial,Helvetica,sans-serif;color:#14251c;max-width:600px;margin:0 auto;padding:20px">
  <div style="border-bottom:3px solid #0e7a43;padding-bottom:8px;margin-bottom:6px"><b style="font-size:18px">At Buzz HQ</b></div>${inner}
  ${foot ? `<p style="color:#5d7065;font-size:12px">${foot}</p>` : ""}</div>`;
const button = (href, text) => `<p style="margin:20px 0"><a href="${esc(href)}" style="background:#0e7a43;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">${esc(text)}</a></p>`;
const firstName = n => esc(String(n || "").split(" (")[0].split(" ")[0]);

/* accountOnly: just the sign-in and password emails (those always go, so people can get into the new server while it is being tested). */
export async function sendEmails(db, cfg, { accountOnly = false } = {}) {
  if (!cfg.resendKey || !cfg.from) return { skipped: "Email isn't set up yet (RESEND_API_KEY / REPORT_FROM_EMAIL)" };
  const C = db.collection("email_outbox"), dayAgo = iso(Date.now() - 864e5);
  /* anything older than a day is stale: drop it instead of sending */
  await C.updateMany({ sent_at: null, created_at: { $lt: dayAgo } }, { $set: { sent_at: iso(), last_error: "expired, not sent" } });
  const rows = await C.find({ sent_at: null, attempts: { $lt: 5 }, created_at: { $gte: dayAgo }, ...(accountOnly ? { kind: { $in: ACCOUNT } } : {}) }).sort({ created_at: 1, id: 1 }).limit(300).toArray();
  /* sign-in / reset emails go one by one; everything else is bundled per person */
  const batches = [], byTo = new Map();
  for (const r of rows) {
    if (ACCOUNT.includes(r.kind)) { batches.push([r]); continue; }
    if (!byTo.has(r.to_email)) { byTo.set(r.to_email, []); batches.push(byTo.get(r.to_email)); }
    byTo.get(r.to_email).push(r);
  }
  const app = appOf(cfg);
  let sent = 0, failed = 0;
  for (const items of batches) {
    const first = items[0], to = first.to_email;
    let subject, html;
    if (ACCOUNT.includes(first.kind)) {
      subject = first.subject;
      html = shell(`<p style="margin:12px 0 4px">Hi ${firstName(first.to_name)},</p><p style="font-size:14px;color:#41544a">${esc(first.body)}</p>${button(first.link, first.kind === "signin_link" ? "Sign in to At Buzz HQ" : "Set your password")}`,
        "If you didn't ask for this, you can ignore this email. The link works once.");
    } else {
      subject = items.length === 1 ? first.subject : `${items.length} updates from At Buzz HQ`;
      const list = items.map(r => `<tr><td style="padding:10px 0;border-bottom:1px solid #e2ebe5">
        <div style="font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#0e7a43">${esc(LABEL[r.kind] || "Update")}</div>
        <div style="font-size:15px;font-weight:600;margin:2px 0">${esc(r.subject)}</div>
        ${r.body ? `<div style="font-size:13.5px;color:#41544a">${esc(r.body)}</div>` : ""}</td></tr>`).join("");
      html = shell(`<p style="margin:12px 0 4px">Hi ${firstName(first.to_name)},</p><table style="width:100%;border-collapse:collapse">${list}</table>${button(app, "Open At Buzz HQ")}`,
        "You can choose which emails you get under your name in HQ → Email notifications.");
    }
    const r = await resend(cfg, { from: cfg.from, to: [to], subject, html });
    const ids = items.map(x => x.id);
    if (r.ok) { sent++; await C.updateMany({ id: { $in: ids } }, { $set: { sent_at: iso() } }); }
    else { failed++; await C.updateMany({ id: { $in: ids } }, { $inc: { attempts: 1 }, $set: { last_error: r.text } }); }
  }
  /* keep the queue small: drop sent emails older than 30 days */
  await C.deleteMany({ created_at: { $lt: iso(Date.now() - 30 * 864e5) }, sent_at: { $ne: null } });
  return { people: batches.length, sent, failed };
}

/* ---------- daily-digest: the CEO's one-liners email ---------- */
const istToday = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const addDays = (d, n) => { const x = new Date(d + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
export const prevWorkday = () => { const t = istToday(); return addDays(t, new Date(t + "T00:00:00Z").getUTCDay() === 1 ? -2 : -1); };
const nice = d => new Date(d + "T00:00:00Z").toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });

/* x: the signed-in person (the CEO), or null for the schedule */
export async function dailyDigest(db, cfg, x, body = {}) {
  let day = prevWorkday();
  if (x) {
    if (x.role !== "ceo") no(403, "Only the CEO can send this");
    if (typeof body.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.day)) day = body.day;
  }
  if (!cfg.resendKey) return { skipped: "Email isn't switched on yet: add RESEND_API_KEY in Hostinger's environment variables." };
  if (!cfg.digestTo) no(500, "No recipient set (DIGEST_TO in Hostinger's environment variables)");
  const from = cfg.digestFrom || cfg.from || "At Buzz HQ <onboarding@resend.dev>";
  const R = await RPC.daily_digest(await service(db), { p_day: day });
  const worked = R.filter(r => r.flag === "ok" || r.flag === "overdue"), quiet = R.filter(r => r.flag === "quiet"), leave = R.filter(r => r.flag === "leave");
  const line = r => `<tr><td style="padding:7px 0;border-bottom:1px solid #e2ebe5;font-size:13.5px;line-height:1.45"><b style="color:${r.flag === "quiet" ? "#b42318" : "#14251c"}">${esc(r.person)}</b> <span style="color:#7a8b81;font-size:12px">${esc(r.dept || "")}</span><br>${esc(r.line)}</td></tr>`;
  const block = (title, list) => list.length ? `<div style="margin:18px 0 4px;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#5d7065">${esc(title)} (${list.length})</div><table style="width:100%;border-collapse:collapse">${list.map(line).join("")}</table>` : "";
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#14251c;max-width:640px;margin:0 auto;padding:18px">
    <div style="border-bottom:3px solid #0e7a43;padding-bottom:8px"><b style="font-size:18px">Team one-liners</b><div style="color:#5d7065;font-size:13px">${esc(nice(day))} · from At Buzz HQ</div></div>
    <p style="font-size:13px;color:#41544a;margin:12px 0 0">${worked.length} worked in HQ · <b style="color:#b42318">${quiet.length} with nothing recorded</b> · ${leave.length} on leave.<br>✅ done · ➡️ moved forward · 📤 raised for others · 📣 posts live · 📋 open (overdue) · ⏱ in–out · 📝 their own update</p>
    ${block("Worked", worked)}${block("Nothing recorded in HQ", quiet)}${block("On leave", leave)}
    ${button(appOf(cfg), "Open At Buzz HQ")}
    <p style="color:#7a8b81;font-size:11.5px">Sent Mon–Sat at 9:30 AM for the previous working day. Same list: HQ → Company → Team one-liners.</p></div>`;
  const text = `Team one-liners · ${nice(day)}\n\n` + R.map(r => `${r.person} (${r.dept || ""}): ${r.line}`).join("\n");
  const r = await resend(cfg, { from, to: [cfg.digestTo], subject: `Team one-liners · ${nice(day)} · ${quiet.length} quiet`, html, text });
  if (!r.ok) no(502, "The email service refused it: " + r.text);
  return { ok: true, day, people: R.length };
}

/* ---------- check-posts: find planned posts live on Instagram / Facebook / YouTube ---------- */
const GRAPH = "https://graph.facebook.com/v21.0", AUTO = ["Instagram", "Facebook", "YouTube"];
async function getJson(cfg, url) {
  const r = await (cfg.fetch || fetch)(url, { signal: AbortSignal.timeout(20000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j?.error?.message || `HTTP ${r.status}`);
  return j;
}
async function fetchMedia(cfg, platform, account, pageTokens) {
  const meta = cfg.metaToken, yt = cfg.youtubeKey, a = encodeURIComponent(account);
  if (platform === "Instagram") {
    if (!meta) throw new Error("META_TOKEN not set");
    const j = await getJson(cfg, `${GRAPH}/${a}/media?fields=id,permalink,timestamp,media_type,media_product_type,caption&limit=40&access_token=${meta}`);
    return (j.data || []).map(m => ({ id: "ig:" + m.id, url: m.permalink, ts: m.timestamp, type: m.media_product_type === "REELS" ? "REELS" : m.media_type, caption: m.caption || "" }));
  }
  if (platform === "Facebook") {
    if (!meta) throw new Error("META_TOKEN not set");
    let pt = pageTokens.get(account);
    if (!pt) { const p = await getJson(cfg, `${GRAPH}/${a}?fields=access_token&access_token=${meta}`); pt = p.access_token || meta; pageTokens.set(account, pt); }
    const j = await getJson(cfg, `${GRAPH}/${a}/posts?fields=id,permalink_url,created_time,message&limit=40&access_token=${pt}`);
    return (j.data || []).map(m => ({ id: "fb:" + m.id, url: m.permalink_url, ts: m.created_time, type: null, caption: m.message || "" }));
  }
  if (platform === "YouTube") {
    if (!yt) throw new Error("YOUTUBE_API_KEY not set");
    const ch = await getJson(cfg, `https://www.googleapis.com/youtube/v3/channels?part=contentDetails&id=${a}&key=${yt}`);
    const up = ch.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
    if (!up) throw new Error("YouTube channel not found");
    const j = await getJson(cfg, `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet,contentDetails&maxResults=30&playlistId=${up}&key=${yt}`);
    return (j.items || []).map(v => ({ id: "yt:" + v.contentDetails.videoId, url: `https://www.youtube.com/watch?v=${v.contentDetails.videoId}`, ts: v.contentDetails.videoPublishedAt || v.snippet.publishedAt, type: "VIDEO", caption: v.snippet.title + " " + (v.snippet.description || "") }));
  }
  return [];
}
function tzOffsetMs(tz, date) {
  const d = new Date(date + "T12:00:00Z");
  const p = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(d).reduce((o, z) => (o[z.type] = z.value, o), {});
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - d.getTime();
}

export async function checkPosts(db, cfg, x, body = {}) {
  const action = body.action || "run";
  let role = null;
  if (x) {
    role = x.role === "ceo" || (x.role === "ops" && x.dept === "Operations") ? "admin" : x.role === "manager" || x.role === "ops" ? "am" : null;
    if (!role) no(403, "Sign in as the CEO, Operations or an Account Manager");
  }
  if (action === "discover") {
    if (!cfg.metaToken) no(503, "Automatic checking isn't connected yet: META_TOKEN is not set.");
    try {
      const j = await getJson(cfg, `${GRAPH}/me/accounts?fields=id,name,instagram_business_account{id,username}&limit=100&access_token=${cfg.metaToken}`);
      return { pages: (j.data || []).map(p => ({ page_id: p.id, page_name: p.name, ig_id: p.instagram_business_account?.id || null, ig_username: p.instagram_business_account?.username || null })) };
    } catch (e) { no(502, "Meta: " + e.message); }
  }
  if (action !== "run") no(400, "Unknown action");
  if (x && role !== "admin") no(403, "Only the CEO or Operations can start a check");

  const o = await service(db), now = Date.now();
  /* posts that should be live by now (last 3 days), on platforms we can check, still without a link */
  const posts = await sel(o, "posts", [["date", "gte", dayOf(now - 3 * 864e5)], ["date", "lte", dayOf(now + 864e5)], ["platform", "in", AUTO], ["url", "is", null], ["status", "not.in", ["Planned", "In design"]]]);
  const socials = await sel(o, "brand_socials", [eq("active", true)]), clients = await sel(o, "clients"), offices = await sel(o, "offices");
  const tzOf = c => offices.find(f => f.name === clients.find(k => k.name === c)?.office)?.timezone || "Asia/Kolkata";
  const used = new Set((await sel(o, "posts", [["media_id", "not.is", null], ["date", "gte", dayOf(now - 10 * 864e5)]])).map(r => r.media_id));
  const groups = new Map();
  for (const p of posts) {
    if (!socials.some(s => s.client === p.client && s.platform === p.platform)) continue;
    const k = p.client + "|" + p.platform; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(p);
  }
  let found = 0, missing = 0; const errors = [], pageTokens = new Map();
  for (const [k, ps] of groups) {
    const [client, platform] = k.split("|"), acc = socials.find(s => s.client === client && s.platform === platform), tz = tzOf(client);
    let media;
    try { media = await fetchMedia(cfg, platform, acc.account_id, pageTokens); }
    catch (e) { errors.push(`${client} ${platform}: ${e.message}`.slice(0, 160)); continue; }
    const due = ps.map(p => ({ ...p, date: String(p.date).slice(0, 10), tz }));
    const matches = matchPosts(due, media, used);
    for (const m of matches) {
      const liveDay = new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(m.media.ts));
      const n = await upd(o, "posts", [eq("id", m.post.id), ["url", "is", null]], { url: m.media.url, status: "Published", posted_at: liveDay, posted_by: "HQ (automatic)", detected_by: "auto", detected_at: iso(), media_id: m.media.id });
      if (n.length) { found++; used.add(m.media.id); }
    }
    /* planned time passed by 3 h and still nothing: tell the AM once */
    const matched = new Set(matches.map(m => m.post.id));
    for (const p of due) {
      if (matched.has(p.id) || p.missing_alerted_at || !p.post_time) continue;
      const [h, mi] = p.post_time.split(":").map(Number);
      const plannedUtc = Date.parse(`${p.date}T${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}:00Z`) - tzOffsetMs(tz, p.date);
      if (now - plannedUtc < 3 * 36e5) continue;
      missing++;
      const am = clients.find(c => c.name === client)?.am || p.am;
      await queueEmail(o, am, "post_missing", `Not found on ${platform}: ${client} post for ${p.date} ${p.post_time}`, `${p.caption || p.format || "A post"} was planned for ${p.post_time}. HQ couldn't find it on ${platform}. If it went live, paste the link; if it moved, change the date.`);
      await upd(o, "posts", [eq("id", p.id)], { missing_alerted_at: iso() });
    }
  }
  await ins(o, "autopost_runs", { checked: [...groups.values()].reduce((a, g) => a + g.length, 0), found, missing, errors: errors.join(" | ") || null });
  await del(o, "autopost_runs", [["at", "lt", iso(now - 14 * 864e5)]]);
  return { checked_groups: groups.size, found, missing, errors };
}

/* ---------- sync-punches: official punch-in / punch-out from Atraski People ---------- */
export async function syncPunches(db, cfg, x) {
  if (x && !["ceo", "hr", "ops"].includes(x.role)) no(403, "Only the CEO, HR or Operations can sync punches");
  if (!cfg.peopleKey) no(500, "The link to Atraski People isn't set up (PEOPLE_KEY in Hostinger's environment variables)");
  const o = await service(db), since = dayOf(Date.now() - 7 * 864e5);
  let r;
  try {
    r = await (cfg.fetch || fetch)(`${cfg.peopleUrl}/rest/v1/rpc/hq_punch_export`, {
      method: "POST", headers: { apikey: cfg.peoplePublicKey, Authorization: `Bearer ${cfg.peoplePublicKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ p_key: cfg.peopleKey, p_since: since }), signal: AbortSignal.timeout(30000),
    });
  } catch (e) { r = { ok: false, status: 0, text: async () => e.message }; }
  if (!r.ok) {
    const t = (await r.text()).slice(0, 200);
    await ins(o, "punch_sync_runs", { error: `Atraski People answered ${r.status}: ${t}` });
    no(502, "Atraski People didn't answer");
  }
  const rows = await r.json();
  const byEmail = new Map(o.people.filter(p => p.email).map(p => [p.email.toLowerCase(), p.name]));
  const up = [], unmatched = new Set();
  for (const z of rows) {
    const name = byEmail.get(String(z.email || "").toLowerCase());
    if (!name) { unmatched.add(z.name || z.email); continue; }
    up.push({ person: name, day: z.day, first_in: z.first_in, last_out: z.last_out, mode: z.mode, sessions: z.sessions, minutes: z.minutes, synced_at: iso() });
  }
  if (up.length) {
    try { await runQuery(o, { table: "official_attendance", op: "upsert", values: up, onConflict: "person,day" }); }
    catch (e) { await ins(o, "punch_sync_runs", { received: rows.length, error: e.message }); no(500, e.message); }
  }
  await ins(o, "punch_sync_runs", { received: rows.length, matched: up.length, unmatched: [...unmatched].join(", ") || null });
  await del(o, "punch_sync_runs", [["at", "lt", iso(Date.now() - 30 * 864e5)]]);
  return { received: rows.length, matched: up.length, unmatched: [...unmatched] };
}

/* ---------- email-report: a brand emails its monthly report to its own login ---------- */
const num = v => v == null ? null : Number(v).toLocaleString("en-IN");
const inr = v => v == null ? null : "₹" + Math.round(Number(v)).toLocaleString("en-IN");
const monthName = m => new Date(m + "-01T00:00:00Z").toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });
const safeLink = u => typeof u === "string" && /^https?:\/\//i.test(u) ? u : null;
function reportHtml(P, reports) {
  const ads = !!P.show?.ads;
  const blocks = reports.map(r => {
    const m = [["Followers gained", num(r.followers)], ["Engagement rate", r.er != null ? (Number(r.er) * 100).toFixed(1) + "%" : null], ["Keywords in Google top 10", num(r.kw)], ["Organic website visits", num(r.sessions)]];
    if (ads) m.push(["Ad spend", inr(r.spend)], ["Leads / sales from ads", num(r.results)], ["Cost per lead / sale", r.spend && r.results ? inr(Number(r.spend) / Number(r.results)) : null],
      ["Return on ad spend", r.spend && r.revenue ? Math.round((Number(r.revenue) / Number(r.spend)) * 10) / 10 + "×" : null]);
    const rows = m.filter(z => z[1] != null).map(([l, v]) => `<tr><td style="padding:8px 12px;border-bottom:1px solid #e2ebe5;color:#5d7065">${esc(l)}</td><td style="padding:8px 12px;border-bottom:1px solid #e2ebe5;font-weight:700;text-align:right">${esc(v)}</td></tr>`).join("");
    const links = [["Social media insights", r.social_link], ["SEO proof", r.seo_link], ["Ads proof", ads ? r.ads_link : null]].filter(([, u]) => safeLink(u)).map(([l, u]) => `<a href="${esc(u)}" style="color:#0e7a43">${esc(l)}</a>`).join(" · ");
    return `<h2 style="font-size:17px;color:#0e7a43;margin:24px 0 8px">${esc(monthName(r.month))}</h2>
      ${rows ? `<table style="width:100%;border-collapse:collapse;font-size:14px">${rows}</table>` : `<p style="color:#5d7065">Numbers for this month are being added.</p>`}
      ${r.notes ? `<p style="margin:10px 0 0"><b>Notes from your team:</b> ${esc(r.notes)}</p>` : ""}${links ? `<p style="margin:8px 0 0;font-size:13px">${links}</p>` : ""}`;
  }).join("");
  return `<div style="font-family:Arial,Helvetica,sans-serif;color:#14251c;max-width:620px;margin:0 auto;padding:20px">
    <div style="border-bottom:3px solid #0e7a43;padding-bottom:10px"><b style="font-size:20px">${esc(P.client)}</b><div style="color:#5d7065;font-size:13px">Monthly report from At Buzz</div></div>
    ${blocks}<p style="color:#5d7065;font-size:12px;margin-top:28px">You asked for this report from your At Buzz portal. Questions? Reply to your Account Manager${P.am ? ` (${esc(P.am)})` : ""}.</p></div>`;
}
export async function emailReport(db, cfg, x, body = {}) {
  if (!cfg.resendKey || !cfg.from) no(503, "Email isn't set up yet. Please use Download PDF for now.");
  if (x.role !== "client") no(403, "Only brand logins can email reports to themselves");
  const P = await RPC.client_portal(x, {});
  if (!P.show?.reports) no(403, "Reports are not switched on for your portal");
  let reports = P.reports || [];
  if (body.month) reports = reports.filter(r => r.month === body.month);
  if (!reports.length) no(404, "There is no report for that month yet");
  const subject = `${P.client} · ${reports.length === 1 ? monthName(reports[0].month) + " report" : "monthly reports"} from At Buzz`;
  const r = await resend(cfg, { from: cfg.from, to: [x.email], subject, html: reportHtml(P, reports) });
  if (!r.ok) { console.error(iso(), "resend", r.text); no(502, "The email couldn't be sent. Please try again later or use Download PDF."); }
  return { ok: true, to: x.email };
}

/* ---------- the schedule (was pg_cron), in UTC like before ----------
   check-posts  9:00 AM IST daily · sync-punches 9:15 AM and 8:15 PM IST · daily-digest 9:30 AM IST Mon–Sat · emails every 5 minutes.
   A missed time still runs if the server wakes up within 6 hours. Each run is claimed in _meta first,
   so two copies of the server (or the timer plus Hostinger's cron calling /api/cron) never run it twice. */
export const SCHEDULE = [
  { name: "check-posts", at: ["03:30"], days: [0, 1, 2, 3, 4, 5, 6], run: (db, cfg) => checkPosts(db, cfg, null, { action: "run" }) },
  { name: "sync-punches", at: ["03:45", "14:45"], days: [0, 1, 2, 3, 4, 5, 6], run: (db, cfg) => cfg.peopleKey ? syncPunches(db, cfg, null) : { skipped: "PEOPLE_KEY not set" } },
  { name: "daily-digest", at: ["04:00"], days: [1, 2, 3, 4, 5, 6], run: (db, cfg) => cfg.digestTo && cfg.resendKey ? dailyDigest(db, cfg, null) : { skipped: "RESEND_API_KEY / DIGEST_TO not set" } },
];
const CATCH_UP = 6 * 3600e3;
/* the latest planned time at or before now (within 6 hours), or null */
export function dueSlot(job, now = Date.now()) {
  let best = null;
  for (const back of [0, 1]) {
    const day = dayOf(now - back * 864e5);
    if (!job.days.includes(new Date(day + "T00:00:00Z").getUTCDay())) continue;
    for (const hhmm of job.at) { const t = Date.parse(`${day}T${hhmm}:00Z`); if (t <= now && now - t <= CATCH_UP && (best == null || t > best)) best = t; }
  }
  return best;
}
async function claim(db, key, slot, { firstSeenSkips = false } = {}) {
  const M = db.collection("_meta"), id = "job:" + key;
  if (firstSeenSkips && !(await M.findOne({ _id: id }))) {
    /* first start ever: note the current time without running, so a new server doesn't repeat what the old one already did today */
    try { await M.insertOne({ _id: id, last: slot, at: new Date() }); } catch { /* another copy got there first */ }
    return false;
  }
  try { const r = await M.updateOne({ _id: id, last: { $ne: slot } }, { $set: { last: slot, at: new Date() } }, { upsert: true }); return r.modifiedCount + r.upsertedCount > 0; }
  catch (e) { if (e.code === 11000) return false; throw e; }
}
export async function tick(db, cfg, now = Date.now(), log = console) {
  const ran = [];
  const go = async (name, fn) => { try { const r = await fn(); ran.push({ name, ...(r && typeof r === "object" ? r : {}) }); } catch (e) { ran.push({ name, error: e.body?.error || e.message }); log.error(iso(), "job", name, e.body?.error || e.message); } };
  for (const job of SCHEDULE) {
    const slot = dueSlot(job, now);
    if (slot != null && (await claim(db, job.name, iso(slot), { firstSeenSkips: true }))) await go(job.name, () => job.run(db, cfg));
  }
  if (await claim(db, "send-emails", iso(Math.floor(now / 3e5) * 3e5))) await go("send-emails", () => sendEmails(db, cfg));
  return ran;
}
