/* Calendar import (was the calendar-fetch function): read a Google Sheet, or an Excel / CSV file on Google Drive,
   and hand the rows back to the browser for preview. Nothing is stored.
   The .xlsx reader below is built in (an .xlsx is a zip of XML files), so no outside spreadsheet package is needed. */
import zlib from "node:zlib";

const MAX = 8 * 1024 * 1024, MAX_ROWS = 1500, MAX_COLS = 40, MAX_SHEETS = 24, DAY = 86400000, UNZIP_MAX = 64 * 1024 * 1024;
export class SheetError extends Error { constructor(message, code = "bad", status = 400) { super(message); this.code = code; this.status = status; } }

/* Which file to download for a pasted link, or why it can't be used. */
export function downloadUrl(raw) {
  let u;
  try { u = new URL(String(raw || "").trim()); } catch { throw new SheetError("That doesn't look like a link"); }
  const h = u.hostname.toLowerCase();
  if (/(^|\.)canva\.(com|link|site)$/.test(h))
    throw new SheetError("Canva designs can't be read automatically. Open the Canva calendar, select the table, copy it (Ctrl/Cmd + C) and paste it in the box below.", "canva");
  if (u.protocol !== "https:" || !/^(docs|drive)\.google\.com$/.test(h)) throw new SheetError("Use a Google Sheets link, or an Excel / CSV file saved on Google Drive", "host");
  const id = u.pathname.match(/\/d\/([A-Za-z0-9_-]{10,})/)?.[1] || u.searchParams.get("id") || "";
  if (!/^[A-Za-z0-9_-]{10,}$/.test(id)) throw new SheetError("Couldn't find the file in that link");
  if (h === "docs.google.com" && u.pathname.startsWith("/spreadsheets/")) return `https://docs.google.com/spreadsheets/d/${id}/export?format=xlsx`;
  if (h === "docs.google.com") throw new SheetError("That's a Google Doc or Slides file. Use the Google Sheet or Excel file of the calendar", "doc");
  return `https://drive.google.com/uc?export=download&id=${id}&confirm=t`;
}

/* ---------- zip ---------- */
function unzip(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new SheetError("Couldn't read this file. Use .xlsx, .csv or a Google Sheet");
  const n = buf.readUInt16LE(e + 10), files = new Map();
  let p = buf.readUInt32LE(e + 16), total = 0;
  for (let i = 0; i < n; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nl = buf.readUInt16LE(p + 28), el = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nl);
    p += 46 + nl + el + cl;
    if (!/^xl\/(workbook\.xml|sharedStrings\.xml|styles\.xml|worksheets\/sheet\d+\.xml|_rels\/workbook\.xml\.rels)$/.test(name)) continue;
    total += usize;
    if (total > UNZIP_MAX) throw new SheetError("The file is too big. Copy the month's rows and paste them instead");
    const start = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28), data = buf.subarray(start, start + csize);
    files.set(name, (method === 0 ? data : zlib.inflateRawSync(data, { maxOutputLength: UNZIP_MAX })).toString("utf8"));
  }
  return files;
}

/* ---------- xml bits ---------- */
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unxml = s => String(s).replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, k) => k[0] === "#" ? String.fromCodePoint(k[1] === "x" || k[1] === "X" ? parseInt(k.slice(2), 16) : +k.slice(1)) : ENT[k.toLowerCase()]);
const attr = (tag, a) => { const m = tag.match(new RegExp(`\\s${a}="([^"]*)"`)); return m ? unxml(m[1]) : null; };
const texts = xml => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t(?:\s[^>]*)?\/>/g)].map(m => unxml(m[1] || "")).join("");
const colNum = ref => { let n = 0; for (const ch of ref.replace(/\d+$/, "")) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };

