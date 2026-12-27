// Service worker for Personal Gmail Read Tracker (Manifest V3)

const DEFAULT_SETTINGS = {
  backendUrl: "",
  apiSecret: "",
  defaultTrack: true,
  trackLinks: true,
  graceSeconds: 20,
  activeHours: 24,
  reminderHours: 24,
  notifyOnOpen: true,
  dailyReportEnabled: true,
  dailyReportHour: 9,
  pollMinutes: 2,
};

const ALARM_NAME = "gt-sync-emails";

function normalizeUrl(url) {
  return String(url || "").trim().replace(/\/+$/, "");
}

async function getSettings() {
  const data = await chrome.storage.sync.get("settings");
  return { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
}

async function saveSettings(partial) {
  const current = await getSettings();
  const next = {
    ...current,
    ...partial,
    backendUrl: normalizeUrl(partial.backendUrl ?? current.backendUrl),
    apiSecret: String(partial.apiSecret ?? current.apiSecret).trim(),
    graceSeconds: Math.max(0, Math.min(300, Number(partial.graceSeconds ?? current.graceSeconds) || 20)),
    activeHours: Math.max(1, Math.min(168, Number(partial.activeHours ?? current.activeHours) || 24)),
    reminderHours: Math.max(1, Math.min(336, Number(partial.reminderHours ?? current.reminderHours) || 24)),
    dailyReportHour: Math.max(0, Math.min(23, Number(partial.dailyReportHour ?? current.dailyReportHour) || 9)),
    pollMinutes: Math.max(1, Math.min(60, Number(partial.pollMinutes ?? current.pollMinutes) || 2)),
  };
  await chrome.storage.sync.set({ settings: next });
  await scheduleAlarm(next.pollMinutes);
  return next;
}

async function getLocalEmails() {
  const data = await chrome.storage.local.get("trackedEmails");
  return Array.isArray(data.trackedEmails) ? data.trackedEmails : [];
}

async function setLocalEmails(emails) {
  const sorted = [...emails].sort((a, b) => (Number(b.sentAt) || 0) - (Number(a.sentAt) || 0));
  await chrome.storage.local.set({ trackedEmails: sorted.slice(0, 500) });
  return sorted;
}

async function scheduleAlarm(pollMinutes = 2) {
  await chrome.alarms.clear(ALARM_NAME);
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: Math.max(1, Number(pollMinutes) || 2) });
}

async function apiFetch(settings, path, options = {}) {
  const base = normalizeUrl(settings.backendUrl);
  if (!base) throw new Error("Backend URL is not configured");

  const headers = {
    "Content-Type": "application/json",
    ...(options.headers || {}),
  };
  if (settings.apiSecret) {
    headers.Authorization = `Bearer ${settings.apiSecret}`;
  }

  const res = await fetch(`${base}${path}`, {
    ...options,
    headers,
  });

  const text = await res.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }

  if (!res.ok) {
    throw new Error(json.error || `HTTP ${res.status}`);
  }
  return json;
}

async function registerEmail(payload) {
  const settings = await getSettings();
  const record = {
    id: payload.id,
    subject: String(payload.subject || "(No subject)").slice(0, 200),
    recipient: String(payload.recipient || "").slice(0, 200),
    sentAt: Number(payload.sentAt) || Date.now(),
    graceSeconds: Number.isFinite(Number(payload.graceSeconds))
      ? Number(payload.graceSeconds)
      : settings.graceSeconds,
    links: Array.isArray(payload.links) ? payload.links.slice(0, 50) : [],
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
    events: [],
    clickEvents: [],
    syncPending: true,
  };

  // Save locally right away so Sent badge appears instantly.
  const current = await getLocalEmails();
  const withoutDup = current.filter((e) => e.id !== record.id);
  await setLocalEmails([record, ...withoutDup]);

  if (!settings.backendUrl || !settings.apiSecret) {
    return { ok: true, email: record, synced: false, warning: "Configure backend URL and API secret in popup" };
  }

  try {
    const res = await apiFetch(settings, "/api/emails", {
      method: "POST",
      body: JSON.stringify(record),
    });
    const saved = { ...record, ...(res.email || {}), syncPending: false };
    const latest = await getLocalEmails();
    await setLocalEmails([saved, ...latest.filter((e) => e.id !== saved.id)]);
    return { ok: true, email: saved, synced: true };
  } catch (err) {
    return { ok: false, email: record, synced: false, error: err.message };
  }
}

