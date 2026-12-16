# At Buzz HQ

Work OS for At Buzz staff and brands. Moving from Supabase to MongoDB Atlas + Hostinger, like Atraski HQ.

- `index.html`: the app (still served from GitHub Pages and running on Supabase until the switch).
- `server/`: the new Express + MongoDB server. It is never served to browsers.
  - `policies.js`: every access rule from the old database, table by table.
  - `ctx.js`: who is asking (role, brands, team, ...).
  - `rest.js`: the data API the app will call, with Postgres meaning for filters and nulls.
  - `hooks.js`: what the old database triggers did (edit limits, shoot lock, task numbers, auto-assigning designers, history, emails), in the same order.
  - `constraints.js`: unique keys, linked rows deleted together, and the value rules (allowed statuses, https links, no pasted images).
  - `migrate.js`: copies the data from Supabase.
- `MONGO_TEST_URI=mongodb://127.0.0.1:27017 npm test` runs the checks on a local MongoDB.

## Hosting (test link first)
Hostinger runs `server.js` (Node 22) from the `mongo` branch. Environment variables, set in Hostinger only, never in this repo:

- `MONGODB_URI`: the connection string from MongoDB Atlas.
- `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`: only for copying the data. The first start copies everything once; `npm run copy` copies it again. Remove the key after the switch.

Until sign-in is built (Phase 2), the server gives no data to anyone.

## Phases
1. Server, access rules and data copy. **Done.**
1b. Every database trigger and value rule. **Done.**
2. Sign-in: CEO sends a link, each person sets a password.
3. The app talks to this server instead of Supabase: the 31 server actions (start/end day, reassign, chat, client portal, billing ...) and live updates.
4. Emails, daily digest, post check, punch sync, Google Calendar.
5. Final copy, Atraski HQ Billing pointed here, switch the domain, Supabase read-only for 2 weeks.

The Atraski CRM stays on Supabase.
