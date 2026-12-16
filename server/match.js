/* Which live social post belongs to which planned HQ post (same rules as the old check-posts function). No network here.
   post:  { id, date:"YYYY-MM-DD", post_time:"HH:MM"|null, platform, format, caption, tz }
   media: { id, url, ts: ISO string, type: IMAGE|VIDEO|REELS|CAROUSEL_ALBUM|null, caption } */
export function zonedMs(date, hmText, tz) {
  /* the UTC time of local date+time in tz */
  const [y, mo, d] = date.split("-").map(Number), [h, mi] = (hmText || "12:00").split(":").map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    .formatToParts(new Date(guess)).reduce((o, p) => (o[p.type] = p.value, o), {});
  const asLocal = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
  return guess - (asLocal - guess);
}
export const localDate = (ms, tz) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
const KIND = { Reel: "video", Video: "video", Motion: "video", Carousel: "carousel", Static: "image", Story: "image", "Banner / ad creative": "image", "Text post": "image" };
const MKIND = { VIDEO: "video", REELS: "video", CAROUSEL_ALBUM: "carousel", IMAGE: "image" };
const words = s => new Set(String(s || "").toLowerCase().replace(/[^a-z0-9ऀ-ॿ ]+/g, " ").split(/\s+/).filter(w => w.length > 3));
function overlap(a, b) { const A = words(a), B = words(b); if (!A.size || !B.size) return 0; let n = 0; for (const w of A) if (B.has(w)) n++; return n / Math.min(A.size, B.size); }

/* score one pair, or null if they can't be the same post */
export function score(post, m) {
  const t = Date.parse(m.ts); if (!t) return null;
  const tz = post.tz || "Asia/Kolkata";
  let s = 0;
  if (post.post_time) {
    const diffH = (t - zonedMs(post.date, post.post_time, tz)) / 36e5;
    if (diffH < -3 || diffH > 18) return null;          /* posted up to 3 h early or the same evening/night late */
    s += 3 - Math.min(3, Math.abs(diffH) / 2);           /* closer to the planned time = better */
  } else {
    if (localDate(t, tz) !== post.date) return null;     /* no time planned: same day */
    s += 1;
  }
  const pk = KIND[post.format], mk = MKIND[m.type];
  if (pk && mk) { if (pk === mk) s += 2; else if (!(pk === "image" && mk === "carousel")) s -= 2; }
  s += 2 * overlap(post.caption, m.caption);
  return s;
}
/* best one-to-one assignment: each live post used once, each planned post gets at most one */
export function matchPosts(posts, media, used = new Set()) {
  const pairs = [];
  for (const p of posts) for (const m of media) { if (used.has(m.id)) continue; const sc = score(p, m); if (sc != null && sc > 0) pairs.push({ p, m, sc }); }
  pairs.sort((a, b) => b.sc - a.sc);
  const doneP = new Set(), doneM = new Set(used), out = [];
  for (const x of pairs) { if (doneP.has(x.p.id) || doneM.has(x.m.id)) continue; doneP.add(x.p.id); doneM.add(x.m.id); out.push({ post: x.p, media: x.m, score: Math.round(x.sc * 10) / 10 }); }
  return out;
}
