export type Ctx = {
  refresh_token: string;
  label: string;
  accessToken?: string;
  accessExp?: number;
  lastRefreshAt?: number; // when the RT was last rotated (drives proactive keep-alive)
  refreshing?: Promise<void>; // in-flight de-dupe guard (see ensureToken)
};

export type Deps = {
  fetch: typeof fetch; // injectable — fake it in tests
  now: () => number; // injectable clock
  authUrl: string;
  apiBase: string;
  clientId: string;
  persist: (key: string, refreshToken: string) => Promise<void>; // save rotated RT
  alert?: (message: string) => void; // optional ntfy hook (§9)
  debug?: (event: string, fields: Record<string, unknown>) => void; // optional structured debug log
};

// --- pure: parse accounts.json text into a context map ----------------------
export function parseAccounts(text: string): Map<string, Ctx> {
  const raw = JSON.parse(text) as Record<string, { refresh_token: string; label?: string }>;
  const m = new Map<string, Ctx>();
  for (const [key, v] of Object.entries(raw)) {
    if (!v?.refresh_token) throw new Error(`account '${key}' missing refresh_token`);
    m.set(key, { refresh_token: v.refresh_token, label: v.label ?? key.slice(0, 6) });
  }
  return m;
}

// --- pure: resolve the proxy key from headers -------------------------------
export function resolveKey(headers: Headers): string | undefined {
  const x = headers.get("X-Proxy-Key");
  if (x) return x;
  const auth = headers.get("Authorization");
  if (auth?.startsWith("Bearer ")) return auth.slice(7);
  return undefined;
}

// --- pure: is the cached access token still good? (60s skew) ----------------
export function tokenValid(ctx: Ctx, now: number): boolean {
  return !!ctx.accessToken && now < (ctx.accessExp ?? 0) - 60_000;
}

// --- refresh + persist rotated RT (uses injected fetch/clock/persist) -------
export async function refresh(key: string, ctx: Ctx, d: Deps): Promise<void> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: ctx.refresh_token,
    client_id: d.clientId,
  });
  const res = await d.fetch(d.authUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) {
    // 400 invalid_grant => this account's RT chain is broken; browser re-login required (§9).
    throw new Error(`[${ctx.label}] refresh failed ${res.status}: ${await res.text()}`);
  }
  const j = await res.json();
  const prevRt = ctx.refresh_token;
  ctx.accessToken = j.access_token;
  ctx.accessExp = d.now() + ((j.expires_in ?? 899) * 1000);
  ctx.lastRefreshAt = d.now(); // record the rotation time for the keep-alive sweep

  const rotated = !!(j.refresh_token && j.refresh_token !== prevRt);
  d.debug?.("token_refreshed", {
    label: ctx.label,
    expiresInSec: j.expires_in ?? 899,
    rotated,
  });

  // LHV ROTATES the refresh token — persist the new one or the next refresh fails.
  if (rotated) {
    ctx.refresh_token = j.refresh_token;
    try {
      await d.persist(key, j.refresh_token);
    } catch (e) {
      // Keep serving with the in-memory RT, but surface it: a restart would otherwise fall
      // back to the stale, now-invalid RT on disk.
      console.error(`[${ctx.label}] failed to persist rotated refresh token: ${e}`);
      d.alert?.(`Could not save rotated refresh token for ${ctx.label} — check disk/mount.`);
    }
  }
}

// --- de-dupe concurrent refreshes for a single context ----------------------
function refreshOnce(key: string, ctx: Ctx, d: Deps): Promise<void> {
  if (ctx.refreshing) return ctx.refreshing; // a refresh is already running
  ctx.refreshing = refresh(key, ctx, d).finally(() => {
    ctx.refreshing = undefined;
  });
  return ctx.refreshing;
}

// --- ensure a valid token, de-duping concurrent refreshes -------------------
export function ensureToken(key: string, ctx: Ctx, d: Deps): Promise<void> {
  if (tokenValid(ctx, d.now())) return Promise.resolve();
  return refreshOnce(key, ctx, d);
}

