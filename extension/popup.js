// Popup dashboard and settings script

let allEmails = [];
let currentSettings = {};
let activeFilter = "all";

const statusDotEl = document.getElementById("statusDot");
const syncStatusEl = document.getElementById("syncStatus");
const refreshBtn = document.getElementById("refreshBtn");
const setupBanner = document.getElementById("setupBanner");
const goSettingsBtn = document.getElementById("goSettingsBtn");
const searchInput = document.getElementById("searchInput");
const filterPillsEl = document.getElementById("filterPills");
const emailListEl = document.getElementById("emailList");
const statTotalEl = document.getElementById("statTotal");
const statOpenedEl = document.getElementById("statOpened");
const statActiveEl = document.getElementById("statActive");
const statFollowupEl = document.getElementById("statFollowup");
const statRateEl = document.getElementById("statRate");
const rateBarEl = document.getElementById("rateBar");

const settingsForm = document.getElementById("settingsForm");
const backendUrlInput = document.getElementById("backendUrl");
const apiSecretInput = document.getElementById("apiSecret");
const graceSecondsInput = document.getElementById("graceSeconds");
const pollMinutesInput = document.getElementById("pollMinutes");
const activeHoursInput = document.getElementById("activeHours");
const reminderHoursInput = document.getElementById("reminderHours");
const dailyReportHourInput = document.getElementById("dailyReportHour");
const defaultTrackInput = document.getElementById("defaultTrack");
const trackLinksInput = document.getElementById("trackLinks");
const notifyOnOpenInput = document.getElementById("notifyOnOpen");
const dailyReportEnabledInput = document.getElementById("dailyReportEnabled");
const reportWindowPillsEl = document.getElementById("reportWindowPills");
const copyReportBtn = document.getElementById("copyReportBtn");
const reportDateLabelEl = document.getElementById("reportDateLabel");
const reportHeadlineEl = document.getElementById("reportHeadline");
const repTrackedEl = document.getElementById("repTracked");
const repReadEl = document.getElementById("repRead");
const repUnreadEl = document.getElementById("repUnread");
const repClicksEl = document.getElementById("repClicks");
const reportSectionsEl = document.getElementById("reportSections");
let reportHours = 24;
let lastReportData = null;
const testBtn = document.getElementById("testBtn");
const settingsMessage = document.getElementById("settingsMessage");

const CHECK_SINGLE_SVG = `
  <svg viewBox="0 0 18 18" width="15" height="15" aria-hidden="true">
    <path d="M3.5 9.5L7 13L14.5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>`;

const CHECK_DOUBLE_SVG = `
  <svg viewBox="0 0 22 18" width="18" height="15" aria-hidden="true">
    <path d="M2 9.5L5.5 13L12.5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M8 9.5L11.5 13L19 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>`;

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatTime(ms) {
  if (!ms) return "—";
  try {
    return new Date(Number(ms)).toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return "—";
  }
}

function timeAgo(ms) {
  if (!ms) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - Number(ms)) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function shortUrl(raw) {
  try {
    const u = new URL(raw);
    const tail = u.pathname && u.pathname !== "/" ? u.pathname : "";
    return `${u.hostname}${tail}`.slice(0, 36);
  } catch {
    return String(raw || "").slice(0, 36);
  }
}

function setStatus(text, state = "") {
  syncStatusEl.textContent = text;
  statusDotEl.classList.remove("ok", "err");
  if (state) statusDotEl.classList.add(state);
}

function switchTab(name) {
  document.querySelectorAll(".tab").forEach((t) => {
    t.classList.toggle("active", t.dataset.tab === name);
  });
  document.querySelectorAll(".tab-panel").forEach((p) => {
    p.classList.toggle("active", p.id === `tab-${name}`);
  });
  if (name === "report") {
    loadReport();
  }
}