async function notifyNewOpens(newEmails, settings) {
  if (!settings.notifyOnOpen || !newEmails.length) return;
  const first = newEmails[0];
  const title =
    newEmails.length === 1
      ? `Opened: ${first.subject || "(No subject)"}`
      : `${newEmails.length} emails opened`;
  const message =
    newEmails.length === 1
      ? `${first.recipient || "Recipient"} opened your email${first.lastClient ? ` (${first.lastClient})` : ""}.`
      : newEmails.map((e) => e.subject || "(No subject)").slice(0, 3).join(", ");

  try {
    await chrome.notifications.create(`gt-open-${Date.now()}`, {
      type: "basic",
      iconUrl: "icons/icon128.png",
      title,
      message,
    });
  } catch {
    // Notifications may be disabled at OS level.
  }

  // Show WhatsApp blue badge count of newly opened/clicked emails until popup is opened.
  try {
    const data = await chrome.storage.local.get("unseenOpens");
    const unseen = (Number(data.unseenOpens) || 0) + newEmails.length;
    await chrome.storage.local.set({ unseenOpens: unseen });
    await chrome.action.setBadgeBackgroundColor({ color: "#0095f6" });
    await chrome.action.setBadgeText({ text: String(unseen) });
  } catch {
    // Ignore badge errors.
  }
}

// Only one sync at a time; callers that arrive meanwhile share the running one.
let syncInFlight = null;
function syncEmails(options = {}) {
  if (syncInFlight) return syncInFlight;
  syncInFlight = runSync(options).finally(() => {
    syncInFlight = null;
  });
  return syncInFlight;
}

