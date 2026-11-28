// After deploying the Worker (see README), paste its address here. No Google or Groq keys live in the app.
// ---- CHANGED 28/11/2026 (see CHANGES.md) ------------------------
// WHY: the old address 'https://haha44.workers.dev' was missing the Worker's name.
// Cloudflare Worker addresses always look like:
//     https://<worker-name>.<your-account-subdomain>.workers.dev
// Our worker name is "accessible-route-api" (see worker/wrangler.toml, line 1).
// !! This new value is a best guess (assumes "haha44" is the account subdomain).
// !! After `npx wrangler deploy`, COPY THE EXACT ADDRESS IT PRINTS and paste it here.
// BEFORE: export const WORKER_URL = 'https://haha44.workers.dev';
export const WORKER_URL = 'https://accessible-route-api.haha44.workers.dev';
// ---- end CHANGED ---------------------------------------------------------------------
export const APP_TOKEN = '';             // same value as the Worker's APP_TOKEN secret (leave '' if you did not set one)

// Route rule: a route is allowed only if its walking time <= FACTOR * the plain fastest route's walking time.
export const FACTOR = 1.5;

export const PENALTY_SEC_PER_MARK_PER_10M = 20; // each mark below 10 adds this many seconds per 10 m of path
export const APPLY_SLOPE_PENALTY = true;        // also penalise gentle-but-not-flat slopes the same way
export const FLAG_BELOW = 8;                    // show a map pin for any spot scoring under this

export const CALLS_PER_MINUTE = 20;      // AI calls per minute (Groq's free tier is about 30)
export const MAX_SAMPLES_PER_ROUTE = 12; // Street View checks per route
export const MIN_SPACING_M = 30;         // never check closer than this