/* Sign-in: passwords, sessions, emailed sign-in / reset links, and the Team & access login controls.
   Only hashes are stored, so the database never holds a usable password, session or link.
   Supabase passwords can't be carried over, so everyone chooses a new one once (sign-in link or invite link). */
import { randomBytes, scrypt, timingSafeEqual, createHash } from "node:crypto";
import { promisify } from "node:util";
import { DbError } from "./errors.js";
import { nextId } from "./seq.js";

const scr = promisify(scrypt), sha = s => createHash("sha256").update(String(s)).digest("hex");
const OPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const same = (a, b) => timingSafeEqual(Buffer.from(sha(a)), Buffer.from(sha(b)));
const later = ms => new Date(Date.now() + ms), MIN = 6e4, HOUR = 36e5, DAY = 864e5;
const no = (msg, status = 400) => { throw new DbError(msg, "AUTH", status); };
export const MIN_PW = 8;
const okEmail = e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);
const lower = e => String(e || "").trim().toLowerCase().slice(0, 200);

export function makeAuth(db, { setupCode = "", appUrl = "" } = {}) {
  const C = n => db.collection(n), logins = C("_logins"), sessions = C("_sessions"), links = C("_links"), attempts = C("_attempts"), meta = C("_meta");
  const person = email => email ? C("people").findOne({ email: { $regex: "^" + email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$", $options: "i" } }) : null;
  const active = async email => { const p = await person(email); return p && p.active !== false ? p : null; };
  async function hash(password) { const salt = randomBytes(16).toString("hex"); return { salt, hash: (await scr(password, salt, 64, OPT)).toString("hex") }; }
  const checkPw = password => { if (typeof password !== "string" || password.length < MIN_PW || password.length > 200) no(`Use at least ${MIN_PW} characters for the password.`); };
  async function setPassword(email, password) {
    checkPw(password);
    await logins.replaceOne({ _id: email }, { ...(await hash(password)), set_at: new Date() }, { upsert: true });
    await sessions.deleteMany({ email }); await links.deleteMany({ email });
  }
  const keys = (ip, who) => [["ip|" + ip, 60], ["pair|" + ip + "|" + who, 10], ["who|" + who, 100]];
  /* Sign-in and reset emails ignore email settings: people can't switch off the way back into their account. */
  const mailLink = async (p, kind, token, subject, body) => {
    const id = await nextId(db, "email_outbox");
    await C("email_outbox").insertOne({ _id: String(id), id, to_email: lower(p.email), to_name: p.name, kind, subject, body,
      link: `${appUrl.replace(/\/?$/, "/")}?${kind === "signin_link" ? "signin" : "reset"}=${token}`, created_at: new Date().toISOString(), sent_at: null, attempts: 0, last_error: null });
  };
  async function makeLink(email, kind, ttl) { await links.deleteMany({ email, kind }); const t = randomBytes(24).toString("hex"); await links.insertOne({ _id: sha(t), email, kind, expires: later(ttl) }); return t; }
  async function useLink(t, kind) { const l = await links.findOneAndDelete({ _id: sha(t), kind, expires: { $gt: new Date() } }); if (!l) no("This link has expired or was already used. Ask for a new one."); return l.email; }

  const api = {
    async prepare() { for (const c of [sessions, links, attempts]) await c.createIndex({ expires: 1 }, { expireAfterSeconds: 0 }); },
    /* 10 wrong tries for one email from one place, then a 15 minute wait. */
    async limit(ip, who) {
      for (const [k, max] of keys(ip, who)) {
        const id = sha(k); await attempts.deleteOne({ _id: id, expires: { $lt: new Date() } });
        const d = await attempts.findOneAndUpdate({ _id: id }, { $inc: { n: 1 }, $setOnInsert: { expires: later(15 * MIN) } }, { upsert: true, returnDocument: "after" });
        if (d.n > max) no("Too many tries. Wait 15 minutes and try again.", 429);
      }
    },
    async clearLimit(ip, who) { await attempts.deleteMany({ _id: { $in: keys(ip, who).map(k => sha(k[0])) } }); },
    async open(email) { const t = randomBytes(32).toString("hex"); await sessions.insertOne({ _id: sha(t), email, expires: later(30 * DAY) }); return t; },
    async whoIs(t) { if (!t) return null; const s = await sessions.findOne({ _id: sha(t), expires: { $gt: new Date() } }); return s && (await active(s.email)) ? s.email : null; },
    async close(t) { if (t) await sessions.deleteOne({ _id: sha(t) }); },
    async hasLogin(email) { return !!(await logins.findOne({ _id: email })); },

    async signIn(ip, emailIn, password) {
      const email = lower(emailIn); await api.limit(ip, email);
      const l = await logins.findOne({ _id: email }), p = await active(email);
      const got = (await scr(String(password).slice(0, 200), l?.salt || "none", 64, OPT)).toString("hex");
      if (!l || !same(got, l.hash) || !p) no("Email or password is wrong. Try again or use Forgot password.", 401);
      await api.clearLimit(ip, email);
      return api.open(email);
    },
    /* "Email me a sign-in link" and "Forgot password". The answer never says whether the email has a login. */
    async sendSignInLink(ip, emailIn) {
      const email = lower(emailIn); await api.limit(ip, "link|" + email);
      const p = await active(email); if (!p || !(await api.hasLogin(email))) return;
      await mailLink(p, "signin_link", await makeLink(email, "signin", 30 * MIN), "Your At Buzz HQ sign-in link", "Open the link within 30 minutes to sign in. If you didn't ask for it, ignore this email.");
    },
    async sendReset(ip, emailIn) {
      const email = lower(emailIn); await api.limit(ip, "reset|" + email);
      const p = await active(email); if (!p || !(await api.hasLogin(email))) return;
      await mailLink(p, "password_reset", await makeLink(email, "reset", HOUR), "Reset your At Buzz HQ password", "Open the link within an hour to choose a new password. If you didn't ask for it, ignore this email.");
    },
    async redeemSignIn(t) { const email = await useLink(String(t), "signin"); if (!(await active(email))) no("This login is closed."); return api.open(email); },
    /* Which login a reset / invite link is for, without using it up (the page shows "Choose a password for ..."). */
    async peekReset(t) { const l = await links.findOne({ _id: sha(String(t)), kind: "reset", expires: { $gt: new Date() } }); if (!l) no("This link has expired or was already used. Ask for a new one."); return l.email; },
    async redeemReset(t, password) { checkPw(password); const email = await useLink(String(t), "reset"); if (!(await active(email))) no("This login is closed."); await setPassword(email, password); return api.open(email); },
    async changeOwn(email, password) { await setPassword(email, password); return api.open(email); },

    /* First start: the CEO proves ownership with SETUP_CODE (Hostinger only) and picks a password. Works once per code. */
    async setupOpen() { return setupCode.length >= 12 && (await meta.findOne({ _id: "setup" }))?.used !== sha(setupCode); },
    async setup(ip, code, password) {
      await api.limit(ip, "setup");
      if (!(await api.setupOpen())) no("Setup is closed. Sign in instead.", 403);
      if (!same(String(code), setupCode)) no("That setup code is not right.", 401);
      const ceo = await C("people").findOne({ role: "ceo", active: { $ne: false }, email: { $type: "string" } });
      if (!ceo) no("No CEO with an email in the people list.");
      await setPassword(lower(ceo.email), password);
      await meta.replaceOne({ _id: "setup" }, { used: sha(setupCode) }, { upsert: true });
      return api.open(lower(ceo.email));
    },

    /* Team & access (was the admin-users function): CEO manages anyone; Operations manages team members
       (not CEO / Operations) and every brand contact; an Account Manager manages their own brands' contacts. */
    async admin(x, body = {}) {
      if (!x.me || !["ceo", "ops", "manager"].includes(x.role)) no("You can't manage logins", 403);
      const mine = x.role === "ceo" ? [] : await x.myClients();
      const canManage = t => x.role === "ceo" || (t.role === "client" && (x.role === "ops" || (!!t.client && mine.includes(t.client)))) || (x.role === "ops" && !["ceo", "ops", "client"].includes(t.role));
      const action = String(body.action || "");
      if (action === "status") {
        const have = new Set((await logins.find({}, { projection: { _id: 1 } }).toArray()).map(l => l._id));
        const ppl = await C("people").find({ email: { $type: "string" } }).toArray();
        return { emails: ppl.filter(p => have.has(lower(p.email)) && (x.role === "ceo" || canManage(p))).map(p => lower(p.email)) };
      }
      const email = lower(body.email);
      if (!okEmail(email)) no("That email doesn't look right");
      const p = await person(email);
      if (!p) no("Add this email to someone first");
      if (!canManage(p)) no(x.role === "ops" ? "Only the CEO can manage this login" : "You can only manage logins for your own clients' contacts", 403);
      if (action === "remove" && x.role !== "ceo" && p.role !== "client") no("Only the CEO can remove a team member's login", 403);
      if (email === x.email) no("Manage your own login from your name → Change password");
      const has = await api.hasLogin(email);
      if (action === "create") { if (has) no(`${p.name} already has a login. Use Reset password instead.`, 409); await setPassword(email, String(body.password || "")); return { ok: true, name: p.name }; }
      if (!has && action !== "invite") no(`${p.name} doesn't have a login yet. Use Create login.`, 404);
      if (action === "reset") { await setPassword(email, String(body.password || "")); return { ok: true, name: p.name }; }
      if (action === "remove") { await logins.deleteOne({ _id: email }); await sessions.deleteMany({ email }); await links.deleteMany({ email }); return { ok: true, name: p.name }; }
      /* A one-time link (7 days) to pass on by WhatsApp: the person opens it and chooses their own password. */
      if (action === "invite") { const t = await makeLink(email, "reset", 7 * DAY); return { ok: true, name: p.name, link: `${appUrl.replace(/\/?$/, "/")}?reset=${t}` }; }
      no("Unknown action");
    },
  };
  return api;
}