function buildLocalReport(hours) {
  const nowMs = Date.now();
  const cutoffMs = nowMs - hours * 3600 * 1000;
  const inWindow = allEmails.filter((r) => (Number(r.sentAt) || 0) >= cutoffMs);
  const read = inWindow.filter((r) => (r.openCount || 0) > 0);
  const unread = inWindow.filter((r) => !(r.openCount > 0));
  const clicks = inWindow.reduce((sum, r) => sum + (Number(r.clickCount) || 0), 0);
  const active = allEmails
    .filter((r) => Math.max(Number(r.lastOpenedAt) || 0, Number(r.lastClickedAt) || 0) >= cutoffMs)
    .sort(
      (a, b) =>
        Math.max(Number(b.lastOpenedAt) || 0, Number(b.lastClickedAt) || 0) -
        Math.max(Number(a.lastOpenedAt) || 0, Number(a.lastClickedAt) || 0)
    );
  const followup = allEmails.filter(needsFollowUp);
  const summary = `${inWindow.length} email${inWindow.length === 1 ? "" : "s"} tracked, ${read.length} read, ${unread.length} unread${
    clicks ? `, ${clicks} link click${clicks === 1 ? "" : "s"}` : ""
  }`;
  return {
    windowHours: hours,
    summary,
    totals: {
      tracked: inWindow.length,
      read: read.length,
      unread: unread.length,
      clicks,
      active: active.length,
      followup: followup.length,
      readRate: inWindow.length ? Math.round((read.length / inWindow.length) * 100) : 0,
    },
    activeEmails: active.slice(0, 10),
    unopenedEmails: followup.slice(0, 15),
  };
}

function renderReport(report) {
  lastReportData = report;
  const t = report.totals || {};
  const label = report.windowHours === 24 ? "Daily Report (Last 24h)" : report.windowHours === 168 ? "Weekly Report (Last 7d)" : "Monthly Report (Last 30d)";
  reportDateLabelEl.textContent = label;
  reportHeadlineEl.textContent = report.summary || "No activity yet";
  repTrackedEl.textContent = String(t.tracked || 0);
  repReadEl.textContent = String(t.read || 0);
  repUnreadEl.textContent = String(t.unread || 0);
  repClicksEl.textContent = String(t.clicks || 0);

  const activeItems = report.activeEmails || [];
  const unopenedItems = report.unopenedEmails || [];

  let html = "";
  if (activeItems.length) {
    html += `<div class="report-card">
      <div class="report-card-title"><span>Recently Active</span><span>${activeItems.length}</span></div>
      ${activeItems
        .map(
          (e) => `<div class="report-row">
            <div class="report-row-main">
              <div class="report-row-subj">${escapeHtml(e.subject || "(No subject)")}</div>
              <div class="report-row-sub">${escapeHtml(e.recipient || "Unknown")} · ${timeAgo(
                Math.max(Number(e.lastOpenedAt) || 0, Number(e.lastClickedAt) || 0)
              )}</div>
            </div>
            <span class="pill pill-active">${e.openCount || 0}×${e.clickCount ? ` · ${e.clickCount}🔗` : ""}</span>
          </div>`
        )
        .join("")}
    </div>`;
  }

  if (unopenedItems.length) {
    html += `<div class="report-card">
      <div class="report-card-title"><span>Needs Follow-up</span><span>${unopenedItems.length}</span></div>
      ${unopenedItems
        .map(
          (e) => `<div class="report-row">
            <div class="report-row-main">
              <div class="report-row-subj">${escapeHtml(e.subject || "(No subject)")}</div>
              <div class="report-row-sub">${escapeHtml(e.recipient || "Unknown")} · sent ${timeAgo(e.sentAt)}</div>
            </div>
            <button type="button" class="tiny-btn" data-rep-snooze="${escapeHtml(e.id)}">Snooze 24h</button>
          </div>`
        )
        .join("")}
    </div>`;
  }

  if (!html) {
    html = `<div class="empty-state"><div class="empty-icon">✓✓</div>Nothing needing attention in this window.</div>`;
  }
  reportSectionsEl.innerHTML = html;
}

async function loadReport() {
  renderReport(buildLocalReport(reportHours));
  if (currentSettings.backendUrl && currentSettings.apiSecret) {
    const res = await sendMsg({ type: "GET_REPORT", hours: reportHours });
    if (res?.ok && res.report) renderReport(res.report);
  }
}

function showSettingsMessage(text, isError = false) {
  settingsMessage.textContent = text;
  settingsMessage.classList.remove("hidden", "ok", "err");
  settingsMessage.classList.add(isError ? "err" : "ok");
}