async function runSync(options = {}) {
  const settings = await getSettings();
  const localEmails = await getLocalEmails();
  if (!settings.backendUrl || !settings.apiSecret) {
    return { ok: false, error: "Backend URL or API secret not configured", emails: localEmails };
  }

  // First retry any unsynced local emails.
  const pending = localEmails.filter((e) => e.syncPending);
  for (const item of pending) {
    try {
      await apiFetch(settings, "/api/emails", {
        method: "POST",
        body: JSON.stringify({
          id: item.id,
          subject: item.subject,
          recipient: item.recipient,
          sentAt: item.sentAt,
          graceSeconds: item.graceSeconds,
          links: Array.isArray(item.links) ? item.links : [],
        }),
      });
    } catch {
      // Keep local record pending if retry fails.
    }
  }

  try {
    // Ask the Worker "has anything changed since <token>?". If not, it answers
    // {unchanged:true} cheaply and we keep the local list as it is.
    const stored = await chrome.storage.local.get("syncVersion");
    const since =
      !options.force && !pending.length && stored.syncVersion
        ? `?since=${encodeURIComponent(stored.syncVersion)}`
        : "";
    const data = await apiFetch(settings, `/api/emails${since}`);
    const unchanged = Boolean(data.unchanged);
    const remoteEmails = Array.isArray(data.emails) ? data.emails : [];
    const prevById = new Map(localEmails.map((e) => [e.id, e]));
    const remoteIds = new Set(remoteEmails.map((e) => e.id));

    const newlyOpened = [];
    const newlyClicked = [];
    const merged = remoteEmails.map((remote) => {
      const prev = prevById.get(remote.id);
      if (prev && (prev.openCount || 0) === 0 && (remote.openCount || 0) > 0) {
        newlyOpened.push(remote);
      } else if (prev && (prev.clickCount || 0) === 0 && (remote.clickCount || 0) > 0) {
        newlyClicked.push(remote);
      }
      return { ...remote, syncPending: false };
    });

    // Preserve any still-pending local records not yet on backend.
    for (const item of pending) {
      if (!remoteIds.has(item.id)) {
        merged.push(item);
      }
    }

    let sorted;
    if (unchanged) {
      sorted = [...localEmails].sort((a, b) => (Number(b.sentAt) || 0) - (Number(a.sentAt) || 0));
    } else {
      sorted = await setLocalEmails(merged);
      if (data.version) await chrome.storage.local.set({ syncVersion: data.version });
    }
    await chrome.storage.local.set({ lastSyncedAt: Date.now(), lastSyncError: null });
    await notifyNewOpens(newlyOpened, settings);
    if (settings.notifyOnOpen && newlyClicked.length) {
      const first = newlyClicked[0];
      try {
        await chrome.notifications.create(`gt-click-${Date.now()}`, {
          type: "basic",
          iconUrl: "icons/icon128.png",
          title: `Link clicked: ${first.subject || "(No subject)"}`,
          message: `${first.recipient || "Recipient"} clicked ${first.lastClickUrl || "a link"}.`,
        });
      } catch {
        // Ignore OS notification errors.
      }
    }

    // One-time desktop reminder for emails unopened past reminderHours (respects snooze & disable).
    if (settings.notifyOnOpen) {
      const reminderMs = Math.max(1, Number(settings.reminderHours) || 24) * 3600 * 1000;
      const nowMs = Date.now();
      const remData = await chrome.storage.local.get("notifiedReminders");
      const notifiedMap = remData.notifiedReminders || {};
      const overdue = sorted.filter((e) => {
        if ((e.openCount || 0) > 0 || e.reminderDisabled) return false;
        if (e.snoozeUntil && nowMs < Number(e.snoozeUntil)) return false;
        const baseTime = e.snoozeUntil ? Number(e.snoozeUntil) : Number(e.sentAt) || nowMs;
        if (nowMs - (e.snoozeUntil ? baseTime : Number(e.sentAt) || nowMs) < (e.snoozeUntil ? 0 : reminderMs)) {
          return false;
        }
        const key = `${e.id}:${e.snoozeUntil || 0}`;
        return !notifiedMap[key];
      });
      if (overdue.length) {
        const first = overdue[0];
        try {
          await chrome.notifications.create(`gt-rem-${Date.now()}`, {
            type: "basic",
            iconUrl: "icons/icon128.png",
            title:
              overdue.length === 1
                ? `Unopened (${settings.reminderHours}h+): ${first.subject || "(No subject)"}`
                : `${overdue.length} emails still unopened`,
            message:
              overdue.length === 1
                ? `Your email to ${first.recipient || "recipient"} hasn't been opened yet.`
                : overdue.map((e) => e.subject || "(No subject)").slice(0, 3).join(", "),
          });
        } catch {
          // Ignore OS notification errors.
        }
        overdue.forEach((e) => {
          notifiedMap[`${e.id}:${e.snoozeUntil || 0}`] = nowMs;
        });
        await chrome.storage.local.set({ notifiedReminders: notifiedMap });
      }
    }

    // One-time daily digest notification at or after dailyReportHour.
    if (settings.dailyReportEnabled) {
      const now = new Date();
      const todayKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
      const repData = await chrome.storage.local.get("lastDailyReportDate");
      if (now.getHours() >= (Number(settings.dailyReportHour) ?? 9) && repData.lastDailyReportDate !== todayKey) {
        const cutoffMs = Date.now() - 24 * 3600 * 1000;
        const recent = sorted.filter((e) => (Number(e.sentAt) || 0) >= cutoffMs);
        if (recent.length) {
          const readCount = recent.filter((e) => (e.openCount || 0) > 0).length;
          const unreadCount = recent.length - readCount;
          const clicks = recent.reduce((sum, e) => sum + (Number(e.clickCount) || 0), 0);
          try {
            await chrome.notifications.create(`gt-daily-${todayKey}`, {
              type: "basic",
              iconUrl: "icons/icon128.png",
              title: `Daily Report: ${recent.length} tracked, ${unreadCount} unread`,
              message: `${readCount} read${clicks ? `, ${clicks} link click${clicks === 1 ? "" : "s"}` : ""} in the last 24 hours.`,
            });
          } catch {
            // Ignore OS notification errors.
          }
          await chrome.storage.local.set({ lastDailyReportDate: todayKey });
        }
      }
    }

    return { ok: true, emails: sorted, newlyOpened: newlyOpened.length, newlyClicked: newlyClicked.length };
  } catch (err) {
    await chrome.storage.local.set({ lastSyncError: err.message });
    return { ok: false, error: err.message, emails: localEmails };
  }
}

