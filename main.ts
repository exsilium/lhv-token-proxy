import { type Ctx, type Deps, handle, keepAliveSweep, parseAccounts } from "./handler.ts";

// ---- static config (env-overridable) ---------------------------------------
const AUTH_URL = Deno.env.get("LHV_AUTH_URL") ?? "https://auth.lhv.ai/oauth2/token";
const API_BASE = Deno.env.get("LHV_API_BASE") ?? "https://api.lhv.ai";
const CLIENT_ID = Deno.env.get("LHV_CLIENT_ID") ?? "api-access";
const PORT = Number(Deno.env.get("PORT") ?? "8080");
const ACCOUNTS_PATH = Deno.env.get("ACCOUNTS_PATH") ?? "/config/accounts.json";
const NTFY_URL = Deno.env.get("NTFY_URL");
// Proactively refresh an idle context this often so its rotating refresh token
// never lapses (LHV expires an unused RT after ~30 days). 0 disables. Default 5 days.
const KEEPALIVE_SEC = Number(Deno.env.get("KEEPALIVE_INTERVAL_SEC") ?? String(5 * 24 * 60 * 60));
// Structured per-request debug logging to the container console. Enable with
// DEBUG=1 (or LOG_LEVEL=debug) to see request/response/token lines — including
// the exact upstream response byte size, which distinguishes proxy behaviour
// from a caller-side response-size cap. Off by default (quiet console).
const DEBUG = /^(1|true|yes|on|debug)$/i.test(
  Deno.env.get("DEBUG") ?? Deno.env.get("LOG_LEVEL") ?? "",
);

// ---- account-context config -------------------------------------------------
// accounts.json shape:
// { "key_AAA...": { "refresh_token": "...", "label": "Account A" }, ... }
const contexts = new Map<string, Ctx>();

function loadAccounts(): void {
  const next = parseAccounts(Deno.readTextFileSync(ACCOUNTS_PATH));
  contexts.clear();
  for (const [k, v] of next) contexts.set(k, v); // mutate the SHARED map in place
  console.log(
    `loaded ${contexts.size} account context(s): ` +
      [...contexts.values()].map((c) => c.label).join(", "),
  );
}
loadAccounts();

// Hot-reload config on SIGHUP (so an external RT edit needs no container restart).
// loadAccounts() mutates the same Map the server closes over, so the reload is seen live.
try {
  Deno.addSignalListener("SIGHUP", () => {
    console.log("SIGHUP: reloading accounts");
    loadAccounts();
  });
} catch {
  /* signals not available on all platforms */
}

// ---- persist a rotated refresh token back to accounts.json ------------------
// LHV returns a NEW refresh_token on every refresh; if we don't save it, the next refresh
// (using the now-stale RT) fails. Write atomically: temp file in the same dir, then rename.
async function persist(key: string, refreshToken: string): Promise<void> {
  const raw = JSON.parse(await Deno.readTextFile(ACCOUNTS_PATH)) as Record<
    string,
    { refresh_token: string; label?: string }
  >;
  raw[key] = { ...(raw[key] ?? {}), refresh_token: refreshToken };
  const tmp = `${ACCOUNTS_PATH}.tmp`;
  await Deno.writeTextFile(tmp, JSON.stringify(raw, null, 2) + "\n");
  await Deno.rename(tmp, ACCOUNTS_PATH);
}

// ---- optional ntfy alert (see §9) ------------------------------------------
function alert(message: string): void {
  if (!NTFY_URL) return;
  fetch(NTFY_URL, {
    method: "POST",
    headers: { "Title": "LHV proxy: attention needed", "Priority": "high", "Tags": "warning" },
    body: message,
  }).catch(() => {});
}

// ---- optional structured debug logger --------------------------------------
// Emits one compact, greppable line per event. Never logs proxy keys, refresh
// tokens or access tokens — only non-secret metadata (labels, paths, sizes).
function debug(event: string, fields: Record<string, unknown>): void {
  const parts = Object.entries(fields)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`);
  console.log(`${new Date().toISOString()} [debug] ${event} ${parts.join(" ")}`);
}

const deps: Deps = {
  fetch,
  now: Date.now,
  authUrl: AUTH_URL,
  apiBase: API_BASE,
  clientId: CLIENT_ID,
  persist,
  alert,
  debug: DEBUG ? debug : undefined,
};

console.log(`lhv-token-proxy listening on :${PORT}`);
console.log(
  DEBUG
    ? "debug logging ENABLED (per-request request/response/token lines)"
    : "debug logging disabled (set DEBUG=1 to enable per-request logs)",
);

// ---- proactive keep-alive (see README: refresh-token chain) ----------------
// Refresh each idle context on a long timer so the rotating RT chain never
// lapses even with zero inbound traffic. Live traffic updates each context's
// lastRefreshAt, so the sweep only refreshes accounts that have actually gone
// idle. The check cadence is capped at 24h — cheap, and it keeps the interval
// under setInterval's ~24.8-day maximum. Set KEEPALIVE_INTERVAL_SEC=0 to disable.
if (KEEPALIVE_SEC > 0) {
  const maxIdleMs = KEEPALIVE_SEC * 1000;
  const checkMs = Math.min(maxIdleMs, 24 * 60 * 60 * 1000);
  setInterval(() => {
    keepAliveSweep(contexts, deps, maxIdleMs).catch((e) =>
      console.error(`keep-alive sweep error: ${e}`)
    );
  }, checkMs);
  console.log(
    `proactive keep-alive: refresh contexts idle > ${KEEPALIVE_SEC}s ` +
      `(checked every ${Math.round(checkMs / 1000)}s)`,
  );
} else {
  console.log("proactive keep-alive disabled (KEEPALIVE_INTERVAL_SEC=0)");
}

Deno.serve({ port: PORT, hostname: "0.0.0.0" }, (req) => handle(req, contexts, deps));
