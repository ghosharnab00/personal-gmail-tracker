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
  if (ua.includes("apple")) return "Apple Mail (may prefetch)";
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

async function recordClick(env, id, targetUrl, request) {
  const key = `email:${id}`;
  const raw = await env.TRACK_KV.get(key);
  if (!raw) return;

  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    return;
  }

  const nowMs = Date.now();
  const userAgent = (request.headers.get("User-Agent") || "").slice(0, 180);
  const clientHint = classifyClient(userAgent);
  const clickEvents = Array.isArray(record.clickEvents) ? record.clickEvents : [];
  clickEvents.push({ at: nowMs, url: targetUrl.slice(0, 300), client: clientHint });

  record.clickCount = (record.clickCount || 0) + 1;
  record.firstClickedAt = record.firstClickedAt || nowMs;
  record.lastClickedAt = nowMs;
  record.lastClickUrl = targetUrl.slice(0, 300);
  record.clickEvents = clickEvents.slice(-MAX_EVENTS);

  // Clicking a link proves the email was opened even if images were blocked.
  if (!record.openCount) {
    record.openCount = 1;
    record.firstOpenedAt = record.firstOpenedAt || nowMs;
    record.lastOpenedAt = nowMs;
    record.lastClient = clientHint;
  }

  await env.TRACK_KV.put(key, JSON.stringify(record));
}

async function recordOpen(env, id, request) {
  const key = `email:${id}`;
  const raw = await env.TRACK_KV.get(key);
  if (!raw) return;

  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    return;
  }

  const nowMs = Date.now();
  const sentMs = Number(record.sentAt) || nowMs;
  const graceMs = Math.max(0, Number(record.graceSeconds ?? DEFAULT_GRACE_SECONDS)) * 1000;

  // Ignore immediate send-time / self-preview fetches within the grace window.
  if (nowMs - sentMs < graceMs) {
    record.ignoredGraceHits = (record.ignoredGraceHits || 0) + 1;
    await env.TRACK_KV.put(key, JSON.stringify(record));
    return;
  }

  const userAgent = (request.headers.get("User-Agent") || "").slice(0, 180);
  const clientHint = classifyClient(userAgent);
  const events = Array.isArray(record.events) ? record.events : [];
  events.push({ at: nowMs, client: clientHint });

  record.openCount = (record.openCount || 0) + 1;
  record.firstOpenedAt = record.firstOpenedAt || nowMs;
  record.lastOpenedAt = nowMs;
  record.lastClient = clientHint;
  record.events = events.slice(-MAX_EVENTS);

  await env.TRACK_KV.put(key, JSON.stringify(record));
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
      let record;
      try {
        record = JSON.parse(raw);
      } catch {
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
        const list = await env.TRACK_KV.list({ prefix: "email:", limit: 500 });
        const records = (
          await Promise.all(
            list.keys.map(async (k) => {
              const val = await env.TRACK_KV.get(k.name);
              if (!val) return null;
              try {
                return JSON.parse(val);
              } catch {
                return null;
              }
            })
          )
        ).filter(Boolean);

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
        const list = await env.TRACK_KV.list({ prefix: "email:", limit: 500 });
        const records = await Promise.all(
          list.keys.map(async (k) => {
            const val = await env.TRACK_KV.get(k.name);
            if (!val) return null;
            try {
              return JSON.parse(val);
            } catch {
              return null;
            }
          })
        );
        const emails = records
          .filter(Boolean)
          .sort((a, b) => (Number(b.sentAt) || 0) - (Number(a.sentAt) || 0));
        return jsonResponse({ emails });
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
        if (existingRaw) {
          return jsonResponse({ email: JSON.parse(existingRaw), created: false });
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
        const record = JSON.parse(raw);
        if ("snoozeUntil" in body) {
          record.snoozeUntil = body.snoozeUntil === null ? null : Number(body.snoozeUntil) || null;
        }
        if ("reminderDisabled" in body) {
          record.reminderDisabled = Boolean(body.reminderDisabled);
        }
        await env.TRACK_KV.put(key, JSON.stringify(record));
        return jsonResponse({ email: record });
      }

      if (itemMatch && method === "DELETE") {
        await env.TRACK_KV.delete(`email:${itemMatch[1]}`);
        return jsonResponse({ ok: true, deleted: itemMatch[1] });
      }

      const resetMatch = pathname.match(/^\/api\/emails\/([a-zA-Z0-9_-]{8,64})\/reset$/);
      if (resetMatch && method === "POST") {
        const key = `email:${resetMatch[1]}`;
        const raw = await env.TRACK_KV.get(key);
        if (!raw) return jsonResponse({ error: "Not found" }, 404);
        const record = JSON.parse(raw);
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
        return jsonResponse({ email: record });
      }

      return jsonResponse({ error: "API route not found" }, 404);
    }

    return new Response("Not found", { status: 404 });
  },
};
