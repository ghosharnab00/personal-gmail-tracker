#!/usr/bin/env node
// Local zero-dependency test server implementing the exact same API as worker.js.
// NOTE: Remote email recipients cannot reach http://localhost:8787.
// Use this only for local end-to-end testing; deploy worker.js to Cloudflare for real emails.

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 8787);
const API_SECRET = process.env.API_SECRET || "dev-secret-change-me";
const DATA_FILE = path.join(__dirname, "dev-data.json");
const PIXEL_BYTES = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64"
);
const ID_REGEX = /^[a-zA-Z0-9_-]{8,64}$/;
const MAX_EVENTS = 25;

let store = {};
try {
  if (fs.existsSync(DATA_FILE)) {
    store = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  }
} catch {
  store = {};
}

function saveStore() {
  fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2));
}

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-API-Key");
}

function sendJson(res, status, payload) {
  setCors(res);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

function timingSafeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function isAuthorized(req) {
  const auth = req.headers.authorization || "";
  if (auth.startsWith("Bearer ")) {
    return timingSafeEqual(auth.slice(7).trim(), API_SECRET);
  }
  const key = req.headers["x-api-key"] || "";
  if (key) {
    return timingSafeEqual(String(key).trim(), API_SECRET);
  }
  return false;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 64 * 1024) {
        req.destroy();
        reject(new Error("Payload too large"));
      }
    });
    req.on("end", () => resolve(raw));
    req.on("error", reject);
  });
}

