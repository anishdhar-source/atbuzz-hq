/* Copies every At Buzz HQ table from Supabase into MongoDB.
   Runs on the server (Hostinger), never in a browser. Needs, in Hostinger's environment variables only:
     SUPABASE_URL          https://<project>.supabase.co
     SUPABASE_SERVICE_KEY  the service_role key (remove it again once the switch is done)
   Each run replaces the copy with a fresh one, so it can be run again right before the switch.
   The CRM tables are not copied: the CRM stays on Supabase. */
import { TABLES, PK, coerce, keyOf } from "./rest.js";
import { prepare } from "./constraints.js";

const PAGE = 1000;
async function pull(url, key, table) {
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const r = await fetch(`${url}/rest/v1/${table}?select=*`, { headers: { apikey: key, Authorization: `Bearer ${key}`, Range: `${from}-${from + PAGE - 1}`, Prefer: "count=exact" } });
    if (!r.ok) throw new Error(`${table}: Supabase answered ${r.status}`);
    const page = await r.json(); rows.push(...page);
    const total = Number((r.headers.get("content-range") || "").split("/")[1]);
    if (page.length < PAGE || (Number.isFinite(total) && rows.length >= total)) return { rows, total: Number.isFinite(total) ? total : rows.length };
  }
}

export async function copyFromSupabase(db, { url, key, log = console.log } = {}) {
  if (!url || !key) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_KEY are not set");
  url = url.replace(/\/+$/, "");
  const report = {};
  for (const t of TABLES) {
    const { rows, total } = await pull(url, key, t);
    if (rows.length !== total) throw new Error(`${t}: got ${rows.length} of ${total} rows, nothing replaced`);
    const docs = rows.map(r => { const d = {}; for (const [k, v] of Object.entries(r)) d[k] = coerce(t, k, v); d._id = keyOf(t, d); return d; });
    const tmp = db.collection(`_copy_${t}`);
    await tmp.drop().catch(() => {});
    if (docs.length) await tmp.insertMany(docs, { ordered: true });
    /* swap in the fresh copy only once it is complete */
    if (docs.length) await tmp.rename(t, { dropTarget: true }); else await db.collection(t).deleteMany({});
    /* number sequences carry on after the highest id copied */
    if (PK[t].length === 1 && docs.length && typeof docs[0][PK[t][0]] === "number") {
      const max = Math.max(...docs.map(d => d[PK[t][0]]));
      await db.collection("_counters").updateOne({ _id: t }, { $set: { n: max } }, { upsert: true });
    }
    report[t] = docs.length; log(`${t}: ${docs.length}`);
  }
  await prepare(db); /* the swapped-in copies need their unique keys again */
  await db.collection("_meta").updateOne({ _id: "copy" }, { $set: { at: new Date().toISOString(), rows: report } }, { upsert: true });
  return report;
}

/* npm run copy */
if (import.meta.url === `file://${process.argv[1]}`) {
  const { MongoClient } = await import("mongodb");
  const c = new MongoClient(process.env.MONGODB_URI); await c.connect();
  try { await copyFromSupabase(c.db(process.env.MONGODB_DB || "atbuzz_hq"), { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_KEY }); }
  finally { await c.close(); }
}