/* date formats: the built-in ids, or a custom code with d/m/y/h/s outside quotes and [brackets] */
const DATE_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);
function dateStyles(styles) {
  if (!styles) return [];
  const custom = new Map([...styles.matchAll(/<numFmt\s[^>]*>/g)].map(m => [+attr(m[0], "numFmtId"), attr(m[0], "formatCode") || ""]));
  const xfs = styles.match(/<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/)?.[1] || "";
  return [...xfs.matchAll(/<xf\s[^>]*?\/?>/g)].map(m => {
    const id = +(attr(m[0], "numFmtId") || 0);
    if (DATE_IDS.has(id)) return true;
    const code = (custom.get(id) || "").replace(/"[^"]*"|\[[^\]]*\]|\\./g, "");
    return /[dmyhs]/i.test(code) && !/^general$/i.test(code);
  });
}
const tod = ms => ((ms % DAY) + DAY) % DAY;
const hm = ms => { const s = Math.round(tod(ms) / 60000); return String(Math.floor(s / 60) % 24).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0"); };
/* a spreadsheet date number as "YYYY-MM-DD", "YYYY-MM-DD HH:MM" or (time only) "HH:MM" */
export function cellDate(serial, d1904 = false) {
  if (serial < 1) return hm(Math.round(serial * DAY));
  const at = Math.round((serial + (d1904 ? 1462 : 0) - 25569) * DAY);
  if (tod(at) > 60000) return new Date(at - tod(at)).toISOString().slice(0, 10) + " " + hm(at);
  return new Date(Math.round(at / DAY) * DAY).toISOString().slice(0, 10);
}

export function readXlsx(buf) {
  const f = unzip(buf), wb = f.get("xl/workbook.xml");
  if (!wb) throw new SheetError("Couldn't read this file. Use .xlsx, .csv or a Google Sheet");
  const d1904 = /<workbookPr\s[^>]*date1904="(1|true)"/.test(wb);
  const shared = [...(f.get("xl/sharedStrings.xml") || "").matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => texts(m[1]));
  const isDate = dateStyles(f.get("xl/styles.xml"));
  const rels = new Map([...(f.get("xl/_rels/workbook.xml.rels") || "").matchAll(/<Relationship\s[^>]*>/g)].map(m => [attr(m[0], "Id"), attr(m[0], "Target")]));
  const sheets = [];
  for (const m of [...wb.matchAll(/<sheet\s[^>]*>/g)].slice(0, MAX_SHEETS)) {
    const name = attr(m[0], "name"), target = rels.get(attr(m[0], "r:id")) || "";
    const xml = f.get("xl/" + target.replace(/^\/?xl\//, "").replace(/^\//, ""));
    if (!xml) continue;
    const rows = [];
    for (const r of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      if (rows.length >= MAX_ROWS) break;
      const row = [];
      for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const tag = "<c" + c[1] + ">", ref = attr(tag, "r"), i = ref ? colNum(ref) : row.length;
        if (i >= MAX_COLS) continue;
        const type = attr(tag, "t"), s = +(attr(tag, "s") || 0), inner = c[2] || "";
        const v = inner.match(/<v>([\s\S]*?)<\/v>/)?.[1];
        let val = "";
        if (type === "s") val = shared[+v] ?? "";
        else if (type === "inlineStr") val = texts(inner);
        else if (type === "b") val = v === "1" ? "TRUE" : "FALSE";
        else if (v != null) val = type !== "str" && type !== "e" && isDate[s] && !isNaN(+v) ? cellDate(+v, d1904) : unxml(v);
        while (row.length < i) row.push("");
        row[i] = String(val).slice(0, 2000);
      }
      if (row.some(v => v !== "")) rows.push(row);
    }
    if (rows.length) { const w = Math.max(...rows.map(r => r.length)); sheets.push({ name, rows: rows.map(r => [...r, ...Array(w - r.length).fill("")]) }); }
  }
  return sheets;
}

/* CSV (comma, semicolon or tab), quotes allowed */
export function readCsv(text) {
  text = text.replace(/^﻿/, "");
  const first = text.split(/\r?\n/, 1)[0], sep = [",", ";", "\t"].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; continue; }
    if (ch === '"' && cell === "") q = true;
    else if (ch === sep) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(cell); cell = ""; if (row.some(v => v !== "")) rows.push(row); row = []; if (rows.length >= MAX_ROWS) break; }
    else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); if (row.some(v => v !== "")) rows.push(row); }
  return rows.slice(0, MAX_ROWS).map(r => r.slice(0, MAX_COLS).map(v => v.slice(0, 2000)));
}

export async function fetchCalendar(rawUrl, fetchFn = fetch) {
  const url = downloadUrl(rawUrl);
  let r;
  try { r = await fetchFn(url, { redirect: "follow", signal: AbortSignal.timeout(20000) }); } catch { throw new SheetError("Couldn't reach Google. Try again in a minute", "net", 502); }
  const ct = r.headers.get("content-type") || "";
  if (!r.ok || ct.includes("text/html"))
    throw new SheetError("Google didn't let HQ open this file. In Drive, set Share → General access → \"Anyone with the link\" (Viewer), then try again. Or copy the rows and paste them below.", "private");
  const len = +(r.headers.get("content-length") || 0);
  if (len > MAX) throw new SheetError("The file is too big (over 8 MB). Copy the month's rows and paste them instead");
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX) throw new SheetError("The file is too big (over 8 MB). Copy the month's rows and paste them instead");
  let sheets;
  if (buf.readUInt32LE(0) === 0x04034b50) sheets = readXlsx(buf);
  else if (buf.readUInt32LE(0) === 0xe011cfd0) throw new SheetError("This is an old Excel file (.xls). Open it in Google Sheets or save it as .xlsx, then try again. Or copy the rows and paste them below.");
  else { const rows = readCsv(buf.toString("utf8")); sheets = rows.length ? [{ name: "Sheet1", rows }] : []; }
  if (!sheets.length) throw new SheetError("The file is empty");
  return sheets;
}
