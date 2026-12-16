/* The data API. It accepts the same kinds of calls the app made to Supabase
   (select / insert / update / upsert / delete with eq, neq, gt, gte, lt, lte, in, is, ilike, or, order, limit)
   and applies the access rules in policies.js to every row, with Postgres meaning for nulls and filters. */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { announce } from "./live.js";
import { allowed } from "./policies.js";
import { HOOKS } from "./hooks.js";

const SCHEMA = JSON.parse(fs.readFileSync(new URL("./schema.json", import.meta.url), "utf8"));
export const PK = SCHEMA._pk;
export const TABLES = Object.keys(PK);
const COLS = Object.fromEntries(TABLES.map(t => [t, Object.fromEntries(SCHEMA[t].map(([n, type, def, nullable]) => [n, { type, def, nullable }]))]));

import { DbError } from "./errors.js";
import { nextId } from "./seq.js";
import { checkRow, CASCADE } from "./constraints.js";
export { DbError };
const deny = t => new DbError(`new row violates row-level security policy for table "${t}"`, "42501", 403);

/* ---------- values ---------- */
const istToday = () => new Date(Date.now() + 5.5 * 36e5).toISOString().slice(0, 10);
export function coerce(table, col, v) {
  const c = COLS[table]?.[col]; if (!c) throw new DbError(`column ${table}.${col} does not exist`, "42703");
  if (v === null || v === undefined) return null;
  switch (c.type) {
    case "int2": case "int4": case "int8": { const n = Number(v); if (!Number.isFinite(n) || !Number.isInteger(n)) throw new DbError(`invalid input syntax for type integer: "${v}"`, "22P02"); return n; }
    case "numeric": case "float8": { const n = Number(v); if (v === "" || !Number.isFinite(n)) throw new DbError(`invalid input syntax for type numeric: "${v}"`, "22P02"); return n; }
    case "bool": if (v === true || v === "true" || v === "t") return true; if (v === false || v === "false" || v === "f") return false; throw new DbError(`invalid input syntax for type boolean: "${v}"`, "22P02");
    case "date": { const s = String(v).slice(0, 10); if (!/^\d{4}-\d\d-\d\d$/.test(s) || isNaN(Date.parse(s))) throw new DbError(`invalid input syntax for type date: "${v}"`, "22007"); return s; }
    case "timestamptz": { const d = new Date(v); if (isNaN(d)) throw new DbError(`invalid input syntax for type timestamp with time zone: "${v}"`, "22007"); return d.toISOString(); }
    case "_text": if (!Array.isArray(v)) throw new DbError(`malformed array literal: "${v}"`, "22P02"); return v.map(x => x == null ? null : String(x));
    case "_int4": if (!Array.isArray(v)) throw new DbError(`malformed array literal: "${v}"`, "22P02"); return v.map(Number);
    case "jsonb": return typeof v === "string" ? JSON.parse(v) : v;
    default: return typeof v === "string" ? v : String(v);
  }
}

async function defaultOf(db, table, def, type) {
  if (def === null || def === undefined) return null;
  if (def === "now()") return new Date().toISOString();
  if (def === "uuid") return randomUUID();
  if (def === "nextval") return nextId(db, table);
  if (def === "today") return istToday();
  if (def === "true" || def === "false") return def === "true";
  if (/^'.*'$/.test(def)) return def.slice(1, -1).replace(/''/g, "'");
  if (type === "_text") return [];
  if (type === "_int4") return def.replace(/[{}]/g, "").split(",").filter(Boolean).map(Number);
  if (type === "jsonb") return JSON.parse(def);
  if (/^-?\d+(\.\d+)?$/.test(def)) return Number(def);
  return null;
}
export const keyOf = (table, row) => PK[table].map(k => String(row[k])).join("|");
const out = (row, cols) => { const o = {}; for (const k of cols || Object.keys(row)) if (k !== "_id") o[k] = row[k] === undefined ? null : row[k]; return o; };

