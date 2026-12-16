/* Starts At Buzz HQ. MONGODB_URI, SETUP_CODE, APP_URL, the email / schedule keys (see .env.example)
   (and, for the one-time copy, SUPABASE_URL / SUPABASE_SERVICE_KEY)
   are set in Hostinger's environment variables, never in this repo. */
import { createApp } from "./server/app.js";
import { jobsConfig } from "./server/jobs.js";
const app = createApp({ uri: process.env.MONGODB_URI, dbName: process.env.MONGODB_DB || "atbuzz_hq", supabase: { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_KEY },
  setupCode: process.env.SETUP_CODE || "", appUrl: process.env.APP_URL || "", jobs: jobsConfig(process.env) });
const port = process.env.PORT || 3000;
app.listen(port, () => console.log("At Buzz HQ is running on port " + port));
