import { type Ctx, type Deps, handle, parseAccounts } from "./handler.ts";

// ---- static config (env-overridable) ---------------------------------------
const AUTH_URL = Deno.env.get("LHV_AUTH_URL") ?? "https://auth.lhv.ai/oauth2/token";
const API_BASE = Deno.env.get("LHV_API_BASE") ?? "https://api.lhv.ai";
const CLIENT_ID = Deno.env.get("LHV_CLIENT_ID") ?? "api-access";
const PORT = Number(Deno.env.get("PORT") ?? "8080");
const ACCOUNTS_PATH = Deno.env.get("ACCOUNTS_PATH") ?? "/config/accounts.json";
const NTFY_URL = Deno.env.get("NTFY_URL");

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

const deps: Deps = {
  fetch,
  now: Date.now,
  authUrl: AUTH_URL,
  apiBase: API_BASE,
  clientId: CLIENT_ID,
  persist,
  alert,
};

console.log(`lhv-token-proxy listening on :${PORT}`);
Deno.serve({ port: PORT, hostname: "0.0.0.0" }, (req) => handle(req, contexts, deps));