/* ---------- filters, with Postgres meaning ---------- */
const like = (pat, flags) => new RegExp("^" + String(pat).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*").replace(/_/g, ".") + "$", flags);
const cmp = (a, b) => (typeof a === "number" && typeof b === "number") ? a - b : String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
function test(table, row, [col, op, raw]) {
  const v = row[col];
  /* not.<op>: Postgres NOT, so a null column stays out except for "not.is" */
  if (String(op).startsWith("not.")) { const inner = op.slice(4); return (inner === "is" || v != null) && !test(table, row, [col, inner, raw]); }
  const val = ["in", "is", "ilike", "like", "cs"].includes(op) ? raw : coerce(table, col, raw);
  switch (op) {
    case "eq": return v != null && cmp(v, val) === 0;
    case "neq": return v != null && cmp(v, val) !== 0;
    case "gt": return v != null && cmp(v, val) > 0;
    case "gte": return v != null && cmp(v, val) >= 0;
    case "lt": return v != null && cmp(v, val) < 0;
    case "lte": return v != null && cmp(v, val) <= 0;
    case "in": return v != null && (Array.isArray(raw) ? raw : []).map(x => coerce(table, col, x)).some(x => cmp(v, x) === 0);
    case "is": return raw === null || raw === "null" ? v == null : v === (raw === true || raw === "true");
    case "like": return v != null && like(raw, "s").test(String(v));
    case "ilike": return v != null && like(raw, "is").test(String(v));
    case "cs": return Array.isArray(v) && (Array.isArray(raw) ? raw : [raw]).every(x => v.includes(x));
    default: throw new DbError(`unsupported filter: ${op}`, "PGRST100");
  }
}
/* "a.eq.1,b.is.null" -> any one of them */
function parseOr(s) {
  const parts = []; let depth = 0, cur = "";
  for (const ch of String(s)) { if (ch === "(") depth++; if (ch === ")") depth--; if (ch === "," && !depth) { parts.push(cur); cur = ""; } else cur += ch; }
  if (cur) parts.push(cur);
  return parts.map(p => { const m = p.match(/^([\w]+)\.(not\.)?(\w+)\.(.*)$/s); if (!m) throw new DbError(`could not parse filter: ${p}`, "PGRST100"); return { col: m[1], not: !!m[2], op: m[3], val: m[4] === "null" ? null : m[4] }; });
}
function matches(table, row, q) {
  for (const f of q.filters || []) if (!test(table, row, f)) return false;
  for (const o of q.or || []) if (!parseOr(o).some(c => { const r = test(table, row, [c.col, c.op, c.val]); return c.not ? !r : r; })) return false;
  return true;
}
function sortRows(rows, order) {
  if (!order?.length) return rows;
  return rows.sort((a, b) => {
    for (const [col, asc = true, nullsFirst] of order) {
      const x = a[col], y = b[col], nf = nullsFirst ?? !asc;
      if (x == null && y == null) continue;
      if (x == null) return nf ? -1 : 1;
      if (y == null) return nf ? 1 : -1;
      const c = cmp(x, y); if (c) return asc ? c : -c;
    }
    return 0;
  });
}
/* Plain eq filters go to MongoDB to narrow the rows; everything else is checked here. */
function narrow(table, q) {
  const m = {};
  for (const [col, op, v] of q.filters || []) if (op === "eq" && v != null) m[col] = coerce(table, col, v);
  return m;
}
const pickCols = (table, sel) => !sel || sel.trim() === "*" ? null : sel.split(",").map(s => s.trim()).filter(Boolean).map(c => { if (!COLS[table][c]) throw new DbError(`column ${table}.${c} does not exist`, "42703"); return c; });

/* ---------- the operations ---------- */
async function visible(x, table, q) {
  const rows = await x.db.collection(table).find(narrow(table, q)).toArray();
  const seen = [];
  for (const r of rows) if (matches(table, r, q) && (await allowed(x, table, "read", r))) seen.push(r);
  return seen;
}
function clean(table, row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) throw new DbError("Nothing to save", "PGRST102");
  const o = {}; for (const [k, v] of Object.entries(row)) o[k] = coerce(table, k, v); return o;
}
async function fill(x, table, row) {
  for (const [k, c] of Object.entries(COLS[table])) if (!(k in row)) row[k] = await defaultOf(x.db, table, c.def, c.type);
  return row;
}
/* After the BEFORE triggers, as in Postgres: required columns, then CHECK rules. */
function valid(table, row) {
  for (const [k, c] of Object.entries(COLS[table])) {
    if (!c.nullable && row[k] == null) throw new DbError(`null value in column "${k}" of relation "${table}" violates not-null constraint`, "23502");
    if (row[k] != null) row[k] = coerce(table, k, row[k]);
  }
  checkRow(table, row);
}
const dup = (table, e) => { if (e.code === 11000) throw new DbError(`duplicate key value violates unique constraint "${table}_${Object.keys(e.keyPattern || { pkey: 1 }).join("_")}_key"`, "23505", 409); throw e; };
async function insertOne(x, table, given) {
  const row = await fill(x, table, clean(table, given));
  await HOOKS.before(x, table, "insert", row, null);
  valid(table, row);
  if (!(await allowed(x, table, "insert", row, "check"))) throw deny(table);
  row._id = keyOf(table, row);
  try { await x.db.collection(table).insertOne(row); } catch (e) { dup(table, e); }
  await HOOKS.after(x, table, "insert", row, null);
  announce(table, "INSERT", row, null);
  return row;
}
async function updateOne(x, table, old, patch) {
  const row = structuredClone({ ...old, ...patch });
  await HOOKS.before(x, table, "update", row, old);
  valid(table, row);
  if (!(await allowed(x, table, "update", row, "check"))) throw deny(table);
  row._id = keyOf(table, row);
  const col = x.db.collection(table);
  try {
    if (row._id !== old._id) { if (await col.findOne({ _id: row._id })) dup(table, { code: 11000 }); await col.deleteOne({ _id: old._id }); await col.insertOne(row); }
    else await col.replaceOne({ _id: old._id }, row);
  } catch (e) { dup(table, e); }
  await HOOKS.after(x, table, "update", row, old);
  announce(table, "UPDATE", row, old);
  return row;
}
/* Rows a change may touch: visible to this person AND allowed by the update / delete rule. Others are skipped silently, as in Postgres. */
async function touchable(x, table, q, action) {
  if (!(q.filters?.length || q.or?.length)) throw new DbError(`${action.toUpperCase()} requires a WHERE clause`, "21000");
  const out = [];
  for (const r of await visible(x, table, q)) if (await allowed(x, table, action, r)) out.push(r);
  return out;
}

