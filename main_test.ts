import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  type Ctx,
  type Deps,
  ensureToken,
  handle,
  keepAliveSweep,
  parseAccounts,
  refresh,
  resolveKey,
  tokenValid,
  upstreamContentType,
} from "./handler.ts";

// ---- test doubles ----------------------------------------------------------
function fakeFetch(responses: Response[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn = ((url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const next = responses.shift();
    if (!next) throw new Error("fakeFetch: no more queued responses");
    return Promise.resolve(next);
  }) as unknown as typeof fetch;
  return { fn, calls };
}

function fakePersist() {
  const saved: { key: string; rt: string }[] = [];
  const fn = (key: string, rt: string) => {
    saved.push({ key, rt });
    return Promise.resolve();
  };
  return { fn, saved };
}

const FIXED_NOW = 1_700_000_000_000; // fixed clock for deterministic expiry math

function deps(
  fetchFn: typeof fetch,
  now = FIXED_NOW,
  persist: Deps["persist"] = () => Promise.resolve(),
): Deps {
  return {
    fetch: fetchFn,
    now: () => now,
    authUrl: "https://auth.test/oauth2/token",
    apiBase: "https://api.test",
    clientId: "api-access",
    persist,
  };
}

function tokenResponse(access = "AT-123", expiresIn = 899, refreshToken?: string) {
  const body: Record<string, unknown> = { access_token: access, expires_in: expiresIn };
  if (refreshToken) body.refresh_token = refreshToken;
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

// ---- parseAccounts ---------------------------------------------------------
Deno.test("parseAccounts builds map and defaults label", () => {
  const m = parseAccounts(JSON.stringify({
    key_a: { refresh_token: "RTA", label: "Personal" },
    key_b: { refresh_token: "RTB" },
  }));
  assertEquals(m.size, 2);
  assertEquals(m.get("key_a")!.label, "Personal");
  assertEquals(m.get("key_b")!.label, "key_b"); // label defaults to key.slice(0, 6)
  assertEquals(m.get("key_b")!.refresh_token, "RTB");
});

Deno.test("parseAccounts rejects a context missing refresh_token", () => {
  assertThrows(() => parseAccounts(JSON.stringify({ bad: { label: "x" } })));
});

// ---- resolveKey ------------------------------------------------------------
Deno.test("resolveKey prefers X-Proxy-Key", () => {
  const h = new Headers({ "X-Proxy-Key": "K1", "Authorization": "Bearer K2" });
  assertEquals(resolveKey(h), "K1");
});
Deno.test("resolveKey falls back to bearer", () => {
  assertEquals(resolveKey(new Headers({ "Authorization": "Bearer K2" })), "K2");
});
Deno.test("resolveKey returns undefined when absent", () => {
  assertEquals(resolveKey(new Headers()), undefined);
});

// ---- tokenValid (60s skew) -------------------------------------------------
Deno.test("tokenValid: fresh token is valid", () => {
  const ctx: Ctx = {
    refresh_token: "r",
    label: "l",
    accessToken: "a",
    accessExp: FIXED_NOW + 300_000,
  };
  assert(tokenValid(ctx, FIXED_NOW));
});
Deno.test("tokenValid: within 60s of expiry is treated invalid", () => {
  const ctx: Ctx = {
    refresh_token: "r",
    label: "l",
    accessToken: "a",
    accessExp: FIXED_NOW + 30_000,
  };
  assertEquals(tokenValid(ctx, FIXED_NOW), false);
});
Deno.test("tokenValid: no token is invalid", () => {
  assertEquals(tokenValid({ refresh_token: "r", label: "l" }, FIXED_NOW), false);
});

// ---- refresh ---------------------------------------------------------------
Deno.test("refresh caches access token and sets expiry from injected clock", async () => {
  const { fn, calls } = fakeFetch([tokenResponse("AT-xyz", 899)]);
  const ctx: Ctx = { refresh_token: "RT1", label: "Personal" };
  await refresh("key_a", ctx, deps(fn));
  assertEquals(ctx.accessToken, "AT-xyz");
  assertEquals(ctx.accessExp, FIXED_NOW + 899_000);
  assertEquals(calls.length, 1);
  assertEquals(calls[0].url, "https://auth.test/oauth2/token");
  const body = String(calls[0].init!.body);
  assert(body.includes("grant_type=refresh_token"));
  assert(body.includes("refresh_token=RT1"));
  assert(body.includes("client_id=api-access"));
});

Deno.test("refresh persists a rotated refresh token and updates the ctx", async () => {
  const { fn } = fakeFetch([tokenResponse("AT", 899, "RT-new")]);
  const { fn: pfn, saved } = fakePersist();
  const ctx: Ctx = { refresh_token: "RT-old", label: "Personal" };
  await refresh("k", ctx, deps(fn, FIXED_NOW, pfn));
  assertEquals(ctx.refresh_token, "RT-new");
  assertEquals(saved, [{ key: "k", rt: "RT-new" }]);
});

Deno.test("refresh does NOT persist when no refresh_token is returned", async () => {
  const { fn } = fakeFetch([tokenResponse("AT", 899)]); // no refresh_token field
  const { fn: pfn, saved } = fakePersist();
  const ctx: Ctx = { refresh_token: "RT", label: "Personal" };
  await refresh("k", ctx, deps(fn, FIXED_NOW, pfn));
  assertEquals(ctx.refresh_token, "RT");
  assertEquals(saved.length, 0);
});

Deno.test("refresh throws on 400 (the invalid_grant / re-login path)", async () => {
  const bad = new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
  const { fn } = fakeFetch([bad]);
  const ctx: Ctx = { refresh_token: "RTexpired", label: "Business" };
  await assertRejects(() => refresh("k", ctx, deps(fn)), Error, "[Business] refresh failed 400");
});

Deno.test("refresh records lastRefreshAt from the injected clock", async () => {
  const { fn } = fakeFetch([tokenResponse("AT", 899, "RT-new")]);
  const ctx: Ctx = { refresh_token: "RT", label: "P" };
  await refresh("k", ctx, deps(fn));
  assertEquals(ctx.lastRefreshAt, FIXED_NOW);
});

// ---- ensureToken de-dupe ---------------------------------------------------
Deno.test("ensureToken de-dupes concurrent refreshes into one auth call", async () => {
  const { fn, calls } = fakeFetch([tokenResponse("AT", 899, "RT-new")]); // ONE auth response only
  const ctx: Ctx = { refresh_token: "RT", label: "P" };
  const d = deps(fn);
  await Promise.all([
    ensureToken("k", ctx, d),
    ensureToken("k", ctx, d),
    ensureToken("k", ctx, d),
  ]);
  assertEquals(calls.length, 1); // three callers, single refresh
});

// ---- keepAliveSweep --------------------------------------------------------
const DAY = 86_400_000;

Deno.test("keepAliveSweep refreshes a context idle beyond the threshold", async () => {
  const { fn, calls } = fakeFetch([tokenResponse("AT", 899, "RT-new")]);
  const { fn: pfn, saved } = fakePersist();
  const contexts = new Map<string, Ctx>([
    ["k", {
      refresh_token: "RT",
      label: "P",
      accessToken: "old",
      lastRefreshAt: FIXED_NOW - 6 * DAY,
    }],
  ]);
  await keepAliveSweep(contexts, deps(fn, FIXED_NOW, pfn), 5 * DAY);
  assertEquals(calls.length, 1);
  assertEquals(calls[0].url, "https://auth.test/oauth2/token");
  assertEquals(contexts.get("k")!.accessToken, "AT");
  assertEquals(contexts.get("k")!.lastRefreshAt, FIXED_NOW); // clock advanced
  assertEquals(saved, [{ key: "k", rt: "RT-new" }]); // rotated RT persisted
});

Deno.test("keepAliveSweep treats a never-refreshed context as due", async () => {
  const { fn, calls } = fakeFetch([tokenResponse("AT", 899, "RT-new")]);
  const contexts = new Map<string, Ctx>([["k", { refresh_token: "RT", label: "P" }]]); // no lastRefreshAt
  await keepAliveSweep(contexts, deps(fn), 5 * DAY);
  assertEquals(calls.length, 1);
});

Deno.test("keepAliveSweep skips a recently refreshed context", async () => {
  const { fn, calls } = fakeFetch([]); // no responses => must not refresh
  const contexts = new Map<string, Ctx>([
    ["k", { refresh_token: "RT", label: "P", lastRefreshAt: FIXED_NOW - 1 * DAY }],
  ]);
  await keepAliveSweep(contexts, deps(fn), 5 * DAY); // 1 day idle < 5 day threshold
  assertEquals(calls.length, 0);
});

Deno.test("keepAliveSweep alerts on invalid_grant without throwing", async () => {
  const bad = new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
  const { fn } = fakeFetch([bad]);
  const alerts: string[] = [];
  const d: Deps = { ...deps(fn), alert: (m: string) => alerts.push(m) };
  const contexts = new Map<string, Ctx>([["k", { refresh_token: "RTbad", label: "Business" }]]);
  await keepAliveSweep(contexts, d, 5 * DAY); // must not throw
  assertEquals(alerts.length, 1);
  assert(alerts[0].includes("Business"));
});

Deno.test("keepAliveSweep refreshes only the due contexts", async () => {
  const { fn, calls } = fakeFetch([tokenResponse("ATa", 899, "RTa")]); // only A should refresh
  const contexts = new Map<string, Ctx>([
    ["kA", { refresh_token: "rA", label: "A", lastRefreshAt: FIXED_NOW - 6 * DAY }], // idle => due
    ["kB", { refresh_token: "rB", label: "B", lastRefreshAt: FIXED_NOW - 1 * DAY }], // fresh => skip
  ]);
  await keepAliveSweep(contexts, deps(fn), 5 * DAY);
  assertEquals(calls.length, 1);
  assertEquals(contexts.get("kA")!.accessToken, "ATa");
  assertEquals(contexts.get("kB")!.accessToken, undefined); // untouched
});

// ---- handle: health --------------------------------------------------------
Deno.test("handle /health reports contexts", async () => {
  const { fn } = fakeFetch([]);
  const contexts = new Map<string, Ctx>([
    ["k", {
      refresh_token: "r",
      label: "Personal",
      accessToken: "a",
      accessExp: FIXED_NOW + 300_000,
    }],
  ]);
  const res = await handle(new Request("http://x/health"), contexts, deps(fn));
  assertEquals(res.status, 200);
  const j = await res.json();
  assertEquals(j.ok, true);
  assertEquals(j.contexts[0].label, "Personal");
  assertEquals(j.contexts[0].hasToken, true);
  assertEquals(j.contexts[0].secondsToExpiry, 300);
});

// ---- handle: auth gate -----------------------------------------------------
Deno.test("handle rejects unknown key with 403", async () => {
  const { fn, calls } = fakeFetch([]);
  const res = await handle(
    new Request("http://x/api/v1/accounts", { headers: { "X-Proxy-Key": "nope" } }),
    new Map<string, Ctx>(),
    deps(fn),
  );
  assertEquals(res.status, 403);
  assertEquals(calls.length, 0); // never touched upstream
});

// ---- handle: uses cached token (no refresh) --------------------------------
Deno.test("handle with a still-valid token does NOT refresh", async () => {
  const upstream = new Response(JSON.stringify([{ iban: "EE.." }]), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
  const { fn, calls } = fakeFetch([upstream]); // only ONE response => only upstream allowed
  const contexts = new Map<string, Ctx>([
    ["k", {
      refresh_token: "r",
      label: "P",
      accessToken: "AT-cached",
      accessExp: FIXED_NOW + 300_000,
    }],
  ]);
  const res = await handle(
    new Request("http://x/api/v1/accounts", { headers: { "X-Proxy-Key": "k" } }),
    contexts,
    deps(fn),
  );
  assertEquals(res.status, 200);
  assertEquals(calls.length, 1); // upstream only, no auth call
  assertEquals(calls[0].url, "https://api.test/api/v1/accounts");
  assertEquals(
    (calls[0].init!.headers as Record<string, string>)["Authorization"],
    "Bearer AT-cached",
  );
});

// ---- handle: expired token => refresh THEN proxy ---------------------------
Deno.test("handle with an expired token refreshes then proxies (2 fetches)", async () => {
  const { fn, calls } = fakeFetch([
    tokenResponse("AT-new", 899, "RT-new"), // 1) auth
    new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }), // 2) upstream
  ]);
  const contexts = new Map<string, Ctx>([
    ["k", { refresh_token: "r", label: "P" }], // no accessToken => must refresh
  ]);
  const res = await handle(
    new Request("http://x/api/v1/accounts", { headers: { "X-Proxy-Key": "k" } }),
    contexts,
    deps(fn),
  );
  assertEquals(res.status, 200);
  assertEquals(calls.length, 2);
  assertEquals(calls[0].url, "https://auth.test/oauth2/token"); // refreshed first
  assertEquals(calls[1].url, "https://api.test/api/v1/accounts"); // then upstream
  assertEquals(
    (calls[1].init!.headers as Record<string, string>)["Authorization"],
    "Bearer AT-new",
  );
});

// ---- handle: multi-account isolation ---------------------------------------
Deno.test("handle routes each key to its own context/token", async () => {
  const { fn, calls } = fakeFetch([
    new Response("{}", { status: 200 }), // A upstream (A already has token)
    new Response("{}", { status: 200 }), // B upstream (B already has token)
  ]);
  const contexts = new Map<string, Ctx>([
    ["kA", {
      refresh_token: "rA",
      label: "A",
      accessToken: "AT-A",
      accessExp: FIXED_NOW + 300_000,
    }],
    ["kB", {
      refresh_token: "rB",
      label: "B",
      accessToken: "AT-B",
      accessExp: FIXED_NOW + 300_000,
    }],
  ]);
  await handle(
    new Request("http://x/api/v1/accounts", { headers: { "X-Proxy-Key": "kA" } }),
    contexts,
    deps(fn),
  );
  await handle(
    new Request("http://x/api/v1/accounts", { headers: { "X-Proxy-Key": "kB" } }),
    contexts,
    deps(fn),
  );
  assertEquals((calls[0].init!.headers as Record<string, string>)["Authorization"], "Bearer AT-A");
  assertEquals((calls[1].init!.headers as Record<string, string>)["Authorization"], "Bearer AT-B");
});

// ---- handle: debug hook ----------------------------------------------------
Deno.test("handle emits debug request/response events with body byte size", async () => {
  const payload = JSON.stringify({ transactions: [{ id: 1 }, { id: 2 }] });
  const upstream = new Response(payload, {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
  const { fn } = fakeFetch([upstream]);
  const events: { event: string; fields: Record<string, unknown> }[] = [];
  const contexts = new Map<string, Ctx>([
    ["k", { refresh_token: "r", label: "P", accessToken: "AT", accessExp: FIXED_NOW + 300_000 }],
  ]);
  const d: Deps = { ...deps(fn), debug: (event, fields) => events.push({ event, fields }) };
  const res = await handle(
    new Request("http://x/api/v1/accounts/EE123/statement?dateFrom=2026-07-01&dateTo=2026-07-15", {
      headers: { "X-Proxy-Key": "k" },
    }),
    contexts,
    d,
  );
  assertEquals(res.status, 200);
  // Body is forwarded intact even though we buffered it for logging.
  assertEquals(await res.text(), payload);
  const response = events.find((e) => e.event === "response");
  assert(response, "expected a response debug event");
  assertEquals(response!.fields.status, 200);
  assertEquals(response!.fields.bytes, new TextEncoder().encode(payload).byteLength);
});
Deno.test("handle forwards method, path, query and status", async () => {
  const { fn, calls } = fakeFetch([new Response("{}", { status: 201 })]);
  const contexts = new Map<string, Ctx>([
    ["k", { refresh_token: "r", label: "P", accessToken: "AT", accessExp: FIXED_NOW + 300_000 }],
  ]);
  const res = await handle(
    new Request(
      "http://x/api/v1/accounts/EE123/transactions?dateFrom=2026-07-01&dateTo=2026-07-15",
      {
        method: "GET",
        headers: { "X-Proxy-Key": "k" },
      },
    ),
    contexts,
    deps(fn),
  );
  assertEquals(res.status, 201);
  assertEquals(
    calls[0].url,
    "https://api.test/api/v1/accounts/EE123/transactions?dateFrom=2026-07-01&dateTo=2026-07-15",
  );
});

// ---- handle: request body Content-Type (LHV rejects text/plain with 415) ---
function postWith(contentType: string | undefined, body: string) {
  const headers: Record<string, string> = { "X-Proxy-Key": "k" };
  if (contentType) headers["Content-Type"] = contentType;
  return new Request("http://x/api/v1/accounts/EE1/intents/payments", {
    method: "POST",
    headers,
    body,
  });
}

const validCtx = () =>
  new Map<string, Ctx>([
    ["k", { refresh_token: "r", label: "P", accessToken: "AT", accessExp: FIXED_NOW + 300_000 }],
  ]);

for (
  const [name, incoming] of [
    ["missing", undefined],
    ["text/plain default", "text/plain;charset=UTF-8"],
    ["application/json", "application/json"],
  ] as const
) {
  Deno.test(`handle POST forwards a JSON body as application/json (${name})`, async () => {
    const { fn, calls } = fakeFetch([new Response("{}", { status: 201 })]);
    const body = JSON.stringify({ creditorIban: "EE00", amount: "15.60" });
    const res = await handle(postWith(incoming, body), validCtx(), deps(fn));
    assertEquals(res.status, 201);
    const sent = calls[0].init!;
    assertEquals(sent.method, "POST");
    assertEquals(sent.body, body);
    assertEquals(
      (sent.headers as Record<string, string>)["Content-Type"].split(";")[0],
      "application/json",
    );
  });
}

Deno.test("handle GET sends no Content-Type and no body", async () => {
  const { fn, calls } = fakeFetch([new Response("[]", { status: 200 })]);
  await handle(
    new Request("http://x/api/v1/accounts", { headers: { "X-Proxy-Key": "k" } }),
    validCtx(),
    deps(fn),
  );
  assertEquals(calls[0].init!.body, undefined);
  assertEquals((calls[0].init!.headers as Record<string, string>)["Content-Type"], undefined);
});

Deno.test("upstreamContentType keeps a specific non-JSON caller type", () => {
  assertEquals(
    upstreamContentType("application/x-www-form-urlencoded", "a=1"),
    "application/x-www-form-urlencoded",
  );
  assertEquals(upstreamContentType("text/plain", "not json"), "text/plain");
  assertEquals(upstreamContentType(null, '{"a":1}'), "application/json");
});