async function deleteEmail(id) {
  const settings = await getSettings();
  const local = await getLocalEmails();
  await setLocalEmails(local.filter((e) => e.id !== id));

  if (settings.backendUrl && settings.apiSecret) {
    try {
      await apiFetch(settings, `/api/emails/${encodeURIComponent(id)}`, { method: "DELETE" });
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
  return { ok: true };
}

async function patchEmail(id, patch) {
  const local = await getLocalEmails();
  const updated = local.map((e) => (e.id === id ? { ...e, ...patch } : e));
  await setLocalEmails(updated);

  const settings = await getSettings();
  if (settings.backendUrl && settings.apiSecret) {
    try {
      const res = await apiFetch(settings, `/api/emails/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      if (res.email) {
        const latest = await getLocalEmails();
        await setLocalEmails(latest.map((e) => (e.id === id ? { ...e, ...res.email, syncPending: false } : e)));
      }
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
  return { ok: true };
}

async function resetEmail(id) {
  const settings = await getSettings();
  const res = await apiFetch(settings, `/api/emails/${encodeURIComponent(id)}/reset`, {
    method: "POST",
  });
  const local = await getLocalEmails();
  await setLocalEmails(
    local.map((e) => (e.id === id ? { ...e, ...(res.email || {}), syncPending: false } : e))
  );
  return { ok: true, email: res.email };
}

async function testConnection(settingsOverride) {
  const settings = settingsOverride
    ? { ...(await getSettings()), ...settingsOverride }
    : await getSettings();
  const base = normalizeUrl(settings.backendUrl);
  if (!base) return { ok: false, error: "Enter a backend URL first" };

  try {
    const health = await fetch(`${base}/health`).then((r) => r.json());
    if (!health.ok) return { ok: false, error: "Unexpected /health response" };
  } catch (err) {
    return { ok: false, error: `Cannot reach server: ${err.message}` };
  }

  try {
    await apiFetch(settings, "/api/ping");
    return { ok: true, message: "Connected and authenticated" };
  } catch (err) {
    return { ok: false, error: `Server reachable, auth failed: ${err.message}` };
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  const settings = await getSettings();
  await scheduleAlarm(settings.pollMinutes);
});

chrome.runtime.onStartup.addListener(async () => {
  const settings = await getSettings();
  await scheduleAlarm(settings.pollMinutes);
  syncEmails();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    syncEmails();
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    switch (msg?.type) {
      case "GET_SETTINGS":
        sendResponse({ ok: true, settings: await getSettings() });
        break;
      case "SAVE_SETTINGS":
        sendResponse({ ok: true, settings: await saveSettings(msg.settings || {}) });
        break;
      case "GET_EMAILS": {
        const data = await chrome.storage.local.get([
          "trackedEmails",
          "lastSyncedAt",
          "lastSyncError",
        ]);
        sendResponse({
          ok: true,
          emails: Array.isArray(data.trackedEmails) ? data.trackedEmails : [],
          lastSyncedAt: data.lastSyncedAt || null,
          lastSyncError: data.lastSyncError || null,
        });
        break;
      }
      case "REGISTER_EMAIL":
        sendResponse(await registerEmail(msg.payload));
        break;
      case "SYNC_EMAILS":
        sendResponse(await syncEmails({ force: Boolean(msg.force) }));
        break;
      case "DELETE_EMAIL":
        sendResponse(await deleteEmail(msg.id));
        break;
      case "PATCH_EMAIL":
        sendResponse(await patchEmail(msg.id, msg.patch || {}));
        break;
      case "RESET_EMAIL":
        try {
          sendResponse(await resetEmail(msg.id));
        } catch (err) {
          sendResponse({ ok: false, error: err.message });
        }
        break;
      case "GET_REPORT": {
        const settings = await getSettings();
        const hours = Math.max(1, Math.min(720, Number(msg.hours) || 24));
        try {
          const data = await apiFetch(settings, `/api/report?hours=${hours}`);
          sendResponse({ ok: true, report: data });
        } catch (err) {
          sendResponse({ ok: false, error: err.message });
        }
        break;
      }
      case "TEST_CONNECTION":
        sendResponse(await testConnection(msg.settings));
        break;
      case "CLEAR_BADGE":
        await chrome.storage.local.set({ unseenOpens: 0 });
        await chrome.action.setBadgeText({ text: "" });
        sendResponse({ ok: true });
        break;
      default:
        sendResponse({ ok: false, error: "Unknown message type" });
    }
  })();
  return true;
});
