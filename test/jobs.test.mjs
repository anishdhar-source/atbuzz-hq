/* Phase 4: emails, the calendar import, the live-post check, punch sync, the digest, brand reports and the schedule.
   Every outside service (Resend, Meta, Google, Atraski People) is a stand-in here: nothing leaves this machine. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { MongoClient } from "mongodb";
import { makeCtx } from "../server/ctx.js";
import { keyOf } from "../server/rest.js";
import { prepare } from "../server/constraints.js";
import { dayIn } from "../server/rpc.js";
import { sendEmails, dailyDigest, checkPosts, syncPunches, emailReport, tick, dueSlot, SCHEDULE, jobsConfig } from "../server/jobs.js";
import { downloadUrl, readXlsx, readCsv, cellDate, fetchCalendar } from "../server/sheet.js";
import { createApp } from "../server/app.js";

const uri = process.env.MONGO_TEST_URI || "mongodb://127.0.0.1:27017";
let client, db;
const NOW = new Date().toISOString(), today = dayIn("UTC");
const P = (id, name, role, extra = {}) => ({ id, name, email: id + "@t.in", role, active: true, office: "Kolkata", email_prefs: {}, daily_log: true, created_at: NOW, ...extra });
const PEOPLE = [P("p1", "Anish CEO", "ceo"), P("p2", "Vineet Ops", "ops", { dept: "Operations" }), P("p5", "Amit AM", "manager", { dept: "Account Management" }),
  P("p6", "Renu Design", "employee", { dept: "Design" }), P("p10", "Brand Alpha", "client", { client: "Alpha" })];
const C = (name, extra) => ({ name, office: "Kolkata", status: "Active", scope: {}, portal_on: true, portal_work: true, portal_mou: false, portal_calendar: true, portal_reports: true, portal_ads: false, portal_bills: false, portal_shoots: false, portal_creators: false, cycle_day: 1, ...extra });
const as = name => makeCtx(db, name ? PEOPLE.find(p => p.name === name).email : null);

/* a stand-in for fetch: answers by URL, and remembers every call */
function fakeNet(routes) {
  const calls = [];
  const f = async (url, opt = {}) => {
    calls.push({ url, body: opt.body ? JSON.parse(opt.body) : null });
    for (const [match, answer] of routes) if (url.includes(match)) return typeof answer === "function" ? answer(url, opt) : answer.clone();
    throw new Error("no route for " + url);
  };
  f.calls = calls;
  return f;
}
const reply = (body, status = 200, type = "application/json") => new Response(typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body), { status, headers: { "content-type": type } });
const resendOk = (url, opt) => JSON.parse(opt.body).to[0] === "bad@t.in" ? reply("mailbox refused", 422, "text/plain") : reply({ id: "e1" });

before(async () => {
  client = new MongoClient(uri); await client.connect(); db = client.db("atbuzz_jobs_" + process.pid);
  await prepare(db);
  const seed = { people: PEOPLE, clients: [C("Alpha", { am: "Amit AM" })], offices: [{ name: "Kolkata", timezone: "Asia/Kolkata", day_start: "10:00", grace_min: 15, remote: false, active: true, sort: 1, sat_rule: "all" }] };
  for (const [t, rows] of Object.entries(seed)) await db.collection(t).insertMany(rows.map(r => ({ ...r, _id: keyOf(t, r) })));
});
after(async () => { await db.dropDatabase(); await client.close(); });