function isRecentlyActive(e) {
  const last = Math.max(Number(e.lastOpenedAt) || 0, Number(e.lastClickedAt) || 0);
  if (!last) return false;
  const hrs = Math.max(1, Number(currentSettings.activeHours) || 24);
  return Date.now() - last <= hrs * 3600 * 1000;
}

function needsFollowUp(e) {
  if (!e || (e.openCount || 0) > 0 || e.reminderDisabled) return false;
  const now = Date.now();
  if (e.snoozeUntil && now < Number(e.snoozeUntil)) return false;
  if (e.snoozeUntil && now >= Number(e.snoozeUntil)) return true;
  const hrs = Math.max(1, Number(currentSettings.reminderHours) || 24);
  return now - (Number(e.sentAt) || now) >= hrs * 3600 * 1000;
}

function renderStats(emails) {
  const total = emails.length;
  const opened = emails.filter((e) => (e.openCount || 0) > 0).length;
  const active = emails.filter(isRecentlyActive).length;
  const followup = emails.filter(needsFollowUp).length;
  const rate = total ? Math.round((opened / total) * 100) : 0;

  statTotalEl.textContent = String(total);
  statOpenedEl.textContent = String(opened);
  statActiveEl.textContent = String(active);
  statFollowupEl.textContent = String(followup);
  statRateEl.textContent = `${rate}% read`;
  rateBarEl.style.width = `${rate}%`;
}

