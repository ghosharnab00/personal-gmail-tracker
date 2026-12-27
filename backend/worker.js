// Cloudflare Worker backend for Self-Hosted Gmail Read Receipt Tracker
// Free tier: 100k requests/day, zero cold start, exact 1x1 GIF with no redirects.
//
// Required binding in wrangler.toml:
//   [[kv_namespaces]]
//   binding = "TRACK_KV"
//   id = "<your-kv-namespace-id>"
//
// Required secret (set via `npx wrangler secret put API_SECRET`):
//   API_SECRET = "<strong-random-string>"

const PIXEL_GIF_BASE64 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const PIXEL_BYTES = Uint8Array.from(atob(PIXEL_GIF_BASE64), (c) => c.charCodeAt(0));
const ID_REGEX = /^[a-zA-Z0-9_-]{8,64}$/;
const MAX_EVENTS = 25;
const DEFAULT_GRACE_SECONDS = 20;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key",
  "Access-Control-Max-Age": "86400",
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
    },
  });
}

function pixelResponse() {
  return new Response(PIXEL_BYTES, {
    status: 200,
    headers: {
      "Content-Type": "image/gif",
      "Content-Length": String(PIXEL_BYTES.byteLength),
      "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0",
      Pragma: "no-cache",
      Expires: "0",
    },
  });
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

function isAuthorized(request, env) {
  const expected = env.API_SECRET;
  if (!expected) return false;

  const authHeader = request.headers.get("Authorization") || "";
  if (authHeader.startsWith("Bearer ")) {
    return timingSafeEqual(authHeader.slice(7).trim(), expected);
  }
  const keyHeader = request.headers.get("X-API-Key") || "";
  if (keyHeader) {
    return timingSafeEqual(keyHeader.trim(), expected);
  }
  return false;
}

function classifyClient(userAgent) {
  const ua = (userAgent || "").toLowerCase();
  if (ua.includes("googleimageproxy")) return "Gmail Image Proxy";
  // Match Apple Mail specifically. A bare "apple" would also catch every
  // Safari/WebKit browser ("AppleWebKit"), which is not Apple Mail.
  if (/apple\s?mail|com\.apple\.mail|applemail/.test(ua)) return "Apple Mail (may prefetch)";
  if (ua.includes("outlook") || ua.includes("microsoft")) return "Outlook";
  if (ua.includes("thunderbird")) return "Thunderbird";
  if (ua.includes("yahoo")) return "Yahoo Mail Proxy";
  return "Email client";
}

function isSafeHttpUrl(raw) {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Opens and clicks are stored as one tiny KV entry each ("hit:<id>:<time>:<rand>")
// instead of rewriting the whole email record. KV has no atomic update, so the
// old read-modify-write lost counts when several opens arrived together.
// Hits live in the key metadata, so one list() call returns them with no get().
// They are merged into the email record whenever it is read.
// ---------------------------------------------------------------------------
const HIT_PREFIX = "hit:";
// A random token that changes whenever anything a client can see changes.
// Clients send it back as ?since=<token>; if it still matches, the Worker answers
// {unchanged:true} after ONE cheap get(), with no list() at all. That keeps fast
// polling inside the free KV limits (list is capped at about 1,000 a day).
const VERSION_KEY = "meta:version";
const HIT_TTL_SECONDS = 60 * 60 * 24 * 400;

function safeParse(raw) {
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

async function bumpVersion(env) {
  const token = crypto.randomUUID();
  await env.TRACK_KV.put(VERSION_KEY, token);
  return token;
}

async function writeHit(env, id, meta) {
  const stamp = String(meta.at).padStart(13, "0");
  const rand = crypto.randomUUID().slice(0, 8);
  await env.TRACK_KV.put(`${HIT_PREFIX}${id}:${stamp}:${rand}`, "1", {
    metadata: meta,
    expirationTtl: HIT_TTL_SECONDS,
  });
  // Grace-period hits change nothing a client shows, so they don't bump the token.
  if (meta.t !== "g") await bumpVersion(env);
}

async function listHits(env, prefix) {
  const hits = [];
  let cursor;
  for (let page = 0; page < 20; page++) {
    const res = await env.TRACK_KV.list({ prefix, limit: 1000, cursor });
    for (const k of res.keys) {
      if (!k.metadata) continue;
      const idEnd = k.name.indexOf(":", HIT_PREFIX.length);
      hits.push({ id: k.name.slice(HIT_PREFIX.length, idEnd), ...k.metadata });
    }
    if (res.list_complete || !res.cursor) break;
    cursor = res.cursor;
  }
  return hits;
}

async function deleteHits(env, id) {
  // Re-list from the start each round (no cursor) so deleting never skips keys.
  for (let round = 0; round < 100; round++) {
    const res = await env.TRACK_KV.list({ prefix: `${HIT_PREFIX}${id}:`, limit: 1000 });
    if (!res.keys.length) break;
    await Promise.all(res.keys.map((k) => env.TRACK_KV.delete(k.name)));
  }
}

function applyHits(record, hits) {
  if (!hits.length) return record;
  const r = { ...record };
  const events = Array.isArray(r.events) ? [...r.events] : [];
  const clickEvents = Array.isArray(r.clickEvents) ? [...r.clickEvents] : [];
  for (const h of [...hits].sort((a, b) => a.at - b.at)) {
    if (h.t === "g") {
      r.ignoredGraceHits = (r.ignoredGraceHits || 0) + 1;
    } else if (h.t === "o") {
      events.push({ at: h.at, client: h.client });
      r.openCount = (r.openCount || 0) + 1;
      r.firstOpenedAt = r.firstOpenedAt || h.at;
      r.lastOpenedAt = Math.max(r.lastOpenedAt || 0, h.at);
      r.lastClient = h.client;
    } else if (h.t === "c") {
      clickEvents.push({ at: h.at, url: h.url, client: h.client });
      r.clickCount = (r.clickCount || 0) + 1;
      r.firstClickedAt = r.firstClickedAt || h.at;
      r.lastClickedAt = Math.max(r.lastClickedAt || 0, h.at);
      r.lastClickUrl = h.url;
    }
  }
  r.events = events.slice(-MAX_EVENTS);
  r.clickEvents = clickEvents.slice(-MAX_EVENTS);
  // Clicking a link proves the email was opened even if images were blocked.
  if (!r.openCount && r.clickCount) {
    const last = r.clickEvents[r.clickEvents.length - 1];
    r.openCount = 1;
    r.firstOpenedAt = r.firstOpenedAt || r.firstClickedAt;
    r.lastOpenedAt = r.lastOpenedAt || r.lastClickedAt;
    r.lastClient = r.lastClient || (last && last.client) || null;
  }
  return r;
}

// Reads one email record with its hits merged in. Returns null if missing/corrupt.
async function loadRecord(env, id) {
  const raw = await env.TRACK_KV.get(`email:${id}`);
  if (!raw) return null;
  const record = safeParse(raw);
  if (!record || typeof record !== "object") return null;
  return applyHits(record, await listHits(env, `${HIT_PREFIX}${id}:`));
}

// Reads every email record (skipping corrupt ones) with hits merged in.
// One unprefixed listing returns both email: and hit: keys, so a sync costs a
// single KV list operation (the free plan allows about 1,000 a day).
async function loadAllRecords(env) {
  const emailKeys = [];
  const byId = new Map();
  let cursor;
  for (let page = 0; page < 20; page++) {
    const res = await env.TRACK_KV.list({ limit: 1000, cursor });
    for (const k of res.keys) {
      if (k.name.startsWith("email:")) {
        emailKeys.push(k.name);
      } else if (k.name.startsWith(HIT_PREFIX) && k.metadata) {
        const idEnd = k.name.indexOf(":", HIT_PREFIX.length);
        const id = k.name.slice(HIT_PREFIX.length, idEnd);
        if (!byId.has(id)) byId.set(id, []);
        byId.get(id).push({ id, ...k.metadata });
      }
    }
    if (res.list_complete || !res.cursor) break;
    cursor = res.cursor;
  }
  const records = await Promise.all(
    emailKeys.slice(0, 500).map(async (name) => {
      const val = await env.TRACK_KV.get(name);
      const rec = val ? safeParse(val) : null;
      if (!rec) return null;
      return applyHits(rec, byId.get(rec.id) || []);
    })
  );
  return records.filter(Boolean);
}

async function recordClick(env, id, targetUrl, request) {
  const userAgent = (request.headers.get("User-Agent") || "").slice(0, 180);
  await writeHit(env, id, {
    t: "c",
    at: Date.now(),
    url: targetUrl.slice(0, 300),
    client: classifyClient(userAgent),
  });
}

async function recordOpen(env, id, request) {
  const raw = await env.TRACK_KV.get(`email:${id}`);
  if (!raw) return; // unknown id: write nothing, so random pixel hits can't fill KV
  const record = safeParse(raw);
  if (!record) return;

  const nowMs = Date.now();
  const sentMs = Number(record.sentAt) || nowMs;
  const graceMs = Math.max(0, Number(record.graceSeconds ?? DEFAULT_GRACE_SECONDS)) * 1000;

  // Ignore immediate send-time / self-preview fetches within the grace window.
  if (nowMs - sentMs < graceMs) {
    await writeHit(env, id, { t: "g", at: nowMs });
    return;
  }

  const userAgent = (request.headers.get("User-Agent") || "").slice(0, 180);
  await writeHit(env, id, { t: "o", at: nowMs, client: classifyClient(userAgent) });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method.toUpperCase();

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // 1. Public tracking pixel endpoint: GET /p/<id>.gif (or /p/<id>)
    const pixelMatch = pathname.match(/^\/p\/([a-zA-Z0-9_-]{8,64})(?:\.gif)?$/);
    if (method === "GET" && pixelMatch) {
      const id = pixelMatch[1];
      // Respond immediately with the 1x1 GIF; persist open asynchronously.
      if (env.TRACK_KV) {
        ctx.waitUntil(recordOpen(env, id, request));
      }
      return pixelResponse();
    }

    // 1b. Link click tracking redirect: GET /c/<id>?u=<encoded-url>
    // Only redirects to URLs registered in the email's allowlist to prevent open-redirect abuse.
    const clickMatch = pathname.match(/^\/c\/([a-zA-Z0-9_-]{8,64})$/);
    if (method === "GET" && clickMatch) {
      const id = clickMatch[1];
      const targetUrl = url.searchParams.get("u") || "";
      if (!isSafeHttpUrl(targetUrl)) {
        return new Response("Invalid redirect URL", { status: 400 });
      }
      if (!env.TRACK_KV) {
        return new Response("Not configured", { status: 500 });
      }
      const raw = await env.TRACK_KV.get(`email:${id}`);
      if (!raw) {
        return new Response("Link not found", { status: 404 });
      }
      const record = safeParse(raw);
      if (!record) {
        return new Response("Invalid record", { status: 500 });
      }
      const allowlist = Array.isArray(record.links) ? record.links : [];
      if (!allowlist.includes(targetUrl)) {
        return new Response("URL not allowed for this email", { status: 403 });
      }
      ctx.waitUntil(recordClick(env, id, targetUrl, request));
      return Response.redirect(targetUrl, 302);
    }

    // 2. Public health check
    if (method === "GET" && pathname === "/health") {
      return jsonResponse({
        ok: true,
        service: "gmail-tracker",
        configured: Boolean(env.TRACK_KV && env.API_SECRET),
      });
    }

    // 3. All /api/* endpoints require API_SECRET
    if (pathname.startsWith("/api/")) {
      if (!env.TRACK_KV) {
        return jsonResponse({ error: "TRACK_KV binding is not configured" }, 500);
      }
      if (!env.API_SECRET) {
        return jsonResponse(
          { error: "API_SECRET is not configured. Run: npx wrangler secret put API_SECRET" },
          500
        );
      }
      if (!isAuthorized(request, env)) {
        return jsonResponse({ error: "Unauthorized" }, 401);
      }

      if (method === "GET" && pathname === "/api/ping") {
        return jsonResponse({ ok: true, time: Date.now() });
      }

      if (method === "GET" && pathname === "/api/report") {
        const hours = Math.max(1, Math.min(720, Number(url.searchParams.get("hours") || 24)));
        const nowMs = Date.now();
        const cutoffMs = nowMs - hours * 3600 * 1000;
        const records = await loadAllRecords(env);

        const inWindow = records.filter((r) => (Number(r.sentAt) || 0) >= cutoffMs);
        const read = inWindow.filter((r) => (r.openCount || 0) > 0);
        const unread = inWindow.filter((r) => !(r.openCount > 0));
        const totalClicks = inWindow.reduce((sum, r) => sum + (Number(r.clickCount) || 0), 0);
        const active = records
          .filter((r) => Math.max(Number(r.lastOpenedAt) || 0, Number(r.lastClickedAt) || 0) >= cutoffMs)
          .sort(
            (a, b) =>
              Math.max(Number(b.lastOpenedAt) || 0, Number(b.lastClickedAt) || 0) -
              Math.max(Number(a.lastOpenedAt) || 0, Number(a.lastClickedAt) || 0)
          );
        const followup = records
          .filter((r) => {
            if ((r.openCount || 0) > 0 || r.reminderDisabled) return false;
            if (r.snoozeUntil && nowMs < Number(r.snoozeUntil)) return false;
            return nowMs - (Number(r.sentAt) || nowMs) >= 24 * 3600 * 1000;
          })
          .sort((a, b) => (Number(a.sentAt) || 0) - (Number(b.sentAt) || 0));

        const readRate = inWindow.length ? Math.round((read.length / inWindow.length) * 100) : 0;
        const summary = `${inWindow.length} email${inWindow.length === 1 ? "" : "s"} tracked, ${read.length} read, ${unread.length} unread${
          totalClicks ? `, ${totalClicks} link click${totalClicks === 1 ? "" : "s"}` : ""
        }`;

        return jsonResponse({
          windowHours: hours,
          generatedAt: nowMs,
          summary,
          totals: {
            tracked: inWindow.length,
            read: read.length,
            unread: unread.length,
            clicks: totalClicks,
            active: active.length,
            followup: followup.length,
            readRate,
          },
          activeEmails: active.slice(0, 15),
          unopenedEmails: followup.slice(0, 20),
        });
      }

      if (method === "GET" && pathname === "/api/emails") {
        let version = await env.TRACK_KV.get(VERSION_KEY);
        if (!version) version = await bumpVersion(env); // seed once for older data
        const since = url.searchParams.get("since");
        if (since && since === version) {
          return jsonResponse({ unchanged: true, version });
        }
        const records = await loadAllRecords(env);
        const emails = records.sort((a, b) => (Number(b.sentAt) || 0) - (Number(a.sentAt) || 0));
        return jsonResponse({ emails, version });
      }

      if (method === "POST" && pathname === "/api/emails") {
        let body;
        try {
          body = await request.json();
        } catch {
          return jsonResponse({ error: "Invalid JSON body" }, 400);
        }

        const id = String(body.id || "").trim();
        if (!ID_REGEX.test(id)) {
          return jsonResponse({ error: "Invalid tracking id format" }, 400);
        }

        const sentAt = Number(body.sentAt) || Date.now();
        const graceSeconds = Number.isFinite(Number(body.graceSeconds))
          ? Math.max(0, Math.min(300, Number(body.graceSeconds)))
          : DEFAULT_GRACE_SECONDS;

        const key = `email:${id}`;
        const existingRaw = await env.TRACK_KV.get(key);
        const existing = existingRaw ? safeParse(existingRaw) : null;
        if (existing) {
          return jsonResponse({ email: await loadRecord(env, id), created: false });
        }

        const links = Array.isArray(body.links)
          ? [...new Set(body.links.map((u) => String(u || "").trim()).filter(isSafeHttpUrl))].slice(0, 50)
          : [];

        const record = {
          id,
          subject: String(body.subject || "(No subject)").slice(0, 200),
          recipient: String(body.recipient || "").slice(0, 200),
          sentAt,
          graceSeconds,
          links,
          openCount: 0,
          firstOpenedAt: null,
          lastOpenedAt: null,
          lastClient: null,
          clickCount: 0,
          firstClickedAt: null,
          lastClickedAt: null,
          lastClickUrl: null,
          snoozeUntil: null,
          reminderDisabled: false,
          ignoredGraceHits: 0,
          events: [],
          clickEvents: [],
        };

        await env.TRACK_KV.put(key, JSON.stringify(record));
        await bumpVersion(env);
        return jsonResponse({ email: record, created: true }, 201);
      }

      const itemMatch = pathname.match(/^\/api\/emails\/([a-zA-Z0-9_-]{8,64})$/);
      if (itemMatch && method === "PATCH") {
        let body;
        try {
          body = await request.json();
        } catch {
          return jsonResponse({ error: "Invalid JSON body" }, 400);
        }
        const key = `email:${itemMatch[1]}`;
        const raw = await env.TRACK_KV.get(key);
        if (!raw) return jsonResponse({ error: "Not found" }, 404);
        const stored = safeParse(raw);
        if (!stored) {
          return jsonResponse({ error: "Stored record is corrupt. Delete it and re-send." }, 409);
        }
        const record = stored;
        if ("snoozeUntil" in body) {
          record.snoozeUntil = body.snoozeUntil === null ? null : Number(body.snoozeUntil) || null;
        }
        if ("reminderDisabled" in body) {
          record.reminderDisabled = Boolean(body.reminderDisabled);
        }
        await env.TRACK_KV.put(key, JSON.stringify(record));
        await bumpVersion(env);
        return jsonResponse({ email: await loadRecord(env, itemMatch[1]) });
      }

      if (itemMatch && method === "DELETE") {
        await env.TRACK_KV.delete(`email:${itemMatch[1]}`);
        await deleteHits(env, itemMatch[1]);
        await bumpVersion(env);
        return jsonResponse({ ok: true, deleted: itemMatch[1] });
      }

      const resetMatch = pathname.match(/^\/api\/emails\/([a-zA-Z0-9_-]{8,64})\/reset$/);
      if (resetMatch && method === "POST") {
        const key = `email:${resetMatch[1]}`;
        const raw = await env.TRACK_KV.get(key);
        if (!raw) return jsonResponse({ error: "Not found" }, 404);
        const record = safeParse(raw);
        if (!record) {
          return jsonResponse({ error: "Stored record is corrupt. Delete it and re-send." }, 409);
        }
        await deleteHits(env, resetMatch[1]);
        record.ignoredGraceHits = 0;
        record.openCount = 0;
        record.firstOpenedAt = null;
        record.lastOpenedAt = null;
        record.lastClient = null;
        record.clickCount = 0;
        record.firstClickedAt = null;
        record.lastClickedAt = null;
        record.lastClickUrl = null;
        record.events = [];
        record.clickEvents = [];
        await env.TRACK_KV.put(key, JSON.stringify(record));
        await bumpVersion(env);
        return jsonResponse({ email: record });
      }

      return jsonResponse({ error: "API route not found" }, 404);
    }

    return new Response("Not found", { status: 404 });
  },
};