/* ---------- calendar import ---------- */
function zip(files) {
  const parts = [], central = []; let off = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text), data = zlib.deflateRawSync(raw), nb = Buffer.from(name);
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(8, 8); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(raw.length, 22); h.writeUInt16LE(nb.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(8, 10); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(nb.length, 28); c.writeUInt32LE(off, 42);
    parts.push(h, nb, data); central.push(c, nb); off += 30 + nb.length + data.length;
  }
  const cd = Buffer.concat(central), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(central.length / 2, 8); e.writeUInt16LE(central.length / 2, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, e]);
}
const XLSX = zip({
  "xl/workbook.xml": `<workbook><sheets><sheet name="Dec &amp; Jan" sheetId="1" r:id="rId1"/><sheet name="Empty" sheetId="2" r:id="rId2"/></sheets></workbook>`,
  "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>`,
  "xl/sharedStrings.xml": `<sst><si><t>Date</t></si><si><t>Caption</t></si><si><r><t>Diwali </t></r><r><t>offer</t></r></si></sst>`,
  "xl/styles.xml": `<styleSheet><numFmts><numFmt numFmtId="164" formatCode="hh:mm"/></numFmts><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/></cellXfs></styleSheet>`,
  "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
    <row r="2"><c r="A2" s="1"><v>46357</v></c><c r="B2" t="s"><v>2</v></c><c r="D2" s="2"><v>0.75</v></c></row>
    <row r="3"><c r="A3" t="inlineStr"><is><t>5 &lt; 6</t></is></c><c r="B3"><v>42</v></c></row></sheetData></worksheet>`,
  "xl/worksheets/sheet2.xml": `<worksheet><sheetData/></worksheet>`,
});

test("calendar import: links, .xlsx (dates, times, shared text), CSV, private files", async () => {
  assert.equal(downloadUrl("https://docs.google.com/spreadsheets/d/AbCdEfGhIjKl123/edit#gid=0"), "https://docs.google.com/spreadsheets/d/AbCdEfGhIjKl123/export?format=xlsx");
  assert.equal(downloadUrl("https://drive.google.com/file/d/AbCdEfGhIjKl123/view"), "https://drive.google.com/uc?export=download&id=AbCdEfGhIjKl123&confirm=t");
  assert.throws(() => downloadUrl("https://www.canva.com/design/x"), e => e.code === "canva");
  assert.throws(() => downloadUrl("https://evil.example/d/AbCdEfGhIjKl123"), e => e.code === "host");
  assert.throws(() => downloadUrl("http://docs.google.com/spreadsheets/d/AbCdEfGhIjKl123"), e => e.code === "host");
  assert.throws(() => downloadUrl("https://docs.google.com/document/d/AbCdEfGhIjKl123/edit"), e => e.code === "doc");
  assert.equal(cellDate(46357), "2026-12-01"); assert.equal(cellDate(46357.5), "2026-12-01 12:00"); assert.equal(cellDate(0.75), "18:00");

  assert.deepEqual(readXlsx(XLSX), [{ name: "Dec & Jan", rows: [["Date", "Caption", "", ""], ["2026-12-01", "Diwali offer", "", "18:00"], ["5 < 6", "42", "", ""]] }]);
  assert.deepEqual(readCsv('date,caption\n2026-12-01,"Hello, ""world"""\r\n\n2026-12-02,Bye'), [["date", "caption"], ["2026-12-01", 'Hello, "world"'], ["2026-12-02", "Bye"]]);
  assert.deepEqual(readCsv("a;b\n1;2"), [["a", "b"], ["1", "2"]]);

  const net = fakeNet([["AAAAAAAAAA1", reply(new Uint8Array(XLSX), 200, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")],
    ["BBBBBBBBBB2", reply("<html>sign in</html>", 200, "text/html")], ["CCCCCCCCCC3", reply("x,y\n1,2", 200, "text/csv")]]);
  assert.equal((await fetchCalendar("https://docs.google.com/spreadsheets/d/AAAAAAAAAA1/edit", net))[0].rows[1][1], "Diwali offer");
  await assert.rejects(fetchCalendar("https://drive.google.com/file/d/BBBBBBBBBB2/view", net), e => e.code === "private");
  assert.deepEqual(await fetchCalendar("https://drive.google.com/open?id=CCCCCCCCCC3", net), [{ name: "Sheet1", rows: [["x", "y"], ["1", "2"]] }]);
});

/* ---------- emails ---------- */
const box = (id, extra) => ({ _id: String(id), id, to_email: "p6@t.in", to_name: "Renu Design", kind: "task_assigned", subject: "S" + id, body: "B" + id, link: null, created_at: NOW, sent_at: null, attempts: 0, last_error: null, ...extra });

test("emails: bundled per person, sign-in links alone, stale dropped, failures retried", async () => {
  const O = db.collection("email_outbox");
  await O.insertMany([box(1), box(2, { kind: "changes_asked" }), box(3, { kind: "signin_link", subject: "Your sign-in link", link: "https://hq.example/?signin=abc" }),
    box(4, { to_email: "bad@t.in", to_name: "Bad" }), box(5, { created_at: new Date(Date.now() - 2 * 864e5).toISOString() }), box(6, { attempts: 5 })]);
  assert.deepEqual(await sendEmails(db, jobsConfig({})), { skipped: "Email isn't set up yet (RESEND_API_KEY / REPORT_FROM_EMAIL)" });

  const net = fakeNet([["api.resend.com", resendOk]]), cfg = { ...jobsConfig({ RESEND_API_KEY: "k", REPORT_FROM_EMAIL: "HQ <hq@x.in>", APP_URL: "https://hq.example/" }), fetch: net };
  assert.deepEqual(await sendEmails(db, cfg, { accountOnly: true }), { people: 1, sent: 1, failed: 0 }, "only the sign-in link while testing");
  assert.match(net.calls[0].body.html, /href="https:\/\/hq\.example\/\?signin=abc"/);
  assert.equal(net.calls[0].body.subject, "Your sign-in link");

  assert.deepEqual(await sendEmails(db, cfg), { people: 2, sent: 1, failed: 1 });
  const bundle = net.calls[1].body;
  assert.equal(bundle.subject, "2 updates from At Buzz HQ"); assert.match(bundle.html, /New task[\s\S]*S1[\s\S]*Changes asked[\s\S]*S2/); assert.match(bundle.html, /Hi Renu,/);
  const rows = Object.fromEntries((await O.find({}).toArray()).map(r => [r.id, r]));
  assert.ok(rows[1].sent_at && rows[2].sent_at && rows[3].sent_at);
  assert.equal(rows[4].attempts, 1); assert.equal(rows[4].sent_at, null); assert.match(rows[4].last_error, /mailbox refused/);
  assert.equal(rows[5].last_error, "expired, not sent"); assert.ok(rows[5].sent_at);
  assert.equal(rows[6].sent_at, null, "gave up after 5 tries");
  assert.equal(net.calls.length, 3);
});

/* ---------- daily digest ---------- */
test("daily digest: CEO only, goes to DIGEST_TO, schedule covers the previous working day", async () => {
  const net = fakeNet([["api.resend.com", resendOk]]), cfg = { ...jobsConfig({ RESEND_API_KEY: "k", REPORT_FROM_EMAIL: "HQ <hq@x.in>", DIGEST_TO: "boss@t.in" }), fetch: net };
  await assert.rejects(dailyDigest(db, cfg, await as("Amit AM"), {}), e => e.status === 403);
  const r = await dailyDigest(db, cfg, await as("Anish CEO"), { day: "2026-12-01" });
  assert.equal(r.day, "2026-12-01"); assert.equal(r.people, 3, "everyone but the CEO and brand logins");
  assert.deepEqual(net.calls[0].body.to, ["boss@t.in"]); assert.match(net.calls[0].body.subject, /Team one-liners · Tuesday, 1 December/);
  const s = await dailyDigest(db, cfg, null);
  assert.notEqual(s.day, dayIn("Asia/Kolkata"), "the schedule sends yesterday's (or Saturday's) list");
  assert.ok((await dailyDigest(db, jobsConfig({}), await as("Anish CEO"), {})).skipped);
});

/* ---------- live-post check ---------- */
const istParts = ms => { const s = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms)); return { date: s.slice(0, 10), time: s.slice(12, 17) }; };
test("check posts: marks a live post Published, warns the AM once about a missing one, role checks", async () => {
  const t1 = Date.now() - 4 * 3600e3, t2 = Date.now() - 5 * 3600e3, a = istParts(t1), b = istParts(t2);
  const post = (id, x) => ({ _id: id, id, client: "Alpha", am: "Amit AM", platform: "Instagram", status: "Scheduled", url: null, updated_at: NOW, ...x });
  await db.collection("posts").insertMany([post("PX-1", { date: a.date, post_time: a.time, format: "Static", caption: "Diwali festive offer today" }),
    post("PX-2", { date: b.date, post_time: b.time, format: "Reel", caption: "Behind the scenes" }), post("PX-3", { date: a.date, post_time: a.time, status: "Planned" })]);
  await db.collection("brand_socials").insertOne({ _id: "Alpha|Instagram", client: "Alpha", platform: "Instagram", account_id: "1789", active: true, updated_at: NOW });
  const media = [{ id: "m1", permalink: "https://instagram.com/p/m1", timestamp: new Date(t1 + 10 * 60e3).toISOString(), media_type: "IMAGE", caption: "Diwali festive offer is here" }];
  const net = fakeNet([["/1789/media", reply({ data: media })], ["/me/accounts", reply({ data: [{ id: "pg1", name: "Alpha Page", instagram_business_account: { id: "1789", username: "alpha" } }] })]]);
  const cfg = { ...jobsConfig({ META_TOKEN: "tok" }), fetch: net };

  await assert.rejects(checkPosts(db, cfg, await as("Renu Design"), { action: "run" }), e => e.status === 403);
  await assert.rejects(checkPosts(db, cfg, await as("Amit AM"), { action: "run" }), /Only the CEO or Operations/);
  assert.deepEqual((await checkPosts(db, cfg, await as("Amit AM"), { action: "discover" })).pages, [{ page_id: "pg1", page_name: "Alpha Page", ig_id: "1789", ig_username: "alpha" }]);
  await assert.rejects(checkPosts(db, jobsConfig({}), await as("Amit AM"), { action: "discover" }), e => e.status === 503);

  const r = await checkPosts(db, cfg, await as("Vineet Ops"), { action: "run" });
  assert.deepEqual(r, { checked_groups: 1, found: 1, missing: 1, errors: [] });
  const P1 = await db.collection("posts").findOne({ id: "PX-1" }), P2 = await db.collection("posts").findOne({ id: "PX-2" });
  assert.equal(P1.status, "Published"); assert.equal(P1.url, "https://instagram.com/p/m1"); assert.equal(P1.media_id, "ig:m1"); assert.equal(P1.posted_by, "HQ (automatic)");
  assert.ok(P2.missing_alerted_at);
  const mail = await db.collection("email_outbox").findOne({ kind: "post_missing" });
  assert.equal(mail.to_email, "p5@t.in"); assert.match(mail.subject, /Not found on Instagram: Alpha post/);
  assert.equal(await db.collection("autopost_runs").countDocuments(), 1);

  const again = await checkPosts(db, cfg, null, { action: "run" });
  assert.deepEqual([again.found, again.missing], [0, 0], "the schedule doesn't repeat a match or a warning");
  assert.equal(await db.collection("email_outbox").countDocuments({ kind: "post_missing" }), 1);
});

/* ---------- punches ---------- */
test("punch sync: copies matched people, lists the rest, CEO / HR / Ops only", async () => {
  const rows = [{ email: "P6@t.in", name: "Renu", day: today, first_in: today + "T04:40:00Z", last_out: today + "T13:10:00Z", mode: "Office", sessions: 1, minutes: 510 }, { email: "ghost@x.in", name: "Ghost" }];
  const net = fakeNet([["/rpc/hq_punch_export", reply(rows)]]), cfg = { ...jobsConfig({ PEOPLE_KEY: "pk" }), fetch: net };
  await assert.rejects(syncPunches(db, cfg, await as("Renu Design")), e => e.status === 403);
  assert.deepEqual(await syncPunches(db, cfg, null), { received: 2, matched: 1, unmatched: ["Ghost"] });
  assert.equal(net.calls[0].body.p_key, "pk");
  const a = await db.collection("official_attendance").findOne({ person: "Renu Design", day: today });
  assert.equal(a.minutes, 510); assert.equal(a.first_in, today + "T04:40:00.000Z");
  await syncPunches(db, cfg, await as("Anish CEO"));
  assert.equal(await db.collection("official_attendance").countDocuments(), 1, "a second sync updates, never doubles");
  const bad = { ...cfg, fetch: fakeNet([["/rpc/", reply("down", 500, "text/plain")]]) };
  await assert.rejects(syncPunches(db, bad, null), e => e.status === 502);
  assert.match((await db.collection("punch_sync_runs").find({}).sort({ id: -1 }).limit(1).next()).error, /answered 500/);
});

/* ---------- brand report ---------- */
test("email report: only to the brand's own login, only reports they can see", async () => {
  const month = today.slice(0, 7);
  await db.collection("reports").insertOne({ _id: "R1", id: "R1", month, client: "Alpha", followers: 1200, er: 0.034, spend: 9000, notes: "Good month" });
  const net = fakeNet([["api.resend.com", resendOk]]), cfg = { ...jobsConfig({ RESEND_API_KEY: "k", REPORT_FROM_EMAIL: "At Buzz <r@x.in>" }), fetch: net };
  await assert.rejects(emailReport(db, cfg, await as("Amit AM"), {}), e => e.status === 403);
  assert.deepEqual(await emailReport(db, cfg, await as("Brand Alpha"), { month }), { ok: true, to: "p10@t.in" });
  const m = net.calls[0].body;
  assert.deepEqual(m.to, ["p10@t.in"]); assert.match(m.html, /1,200/); assert.match(m.html, /3\.4%/); assert.doesNotMatch(m.html, /Ad spend/, "ads are off for this brand");
  await assert.rejects(emailReport(db, cfg, await as("Brand Alpha"), { month: "2020-01" }), e => e.status === 404);
  await assert.rejects(emailReport(db, jobsConfig({}), await as("Brand Alpha"), {}), e => e.status === 503);
});

/* ---------- schedule ---------- */
test("schedule: right times, catch-up, each run once, first start doesn't repeat today's runs", async () => {
  const digest = SCHEDULE.find(j => j.name === "daily-digest");
  assert.equal(dueSlot(digest, Date.parse("2026-12-15T03:59:00Z")), null, "not yet");
  assert.equal(dueSlot(digest, Date.parse("2026-12-15T09:00:00Z")), Date.parse("2026-12-15T04:00:00Z"), "late wake-up still sends");
  assert.equal(dueSlot(digest, Date.parse("2026-12-15T10:30:00Z")), null, "more than 6 hours late: skipped");
  assert.equal(dueSlot(digest, Date.parse("2026-12-13T05:00:00Z")), null, "no digest on Sunday");
  assert.equal(dueSlot(SCHEDULE.find(j => j.name === "sync-punches"), Date.parse("2026-12-15T15:00:00Z")), Date.parse("2026-12-15T14:45:00Z"));

  const d2 = client.db(db.databaseName + "_tick"); await prepare(d2);
  const quiet = { error() {} }, t0 = Date.parse("2026-12-15T04:01:00Z");
  const first = await tick(d2, jobsConfig({}), t0, quiet);
  assert.deepEqual(first.map(r => r.name), ["send-emails"], "first start: just notes the times");
  const second = await tick(d2, jobsConfig({}), Date.parse("2026-12-15T14:50:00Z"), quiet);
  assert.deepEqual(second.map(r => r.name), ["sync-punches", "send-emails"], "the 9 AM check is over 6 hours late now, so it waits for tomorrow");
  assert.equal(second.find(r => r.name === "sync-punches").skipped, "PEOPLE_KEY not set");
  const third = await tick(d2, jobsConfig({}), Date.parse("2026-12-15T14:52:00Z"), quiet);
  assert.deepEqual(third.map(r => r.name), [], "same slots: nothing runs twice");
  const both = await Promise.all([tick(d2, jobsConfig({}), Date.parse("2026-12-16T04:05:00Z"), quiet), tick(d2, jobsConfig({}), Date.parse("2026-12-16T04:05:00Z"), quiet)]);
  assert.equal(both.flat().filter(r => r.name === "daily-digest").length, 1, "two servers at once: one digest");
  await d2.dropDatabase();
});

/* ---------- over HTTP ---------- */
test("HTTP: /api/fn needs sign-in and keeps the old answer shapes; /api/cron needs the secret", async () => {
  const SECRET = "s".repeat(40), net = fakeNet([["api.resend.com", resendOk]]);
  const srv = createApp({ client, dbName: db.databaseName, identify: async req => req.headers["x-test-email"] || null, jobs: { ...jobsConfig({ CRON_SECRET: SECRET }), fetch: net } }).listen(0);
  const base = "http://127.0.0.1:" + srv.address().port;
  const post = async (path, body, h = {}) => { const r = await fetch(base + "/api" + path, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(body) }); return { status: r.status, json: await r.json() }; };
  try {
    assert.equal((await post("/fn/calendar-fetch", { url: "x" })).status, 401);
    assert.deepEqual(await post("/fn/calendar-fetch", { url: "https://www.canva.com/design/x" }, { "x-test-email": "p6@t.in" }),
      { status: 400, json: { code: "canva", error: "Canva designs can't be read automatically. Open the Canva calendar, select the table, copy it (Ctrl/Cmd + C) and paste it in the box below." } });
    assert.equal((await post("/fn/calendar-fetch", { url: "https://docs.google.com/spreadsheets/d/AAAAAAAAAA1" }, { "x-test-email": "p10@t.in" })).status, 403, "brand logins can't import");
    assert.deepEqual(await post("/fn/daily-digest", {}, { "x-test-email": "p6@t.in" }), { status: 403, json: { error: "Only the CEO can send this" } });
    assert.equal((await post("/fn/nope", {}, { "x-test-email": "p1@t.in" })).status, 404);
    assert.equal((await post("/cron", {})).status, 401);
    assert.equal((await post("/cron", {}, { "x-cron-secret": "wrong" })).status, 401);
    const ok = await post("/cron", {}, { "x-cron-secret": SECRET });
    assert.equal(ok.status, 200); assert.ok(Array.isArray(ok.json.ran));
  } finally { srv.close(); }
});