// --- proactive keep-alive: refresh contexts that have gone idle -------------
// LHV expires an *unused* refresh token after a fixed window (~30 days). A proxy
// with little or no traffic could let that window lapse and break the RT chain.
// Run from a timer (main.ts), this force-refreshes any context whose RT has not
// been rotated within `maxIdleMs`, keeping the chain alive without traffic and
// surfacing an already-broken chain promptly via the alert hook. Errors are
// isolated per context so one broken account can't stop the others' keep-alive.
export async function keepAliveSweep(
  contexts: Map<string, Ctx>,
  d: Deps,
  maxIdleMs: number,
): Promise<void> {
  const now = d.now();
  const due = [...contexts.entries()].filter(
    ([, ctx]) => now - (ctx.lastRefreshAt ?? 0) >= maxIdleMs,
  );
  await Promise.allSettled(due.map(async ([key, ctx]) => {
    try {
      await refreshOnce(key, ctx, d);
    } catch (e) {
      const msg = String(e);
      console.error(`[${ctx.label}] keep-alive refresh failed: ${msg}`);
      if (msg.includes("invalid_grant")) {
        d.alert?.(
          `Refresh token expired for ${ctx.label}. Browser re-login + update accounts.json.`,
        );
      }
    }
  }));
}

// --- pure: Content-Type to send upstream for a request body -----------------
// Without an explicit header, fetch() labels a string body text/plain, which the
// LHV API rejects with 415. Keep a specific caller type; when it is missing or
// the generic text/plain default but the body is JSON, send application/json.
export function upstreamContentType(incoming: string | null, body: string): string {
  const type = incoming?.split(";")[0].trim().toLowerCase();
  if (type && type !== "text/plain") return incoming!;
  try {
    JSON.parse(body);
    return "application/json";
  } catch {
    return incoming ?? "application/json";
  }
}

// --- the whole request handler, as a pure-ish function ----------------------
export async function handle(
  req: Request,
  contexts: Map<string, Ctx>,
  d: Deps,
): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/health") {
    return Response.json({
      ok: true,
      contexts: [...contexts.values()].map((x) => ({
        label: x.label,
        hasToken: !!x.accessToken,
        secondsToExpiry: x.accessExp
          ? Math.max(0, Math.round((x.accessExp - d.now()) / 1000))
          : null,
      })),
    });
  }

  const key = resolveKey(req.headers);
  const ctx = key ? contexts.get(key) : undefined;
  if (!key || !ctx) {
    d.debug?.("forbidden", {
      method: req.method,
      path: url.pathname,
      hasKey: !!key,
    });
    return new Response("forbidden: unknown or missing proxy key", { status: 403 });
  }

  try {
    await ensureToken(key, ctx, d);
  } catch (e) {
    d.debug?.("upstream_auth_failed", { label: ctx.label, path: url.pathname, detail: String(e) });
    if (String(e).includes("invalid_grant")) {
      d.alert?.(`Refresh token expired for ${ctx.label}. Browser re-login + update accounts.json.`);
    }
    return Response.json({ error: "upstream_auth_failed", detail: String(e) }, { status: 502 });
  }

  const startedAt = d.now();
  d.debug?.("request", {
    method: req.method,
    path: url.pathname,
    query: url.search || undefined,
    label: ctx.label,
  });

  const body = ["GET", "HEAD"].includes(req.method) ? undefined : await req.text();
  const headers: Record<string, string> = {
    "Authorization": `Bearer ${ctx.accessToken}`,
    "Accept": "application/json",
  };
  if (body) headers["Content-Type"] = upstreamContentType(req.headers.get("Content-Type"), body);

  const upstream = await d.fetch(d.apiBase + url.pathname + url.search, {
    method: req.method,
    headers,
    body,
  });
  const durationMs = d.now() - startedAt;
  const contentType = upstream.headers.get("Content-Type") ?? "application/json";

  // With debug on, buffer the upstream body so we can log the EXACT number of
  // bytes the proxy returns. This is the definitive check that the proxy
  // forwards the full payload — if the caller still sees a shorter body, the
  // truncation is happening on the caller/tool side (e.g. an integration
  // response-size cap), not here. Without debug we stream straight through
  // (zero-copy, no buffering) exactly as before.
  if (d.debug) {
    const buf = await upstream.arrayBuffer();
    d.debug("response", {
      label: ctx.label,
      path: url.pathname,
      status: upstream.status,
      contentType,
      upstreamContentLength: upstream.headers.get("Content-Length") ?? undefined,
      bytes: buf.byteLength,
      durationMs,
    });
    return new Response(buf, {
      status: upstream.status,
      headers: { "Content-Type": contentType },
    });
  }

  return new Response(upstream.body, {
    status: upstream.status,
    headers: { "Content-Type": contentType },
  });
}
