/* At Buzz HQ: the browser side of the new server.
   It gives the app the same calls it made to Supabase (window.supabase.createClient → from / rpc / auth /
   functions / channel), so index.html stays the same; everything goes to this site's /api instead.
   Sign-in is a httpOnly cookie, so no keys or tokens live in the page. */
(function () {
  "use strict";
  const api = async (path, body, method = "POST") => {
    let r;
    try {
      r = await fetch("/api" + path, { method, credentials: "same-origin", headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (e) { return { status: 0, json: { data: null, error: { message: "Network error: failed to fetch", code: "NET" } } }; }
    let json = null; try { json = await r.json(); } catch (e) { json = null; }
    return { status: r.status, json: json || {} };
  };
  const errOf = (st, j) => j && j.error ? (typeof j.error === "string" ? { message: j.error } : j.error) : st >= 400 || st === 0 ? { message: "The server didn't answer. Try again.", code: String(st) } : null;

  /* ---------- from(table): the query builder ---------- */
  class Query {
    constructor(table) { this.q = { table, op: "select", filters: [], or: [], order: [], select: "*" }; this.mode = null; }
    _f(col, op, val) { this.q.filters.push([col, op, val]); return this; }
    select(cols, opts) {
      if (this.q.op === "select") { this.q.select = cols || "*"; if (opts && opts.head) this.q.head = true; if (opts && opts.count) this.q.count = opts.count; }
      else { this.q.returning = true; this.q.select = cols || "*"; }
      return this;
    }
    insert(values) { this.q.op = "insert"; this.q.values = values; return this; }
    update(values) { this.q.op = "update"; this.q.values = values; return this; }
    upsert(values, opts) { this.q.op = "upsert"; this.q.values = values; if (opts && opts.onConflict) this.q.onConflict = opts.onConflict; if (opts && opts.ignoreDuplicates) this.q.ignoreDuplicates = true; return this; }
    delete() { this.q.op = "delete"; return this; }
    eq(c, v) { return this._f(c, "eq", v); } neq(c, v) { return this._f(c, "neq", v); }
    gt(c, v) { return this._f(c, "gt", v); } gte(c, v) { return this._f(c, "gte", v); }
    lt(c, v) { return this._f(c, "lt", v); } lte(c, v) { return this._f(c, "lte", v); }
    like(c, v) { return this._f(c, "like", v); } ilike(c, v) { return this._f(c, "ilike", v); }
    is(c, v) { return this._f(c, "is", v); } in(c, v) { return this._f(c, "in", v); }
    contains(c, v) { return this._f(c, "cs", v); }
    not(c, op, v) { return this._f(c, "not." + op, v); }
    match(obj) { for (const k in obj) this.eq(k, obj[k]); return this; }
    or(s) { this.q.or.push(s); return this; }
    order(c, o) { this.q.order.push([c, !(o && o.ascending === false), o && o.nullsFirst != null ? !!o.nullsFirst : undefined]); return this; }
    limit(n) { this.q.limit = n; return this; }
    range(a, b) { this.q.offset = a; this.q.limit = b - a + 1; return this; }
    single() { this.mode = "single"; return this; }
    maybeSingle() { this.mode = "maybe"; return this; }
    async run() {
      const { status, json } = await api("/rest", this.q);
      let error = errOf(status, json), data = error ? null : json.data ?? null;
      if (!error && this.mode) {
        const list = Array.isArray(data) ? data : data == null ? [] : [data];
        if (list.length > 1 || (this.mode === "single" && list.length === 0)) { error = { message: "JSON object requested, multiple (or no) rows returned", code: "PGRST116" }; data = null; }
        else data = list[0] ?? null;
      }
      return { data, error, count: json.count ?? null, status };
    }
    then(ok, bad) { return this.run().then(ok, bad); }
  }

  /* ---------- auth ---------- */
  const listeners = new Set();
  let session = null, resetToken = null;
  const emit = (ev, s) => listeners.forEach(f => { try { f(ev, s); } catch (e) { console.error(e); } });
  const mkSession = email => ({ user: { email }, access_token: "cookie" });
  const meNow = async () => { const { json } = await api("/me", undefined, "GET"); return json && json.me ? mkSession(json.me.email) : null; };
  const clean = () => history.replaceState(null, "", location.pathname + location.hash);
  /* Links from emails: ?signin=… signs in, ?reset=… opens "Choose a password". */
  const params = new URLSearchParams(location.search), signinTok = params.get("signin"), resetTok = params.get("reset");
  const ready = (async () => {
    if (signinTok) { clean(); const { status, json } = await api("/use-link", { token: signinTok }); if (status >= 400) setTimeout(() => alert(errOf(status, json).message), 300); }
    if (resetTok) {
      clean();
      const { status, json } = await api("/link-who", { token: resetTok });
      if (status < 400 && json.email) { resetToken = resetTok; session = mkSession(json.email); emit("PASSWORD_RECOVERY", session); return; }
      setTimeout(() => alert(errOf(status, json).message), 300);
    }
    session = await meNow();
  })();
  const auth = {
    async getSession() { await ready; return { data: { session }, error: null }; },
    onAuthStateChange(fn) { listeners.add(fn); return { data: { subscription: { unsubscribe: () => listeners.delete(fn) } } }; },
    async signInWithPassword({ email, password }) {
      const { status, json } = await api("/login", { email, password });
      if (status >= 400) return { data: null, error: { message: status === 401 ? "Invalid login credentials" : errOf(status, json).message } };
      session = await meNow(); emit("SIGNED_IN", session); return { data: { session }, error: null };
    },
    async signInWithOtp({ email }) { const { status, json } = await api("/send-link", { email }); return { data: {}, error: status >= 400 ? errOf(status, json) : null }; },
    async resetPasswordForEmail(email) { const { status, json } = await api("/forgot", { email }); return { data: {}, error: status >= 400 ? errOf(status, json) : null }; },
    async updateUser({ password }) {
      const r = resetToken ? await api("/reset", { token: resetToken, password }) : await api("/password", { password });
      if (r.status >= 400) return { data: null, error: errOf(r.status, r.json) };
      resetToken = null;
      const s = await meNow(); if (session && s) session.user.email = s.user.email; else session = s;
      return { data: { user: session && session.user }, error: null };
    },
    async signOut() { await api("/logout", {}); session = null; emit("SIGNED_OUT", null); return { error: null }; },
  };

  /* ---------- live updates (was postgres_changes) ---------- */
  class Channel {
    constructor() { this.handlers = []; this.es = null; }
    on(kind, filter, fn) { this.handlers.push({ table: filter && filter.table, event: (filter && filter.event) || "*", fn }); return this; }
    subscribe(status) {
      const es = new EventSource("/api/live", { withCredentials: true }); this.es = es;
      es.onopen = () => status && status("SUBSCRIBED");
      es.onmessage = m => { let p; try { p = JSON.parse(m.data); } catch (e) { return; }
        for (const h of this.handlers) if ((!h.table || h.table === p.table) && (h.event === "*" || h.event === p.eventType)) h.fn(p); };
      /* the app reconnects by itself, with its own back-off */
      es.onerror = () => { es.close(); status && status("CHANNEL_ERROR"); };
      return this;
    }
    unsubscribe() { if (this.es) this.es.close(); this.es = null; }
  }

  function createClient() {
    return {
      from: t => new Query(t),
      async rpc(name, args) { const { status, json } = await api("/rpc/" + encodeURIComponent(name), args || {}); const error = errOf(status, json); return { data: error ? null : json.data ?? null, error }; },
      auth,
      functions: {
        async invoke(name, opts) {
          const path = name === "admin-users" ? "/logins" : "/fn/" + encodeURIComponent(name);
          const { status, json } = await api(path, (opts && opts.body) || {});
          if (status >= 400 || (json && json.error && json.data === null)) {
            const message = errOf(status, json).message;
            return { data: null, error: { message, context: { json: async () => (json && typeof json.error === "string" ? json : { error: message }) } } };
          }
          return { data: json, error: null };
        },
      },
      channel: () => new Channel(),
      removeChannel(ch) { if (ch) ch.unsubscribe(); },
    };
  }
  window.supabase = { createClient };
})();
