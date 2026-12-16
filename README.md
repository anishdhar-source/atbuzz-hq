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
  - `auth.js`: sign-in (passwords, sessions, emailed sign-in and reset links, Team & access login controls).
- `MONGO_TEST_URI=mongodb://127.0.0.1:27017 npm test` runs the checks on a local MongoDB.

## Hosting (test link first)
Hostinger runs `server.js` (Node 22) from the `mongo` branch. Environment variables, set in Hostinger only, never in this repo:

- `MONGODB_URI`: the connection string from MongoDB Atlas.
- `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`: only for copying the data. The first start copies everything once; `npm run copy` copies it again. Remove the key after the switch.
- `SETUP_CODE`: 12+ characters you make up. Lets the CEO choose the first password once; remove it afterwards.
- `APP_URL`: the address of the new site, used in emailed sign-in and reset links.

## Sign-in
- Only password hashes, session hashes and link hashes are stored. Sessions last 30 days in an httpOnly cookie.
- Supabase passwords can't be carried over: everyone sets a new one once (emailed reset link, or an invite link the CEO / Operations / AM passes on).
- Team & access keeps the old rules: CEO manages anyone; Operations manages team members (not CEO/Operations) and every brand contact; an AM manages their own brands' contacts; only the CEO removes a team member's login; nobody manages their own login there.
- 10 wrong tries for one email from one place (60 per place, 100 per email) means a 15-minute wait. Posts from other sites are refused.
- Changing or resetting a password signs that person out everywhere else. Deactivating someone ends their sessions.

## Phases
1. Server, access rules and data copy. **Done.**
1b. Every database trigger and value rule. **Done.**
2. Sign-in: setup code for the CEO, passwords, emailed links, Team & access. **Done.**
3. The app talks to this server instead of Supabase: the 31 server actions (start/end day, reassign, chat, client portal, billing ...) and live updates.
4. Emails, daily digest, post check, punch sync, Google Calendar.
5. Final copy, Atraski HQ Billing pointed here, switch the domain, Supabase read-only for 2 weeks.

The Atraski CRM stays on Supabase.