export async function runQuery(x, q) {
  const table = q.table;
  if (!PK[table]) throw new DbError(`relation "public.${table}" does not exist`, "42P01", 404);
  const cols = pickCols(table, q.select);
  let rows;
  switch (q.op) {
    case "select": {
      rows = sortRows(await visible(x, table, q), q.order);
      const count = rows.length;
      if (q.offset) rows = rows.slice(q.offset);
      if (q.limit != null) rows = rows.slice(0, q.limit);
      return { data: q.head ? null : rows.map(r => out(r, cols)), count };
    }
    case "insert": {
      const list = Array.isArray(q.values) ? q.values : [q.values];
      rows = []; for (const v of list) rows.push(await insertOne(x, table, v));
      break;
    }
    case "upsert": {
      const list = Array.isArray(q.values) ? q.values : [q.values], on = q.onConflict ? q.onConflict.split(",").map(s => s.trim()) : PK[table];
      rows = [];
      for (const v of list) {
        const given = clean(table, v), match = Object.fromEntries(on.map(k => [k, given[k]]));
        const old = await x.db.collection(table).findOne(match);
        if (!old) { rows.push(await insertOne(x, table, v)); continue; }
        if (q.ignoreDuplicates) continue;
        if (!(await allowed(x, table, "read", old)) || !(await allowed(x, table, "update", old))) throw deny(table);
        rows.push(await updateOne(x, table, old, given));
      }
      break;
    }
    case "update": {
      const patch = clean(table, q.values);
      rows = []; for (const old of await touchable(x, table, q, "update")) rows.push(await updateOne(x, table, old, patch));
      break;
    }
    case "delete": {
      rows = await touchable(x, table, q, "delete");
      for (const r of rows) {
        await HOOKS.before(x, table, "delete", null, r);
        await x.db.collection(table).deleteOne({ _id: r._id });
        for (const [child, col, key] of CASCADE[table] || []) await x.db.collection(child).deleteMany({ [col]: r[key] });
        await HOOKS.after(x, table, "delete", null, r);
        announce(table, "DELETE", null, r);
      }
      break;
    }
    default: throw new DbError("Unknown action", "PGRST100");
  }
  if (!q.returning) return { data: null, count: rows.length };
  /* Returned rows must be readable by this person, as in Postgres. */
  const back = [];
  for (const r of rows) { if (q.op === "delete" || (await allowed(x, table, "read", r))) back.push(out(r, cols)); else if (q.op !== "delete") throw deny(table); }
  return { data: back, count: back.length };
}
