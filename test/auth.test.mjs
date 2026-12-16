/* Sign-in: setup code, passwords, sessions, emailed links, rate limits and the Team & access login controls. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { MongoClient } from "mongodb";
import { createApp } from "../server/app.js";

const uri = process.env.MONGO_TEST_URI || "mongodb://127.0.0.1:27017";
const CODE = "setup-code-123456";
let client, db, srv, base;
const PEOPLE = [
  { name: "Anish", role: "ceo", dept: "Founder's Office", email: "ceo@t.in" },
  { name: "Vineet", role: "ops", dept: "Operations", email: "ops@t.in" },
  { name: "Ritu", role: "manager", dept: "Client Servicing", email: "am@t.in" },
  { name: "Dev", role: "member", dept: "Design", email: "dev@t.in" },
  { name: "Cara", role: "client", client: "Alpha", email: "cara@alpha.in" },
  { name: "Bo", role: "client", client: "Beta", email: "bo@beta.in" },
  { name: "Gone", role: "member", dept: "Design", email: "gone@t.in", active: false },
];

before(async () => {
  client = new MongoClient(uri); await client.connect(); db = client.db("atbuzz_auth_" + process.pid);
  await db.collection("people").insertMany(PEOPLE.map(p => ({ _id: p.name, active: true, ...p })));
  await db.collection("clients").insertMany([{ _id: "Alpha", name: "Alpha", am: "Ritu" }, { _id: "Beta", name: "Beta", am: "Vineet" }]);
  const app = createApp({ client, dbName: db.databaseName, setupCode: CODE, appUrl: "https://hq.example.in" });
  srv = app.listen(0); base = "http://127.0.0.1:" + srv.address().port;
});
after(async () => { srv.close(); await db.dropDatabase(); await client.close(); });

/* A tiny browser: keeps the session cookie between calls. */
function browser() {
  let cookie = "";
  const call = async (path, body, extra = {}) => {
    const r = await fetch(base + "/api" + path, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", cookie, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = r.headers.get("set-cookie"); if (set) cookie = set.split(";")[0].endsWith("=") ? "" : set.split(";")[0];
    return { status: r.status, body: await r.json().catch(() => null), setCookie: set };
  };
  return { call, get cookie() { return cookie; } };
}
const lastLink = async (email, kind) => (await db.collection("email_outbox").find({ to_email: email, kind }).sort({ id: -1 }).limit(1).toArray())[0]?.link;

test("the CEO sets the first password with the setup code, once", async () => {
  const b = browser();
  assert.deepEqual((await b.call("/me")).body, { me: null, setup: true });
  assert.equal((await b.call("/setup", { code: "wrong-code-0000000", password: "long enough pw" })).status, 401);
  const ok = await b.call("/setup", { code: CODE, password: "ceo password 1" });
  assert.equal(ok.status, 200); assert.match(ok.setCookie, /HttpOnly/i); assert.match(ok.setCookie, /SameSite=Lax/i);
  assert.equal((await b.call("/me")).body.me.name, "Anish");
  assert.equal((await browser().call("/setup", { code: CODE, password: "another one 1" })).status, 403);
  assert.equal((await browser().call("/me")).body.setup, false);
  const raw = JSON.stringify(await db.collection("_logins").find().toArray()) + JSON.stringify(await db.collection("_sessions").find().toArray());
  assert.ok(!raw.includes("ceo password 1") && !raw.includes(b.cookie.split("=")[1]), "only hashes are stored");
});

test("password sign-in, wrong password, sign-out", async () => {
  const b = browser();
  assert.equal((await b.call("/login", { email: "CEO@t.in ", password: "nope nope nope" })).status, 401);
  assert.equal((await b.call("/login", { email: "ceo@t.in", password: "ceo password 1" })).status, 200);
  assert.equal((await b.call("/me")).body.me.role, "ceo");
  await b.call("/logout", {});
  assert.equal((await b.call("/me")).body.me, null);
});

test("the data API answers as the signed-in person", async () => {
  const b = browser(); await b.call("/login", { email: "ceo@t.in", password: "ceo password 1" });
  const r = await b.call("/rest", { table: "clients", op: "select", order: [["name", true]] });
  assert.deepEqual(r.body.data.map(c => c.name), ["Alpha", "Beta"]);
  assert.deepEqual((await browser().call("/rest", { table: "clients", op: "select" })).body.data, []);
});

test("Team & access: who may manage which login", async () => {
  const ceo = browser(); await ceo.call("/login", { email: "ceo@t.in", password: "ceo password 1" });
  assert.equal((await ceo.call("/logins", { action: "create", email: "ops@t.in", password: "short" })).status, 400);
  assert.equal((await ceo.call("/logins", { action: "create", email: "ops@t.in", password: "ops password 1" })).body.name, "Vineet");
  assert.equal((await ceo.call("/logins", { action: "create", email: "ops@t.in", password: "ops password 1" })).status, 409);
  assert.equal((await ceo.call("/logins", { action: "create", email: "nobody@t.in", password: "xxxxxxxxxx" })).body.error.message, "Add this email to someone first");
  assert.equal((await ceo.call("/logins", { action: "reset", email: "ceo@t.in", password: "xxxxxxxxxx" })).status, 400);
  await ceo.call("/logins", { action: "create", email: "am@t.in", password: "am password 12" });

  const ops = browser(); await ops.call("/login", { email: "ops@t.in", password: "ops password 1" });
  assert.equal((await ops.call("/logins", { action: "create", email: "dev@t.in", password: "dev password 1" })).status, 200);
  assert.equal((await ops.call("/logins", { action: "reset", email: "ceo@t.in", password: "xxxxxxxxxx" })).status, 403, "Operations can't touch the CEO");
  assert.equal((await ops.call("/logins", { action: "remove", email: "dev@t.in" })).status, 403, "only the CEO removes a team login");
  assert.equal((await ops.call("/logins", { action: "create", email: "bo@beta.in", password: "bo password 12" })).status, 200);

  const am = browser(); await am.call("/login", { email: "am@t.in", password: "am password 12" });
  assert.equal((await am.call("/logins", { action: "create", email: "cara@alpha.in", password: "cara password1" })).status, 200);
  assert.equal((await am.call("/logins", { action: "reset", email: "bo@beta.in", password: "xxxxxxxxxx" })).status, 403, "not their brand");
  assert.equal((await am.call("/logins", { action: "remove", email: "cara@alpha.in" })).status, 200);
  assert.deepEqual((await am.call("/logins", { action: "status" })).body.emails, []);
  assert.deepEqual((await ceo.call("/logins", { action: "status" })).body.emails.sort(), ["am@t.in", "bo@beta.in", "ceo@t.in", "dev@t.in", "ops@t.in"]);

  const dev = browser(); await dev.call("/login", { email: "dev@t.in", password: "dev password 1" });
  assert.equal((await dev.call("/logins", { action: "status" })).status, 403);
});

test("resetting someone's password signs them out everywhere", async () => {
  const dev = browser(); await dev.call("/login", { email: "dev@t.in", password: "dev password 1" });
  const ceo = browser(); await ceo.call("/login", { email: "ceo@t.in", password: "ceo password 1" });
  await ceo.call("/logins", { action: "reset", email: "dev@t.in", password: "dev password 2" });
  assert.equal((await dev.call("/me")).body.me, null);
  assert.equal((await dev.call("/login", { email: "dev@t.in", password: "dev password 2" })).status, 200);
});

test("emailed sign-in link and forgot-password link work once", async () => {
  const b = browser();
  assert.equal((await b.call("/send-link", { email: "nobody@t.in" })).status, 200, "same answer whether or not the email has a login");
  await b.call("/send-link", { email: "dev@t.in" });
  const link = await lastLink("dev@t.in", "signin_link");
  assert.match(link, /^https:\/\/hq\.example\.in\/\?signin=[0-9a-f]{48}$/);
  const token = link.split("=")[1];
  assert.equal((await b.call("/use-link", { token })).status, 200);
  assert.equal((await b.call("/me")).body.me.name, "Dev");
  assert.equal((await browser().call("/use-link", { token })).status, 400, "used already");

  await b.call("/forgot", { email: "dev@t.in" });
  const r = (await lastLink("dev@t.in", "password_reset")).split("=")[1];
  const c = browser();
  assert.equal((await c.call("/reset", { token: r, password: "short" })).status, 400);
  assert.equal((await c.call("/reset", { token: r, password: "dev password 3" })).status, 200);
  assert.equal((await b.call("/me")).body.me, null, "old sessions end when the password changes");
  assert.equal((await browser().call("/login", { email: "dev@t.in", password: "dev password 3" })).status, 200);
});

test("invite link for someone without a login lets them choose a password", async () => {
  const ceo = browser(); await ceo.call("/login", { email: "ceo@t.in", password: "ceo password 1" });
  const inv = await ceo.call("/logins", { action: "invite", email: "cara@alpha.in" });
  assert.match(inv.body.link, /\?reset=/);
  const b = browser();
  assert.equal((await b.call("/reset", { token: inv.body.link.split("=")[1], password: "cara chose this" })).status, 200);
  assert.equal((await b.call("/me")).body.me.client, "Alpha");
});

test("change own password; inactive people can't sign in", async () => {
  const b = browser(); await b.call("/login", { email: "ops@t.in", password: "ops password 1" });
  assert.equal((await b.call("/password", { password: "ops password 2" })).status, 200);
  assert.equal((await b.call("/me")).body.me.name, "Vineet", "stays signed in on this device");
  assert.equal((await browser().call("/login", { email: "ops@t.in", password: "ops password 1" })).status, 401);
  await db.collection("_logins").insertOne({ _id: "gone@t.in", salt: "x", hash: "y" });
  assert.equal((await browser().call("/login", { email: "gone@t.in", password: "whatever12" })).status, 401);
  await db.collection("people").updateOne({ _id: "Vineet" }, { $set: { active: false } });
  assert.equal((await b.call("/me")).body.me, null, "deactivating someone ends their session");
  await db.collection("people").updateOne({ _id: "Vineet" }, { $set: { active: true } });
});

test("posts from another site are refused; too many wrong tries wait 15 minutes", async () => {
  const b = browser();
  assert.equal((await b.call("/login", { email: "ceo@t.in", password: "ceo password 1" }, { origin: "https://evil.example" })).status, 403);
  let last;
  for (let i = 0; i < 11; i++) last = await b.call("/login", { email: "am@t.in", password: "wrong wrong " + i });
  assert.equal(last.status, 429);
  assert.equal((await b.call("/login", { email: "am@t.in", password: "am password 12" })).status, 429, "even the right password waits");
});