function renderEmails() {
  renderStats(allEmails);
  const query = searchInput.value.trim().toLowerCase();

  const filtered = allEmails.filter((e) => {
    if (activeFilter === "active" && !isRecentlyActive(e)) return false;
    if (activeFilter === "followup" && !needsFollowUp(e)) return false;
    if (activeFilter === "opened" && !(e.openCount > 0)) return false;
    if (activeFilter === "unopened" && e.openCount > 0) return false;
    if (query) {
      const hay = `${e.subject || ""} ${e.recipient || ""}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  if (!filtered.length) {
    emailListEl.innerHTML = `<div class="empty-state">
      <div class="empty-icon">✓✓</div>
      ${
        allEmails.length
          ? "No emails match this filter."
          : "No tracked emails yet.<br>Open Gmail and send a message with <strong>Track ON</strong>."
      }
    </div>`;
    return;
  }

  emailListEl.innerHTML = filtered
    .map((e) => {
      const opened = (e.openCount || 0) > 0;
      const clicked = (e.clickCount || 0) > 0;
      const active = isRecentlyActive(e);
      const followUp = needsFollowUp(e);

      const tickClass = opened ? "read" : e.syncPending || followUp ? "pending" : "unread";
      const tickSvg = opened ? CHECK_DOUBLE_SVG : CHECK_SINGLE_SVG;

      let pillHtml = "";
      if (active) {
        pillHtml = `<span class="pill pill-active"><span class="live-dot"></span>Active</span>`;
      } else if (opened) {
        pillHtml = `<span class="pill pill-opened">Read ${e.openCount}×</span>`;
      } else if (followUp) {
        pillHtml = `<span class="pill pill-followup">Follow up</span>`;
      } else if (e.syncPending) {
        pillHtml = `<span class="pill pill-followup">Syncing</span>`;
      } else {
        pillHtml = `<span class="pill pill-sent">Unread</span>`;
      }

      const recipientText = e.recipient ? escapeHtml(e.recipient) : "Unknown recipient";
      const statusLine = opened
        ? `<span>Read ${e.openCount}× · ${timeAgo(e.lastOpenedAt)}</span>${
            e.lastClient ? `<span>· ${escapeHtml(e.lastClient)}</span>` : ""
          }`
        : `<span>Sent ${timeAgo(e.sentAt)} · ${formatTime(e.sentAt)}</span>`;

      const clickHtml = clicked
        ? `<div class="email-meta"><span class="click-chip" title="${escapeHtml(e.lastClickUrl || "")}">🔗 ${e.clickCount} click${e.clickCount === 1 ? "" : "s"}${
            e.lastClickUrl ? ` · ${escapeHtml(shortUrl(e.lastClickUrl))}` : ""
          }</span></div>`
        : "";

      return `
        <article class="email-item" data-id="${escapeHtml(e.id)}">
          <div class="tick-col ${tickClass}">${tickSvg}</div>
          <div class="email-body">
            <div class="email-top">
              <div class="email-subject">${escapeHtml(e.subject || "(No subject)")}</div>
              <div class="pills-right">${pillHtml}</div>
            </div>
            <div class="email-meta"><span>To: ${recipientText}</span></div>
            <div class="email-meta">${statusLine}</div>
            ${clickHtml}
            <div class="email-actions">
              ${
                followUp
                  ? `<button class="tiny-btn" data-action="snooze" data-id="${escapeHtml(e.id)}">Snooze 24h</button>`
                  : ""
              }
              ${
                opened
                  ? `<button class="tiny-btn" data-action="reset" data-id="${escapeHtml(e.id)}">Reset</button>`
                  : ""
              }
              <button class="tiny-btn" data-action="copy" data-id="${escapeHtml(e.id)}">Copy URL</button>
              <button class="tiny-btn danger" data-action="delete" data-id="${escapeHtml(e.id)}">Delete</button>
            </div>
          </div>
        </article>`;
    })
    .join("");
}

function sendMsg(msg) {
  return new Promise((resolve) => chrome.runtime.sendMessage(msg, resolve));
}

async function loadState() {
  await sendMsg({ type: "CLEAR_BADGE" });
  const [settingsRes, emailsRes] = await Promise.all([
    sendMsg({ type: "GET_SETTINGS" }),
    sendMsg({ type: "GET_EMAILS" }),
  ]);

  if (settingsRes?.ok) {
    currentSettings = settingsRes.settings;
    backendUrlInput.value = currentSettings.backendUrl || "";
    apiSecretInput.value = currentSettings.apiSecret || "";
    graceSecondsInput.value = String(currentSettings.graceSeconds ?? 20);
    pollMinutesInput.value = String(currentSettings.pollMinutes ?? 2);
    activeHoursInput.value = String(currentSettings.activeHours ?? 24);
    reminderHoursInput.value = String(currentSettings.reminderHours ?? 24);
    dailyReportHourInput.value = String(currentSettings.dailyReportHour ?? 9);
    defaultTrackInput.checked = Boolean(currentSettings.defaultTrack);
    trackLinksInput.checked = currentSettings.trackLinks !== false;
    notifyOnOpenInput.checked = Boolean(currentSettings.notifyOnOpen);
    dailyReportEnabledInput.checked = currentSettings.dailyReportEnabled !== false;
    setupBanner.classList.toggle(
      "hidden",
      Boolean(currentSettings.backendUrl && currentSettings.apiSecret)
    );
  }

  if (emailsRes?.ok) {
    allEmails = emailsRes.emails || [];
    renderEmails();
    if (emailsRes.lastSyncError) {
      setStatus(`Issue: ${emailsRes.lastSyncError}`, "err");
    } else if (emailsRes.lastSyncedAt) {
      setStatus(`Synced ${timeAgo(emailsRes.lastSyncedAt)}`, "ok");
    } else if (!currentSettings.apiSecret) {
      setStatus("Setup required", "err");
    } else {
      setStatus("Ready");
    }
  }
}

async function doSync() {
  setStatus("Syncing...");
  refreshBtn.disabled = true;
  refreshBtn.classList.add("spinning");
  const res = await sendMsg({ type: "SYNC_EMAILS", force: true });
  refreshBtn.disabled = false;
  refreshBtn.classList.remove("spinning");
  if (res?.ok) {
    allEmails = res.emails || [];
    renderEmails();
    setStatus("Synced just now", "ok");
  } else {
    setStatus(res?.error || "Sync failed", "err");
  }
}

document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

goSettingsBtn.addEventListener("click", () => switchTab("settings"));
refreshBtn.addEventListener("click", doSync);
searchInput.addEventListener("input", renderEmails);

filterPillsEl.addEventListener("click", (e) => {
  const pill = e.target.closest("[data-filter]");
  if (!pill) return;
  activeFilter = pill.dataset.filter;
  filterPillsEl.querySelectorAll(".fpill").forEach((p) => {
    p.classList.toggle("active", p === pill);
  });
  renderEmails();
});

reportWindowPillsEl.addEventListener("click", (e) => {
  const pill = e.target.closest("[data-hours]");
  if (!pill) return;
  reportHours = Number(pill.dataset.hours) || 24;
  reportWindowPillsEl.querySelectorAll(".fpill").forEach((p) => {
    p.classList.toggle("active", p === pill);
  });
  loadReport();
});

copyReportBtn.addEventListener("click", async () => {
  const r = lastReportData || buildLocalReport(reportHours);
  const lines = [
    `Read Tracker Report (${r.windowHours}h): ${r.summary}`,
    "",
  ];
  if ((r.activeEmails || []).length) {
    lines.push("Recently Active:");
    r.activeEmails.forEach((e) => {
      lines.push(`- ${e.subject || "(No subject)"} (${e.recipient || "Unknown"}) — ${e.openCount || 0} read${e.clickCount ? `, ${e.clickCount} click` : ""}`);
    });
    lines.push("");
  }
  if ((r.unopenedEmails || []).length) {
    lines.push("Needs Follow-up (unread 24h+):");
    r.unopenedEmails.forEach((e) => {
      lines.push(`- ${e.subject || "(No subject)"} (${e.recipient || "Unknown"}) — sent ${timeAgo(e.sentAt)}`);
    });
  }
  await navigator.clipboard.writeText(lines.join("\n"));
  copyReportBtn.textContent = "Copied!";
  setTimeout(() => (copyReportBtn.textContent = "Copy Report"), 1200);
});

reportSectionsEl.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-rep-snooze]");
  if (!btn) return;
  const id = btn.dataset.repSnooze;
  await sendMsg({ type: "PATCH_EMAIL", id, patch: { snoozeUntil: Date.now() + 24 * 3600 * 1000 } });
  await loadState();
  loadReport();
});

emailListEl.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-action]");
  if (!btn) return;
  const { action, id } = btn.dataset;

  if (action === "copy") {
    const base = String(currentSettings.backendUrl || "").replace(/\/+$/, "");
    const pixelUrl = base ? `${base}/p/${id}.gif` : `/p/${id}.gif`;
    await navigator.clipboard.writeText(pixelUrl);
    btn.textContent = "Copied!";
    setTimeout(() => (btn.textContent = "Copy URL"), 1200);
  } else if (action === "snooze") {
    const snoozeUntil = Date.now() + 24 * 3600 * 1000;
    await sendMsg({ type: "PATCH_EMAIL", id, patch: { snoozeUntil } });
    await loadState();
  } else if (action === "reset") {
    const res = await sendMsg({ type: "RESET_EMAIL", id });
    if (res?.ok) await loadState();
  } else if (action === "delete") {
    await sendMsg({ type: "DELETE_EMAIL", id });
    allEmails = allEmails.filter((item) => item.id !== id);
    renderEmails();
  }
});

settingsForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const res = await sendMsg({
    type: "SAVE_SETTINGS",
    settings: {
      backendUrl: backendUrlInput.value,
      apiSecret: apiSecretInput.value,
      graceSeconds: Number(graceSecondsInput.value),
      pollMinutes: Number(pollMinutesInput.value),
      activeHours: Number(activeHoursInput.value),
      reminderHours: Number(reminderHoursInput.value),
      dailyReportHour: Number(dailyReportHourInput.value),
      defaultTrack: defaultTrackInput.checked,
      trackLinks: trackLinksInput.checked,
      notifyOnOpen: notifyOnOpenInput.checked,
      dailyReportEnabled: dailyReportEnabledInput.checked,
    },
  });
  if (res?.ok) {
    currentSettings = res.settings;
    setupBanner.classList.toggle(
      "hidden",
      Boolean(currentSettings.backendUrl && currentSettings.apiSecret)
    );
    showSettingsMessage("Settings saved.");
    doSync();
  } else {
    showSettingsMessage("Failed to save settings.", true);
  }
});

testBtn.addEventListener("click", async () => {
  showSettingsMessage("Testing connection...");
  const res = await sendMsg({
    type: "TEST_CONNECTION",
    settings: {
      backendUrl: backendUrlInput.value,
      apiSecret: apiSecretInput.value,
    },
  });
  if (res?.ok) {
    showSettingsMessage(res.message || "Connected!");
  } else {
    showSettingsMessage(res?.error || "Connection failed.", true);
  }
});

loadState().then(() => {
  if (currentSettings.backendUrl && currentSettings.apiSecret) {
    doSync();
  }
});