function isSafeHttpUrl(raw) {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function classifyClient(userAgent) {
  const ua = (userAgent || "").toLowerCase();
  if (ua.includes("googleimageproxy")) return "Gmail Image Proxy";
  if (/apple\s?mail|com\.apple\.mail|applemail/.test(ua)) return "Apple Mail (may prefetch)";
  if (ua.includes("outlook") || ua.includes("microsoft")) return "Outlook";
  if (ua.includes("curl")) return "curl / test client";
  return "Email client";
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const { pathname } = url;
  const method = req.method.toUpperCase();

  if (method === "OPTIONS") {
    setCors(res);
    res.writeHead(204);
    res.end();
    return;
  }

  const pixelMatch = pathname.match(/^\/p\/([a-zA-Z0-9_-]{8,64})(?:\.gif)?$/);
  if (method === "GET" && pixelMatch) {
    const id = pixelMatch[1];
    const record = store[id];
    if (record) {
      const nowMs = Date.now();
      const graceMs = Math.max(0, Number(record.graceSeconds ?? 20)) * 1000;
      if (nowMs - Number(record.sentAt) < graceMs) {
        record.ignoredGraceHits = (record.ignoredGraceHits || 0) + 1;
      } else {
        const client = classifyClient(req.headers["user-agent"]);
        record.openCount = (record.openCount || 0) + 1;
        record.firstOpenedAt = record.firstOpenedAt || nowMs;
        record.lastOpenedAt = nowMs;
        record.lastClient = client;
        record.events = [...(record.events || []), { at: nowMs, client }].slice(-MAX_EVENTS);
      }
      saveStore();
    }
    res.writeHead(200, {
      "Content-Type": "image/gif",
      "Content-Length": PIXEL_BYTES.length,
      "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
      Pragma: "no-cache",
      Expires: "0",
    });
    res.end(PIXEL_BYTES);
    return;
  }

  const clickMatch = pathname.match(/^\/c\/([a-zA-Z0-9_-]{8,64})$/);
  if (method === "GET" && clickMatch) {
    const id = clickMatch[1];
    const targetUrl = url.searchParams.get("u") || "";
    if (!isSafeHttpUrl(targetUrl)) {
      res.writeHead(400);
      res.end("Invalid redirect URL");
      return;
    }
    const record = store[id];
    if (!record) {
      res.writeHead(404);
      res.end("Link not found");
      return;
    }
    const allowlist = Array.isArray(record.links) ? record.links : [];
    if (!allowlist.includes(targetUrl)) {
      res.writeHead(403);
      res.end("URL not allowed for this email");
      return;
    }
    const nowMs = Date.now();
    const client = classifyClient(req.headers["user-agent"]);
    record.clickCount = (record.clickCount || 0) + 1;
    record.firstClickedAt = record.firstClickedAt || nowMs;
    record.lastClickedAt = nowMs;
    record.lastClickUrl = targetUrl.slice(0, 300);
    record.clickEvents = [...(record.clickEvents || []), { at: nowMs, url: targetUrl.slice(0, 300), client }].slice(-MAX_EVENTS);
    if (!record.openCount) {
      record.openCount = 1;
      record.firstOpenedAt = record.firstOpenedAt || nowMs;
      record.lastOpenedAt = nowMs;
      record.lastClient = client;
    }
    saveStore();
    res.writeHead(302, { Location: targetUrl });
    res.end();
    return;
  }

  if (method === "GET" && pathname === "/health") {
    sendJson(res, 200, { ok: true, service: "gmail-tracker-dev", configured: true });
    return;
  }

  if (pathname.startsWith("/api/")) {
    if (!isAuthorized(req)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    if (method === "GET" && pathname === "/api/ping") {
      sendJson(res, 200, { ok: true, time: Date.now() });
      return;
    }

    if (method === "GET" && pathname === "/api/report") {
      const hours = Math.max(1, Math.min(720, Number(url.searchParams.get("hours") || 24)));
      const nowMs = Date.now();
      const cutoffMs = nowMs - hours * 3600 * 1000;
      const records = Object.values(store);
      const inWindow = records.filter((r) => (Number(r.sentAt) || 0) >= cutoffMs);
      const read = inWindow.filter((r) => (r.openCount || 0) > 0);
      const unread = inWindow.filter((r) => !(r.openCount > 0));
      const totalClicks = inWindow.reduce((sum, r) => sum + (Number(r.clickCount) || 0), 0);
      const active = records.filter(
        (r) => Math.max(Number(r.lastOpenedAt) || 0, Number(r.lastClickedAt) || 0) >= cutoffMs
      );
      const followup = records.filter((r) => {
        if ((r.openCount || 0) > 0 || r.reminderDisabled) return false;
        if (r.snoozeUntil && nowMs < Number(r.snoozeUntil)) return false;
        return nowMs - (Number(r.sentAt) || nowMs) >= 24 * 3600 * 1000;
      });
      const readRate = inWindow.length ? Math.round((read.length / inWindow.length) * 100) : 0;
      const summary = `${inWindow.length} email${inWindow.length === 1 ? "" : "s"} tracked, ${read.length} read, ${unread.length} unread${
        totalClicks ? `, ${totalClicks} link click${totalClicks === 1 ? "" : "s"}` : ""
      }`;
      sendJson(res, 200, {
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
      return;
    }

    if (method === "GET" && pathname === "/api/emails") {
      const emails = Object.values(store).sort(
        (a, b) => (Number(b.sentAt) || 0) - (Number(a.sentAt) || 0)
      );
      sendJson(res, 200, { emails });
      return;
    }

    if (method === "POST" && pathname === "/api/emails") {
      try {
        const body = JSON.parse(await readBody(req));
        const id = String(body.id || "").trim();
        if (!ID_REGEX.test(id)) {
          sendJson(res, 400, { error: "Invalid tracking id format" });
          return;
        }
        if (store[id]) {
          sendJson(res, 200, { email: store[id], created: false });
          return;
        }
        const links = Array.isArray(body.links)
          ? [...new Set(body.links.map((u) => String(u || "").trim()).filter(isSafeHttpUrl))].slice(0, 50)
          : [];
        const record = {
          id,
          subject: String(body.subject || "(No subject)").slice(0, 200),
          recipient: String(body.recipient || "").slice(0, 200),
          sentAt: Number(body.sentAt) || Date.now(),
          graceSeconds: Number.isFinite(Number(body.graceSeconds))
            ? Math.max(0, Math.min(300, Number(body.graceSeconds)))
            : 20,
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
        store[id] = record;
        saveStore();
        sendJson(res, 201, { email: record, created: true });
      } catch {
        sendJson(res, 400, { error: "Invalid JSON body" });
      }
      return;
    }

    const itemMatch = pathname.match(/^\/api\/emails\/([a-zA-Z0-9_-]{8,64})$/);
    if (itemMatch && method === "PATCH") {
      try {
        const body = JSON.parse(await readBody(req));
        const record = store[itemMatch[1]];
        if (!record) {
          sendJson(res, 404, { error: "Not found" });
          return;
        }
        if ("snoozeUntil" in body) {
          record.snoozeUntil = body.snoozeUntil === null ? null : Number(body.snoozeUntil) || null;
        }
        if ("reminderDisabled" in body) {
          record.reminderDisabled = Boolean(body.reminderDisabled);
        }
        saveStore();
        sendJson(res, 200, { email: record });
      } catch {
        sendJson(res, 400, { error: "Invalid JSON body" });
      }
      return;
    }

    if (itemMatch && method === "DELETE") {
      delete store[itemMatch[1]];
      saveStore();
      sendJson(res, 200, { ok: true, deleted: itemMatch[1] });
      return;
    }

    const resetMatch = pathname.match(/^\/api\/emails\/([a-zA-Z0-9_-]{8,64})\/reset$/);
    if (resetMatch && method === "POST") {
      const record = store[resetMatch[1]];
      if (!record) {
        sendJson(res, 404, { error: "Not found" });
        return;
      }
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
      saveStore();
      sendJson(res, 200, { email: record });
      return;
    }

    sendJson(res, 404, { error: "API route not found" });
    return;
  }

  res.writeHead(404);
  res.end("Not found");
});

server.listen(PORT, () => {
  console.log(`Gmail Tracker dev server running at http://localhost:${PORT}`);
  console.log(`API_SECRET = ${API_SECRET}`);
  console.log(`Test pixel: http://localhost:${PORT}/p/demo123456.gif`);
});
