// Content script for Gmail (https://mail.google.com/*)
// Clean-room implementation:
// - Adds a per-compose Track toggle next to Gmail's Send button
// - Injects a 1x1 transparent pixel from YOUR self-hosted backend on send
// - Displays single/double checkmarks in Gmail Sent view with hover tooltips

(() => {
  if (window.__personalGmailTrackerLoaded) return;
  window.__personalGmailTrackerLoaded = true;

  const composeState = new WeakMap();
  let settings = {
    backendUrl: "",
    apiSecret: "",
    defaultTrack: true,
    trackLinks: true,
    graceSeconds: 20,
    activeHours: 24,
    reminderHours: 24,
  };
  let trackedEmails = [];
  let renderQueued = false;

  const CHECK_SINGLE_SVG = `
    <svg viewBox="0 0 18 18" width="15" height="15" aria-hidden="true">
      <path d="M3.5 9.5L7 13L14.5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>`;

  const CHECK_DOUBLE_SVG = `
    <svg viewBox="0 0 22 18" width="18" height="15" aria-hidden="true">
      <path d="M2 9.5L5.5 13L12.5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M8 9.5L11.5 13L19 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>`;

  function generateId() {
    if (crypto && crypto.randomUUID) {
      return crypto.randomUUID().replace(/-/g, "").slice(0, 20);
    }
    const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
    let out = "";
    for (let i = 0; i < 20; i++) out += chars[Math.floor(Math.random() * chars.length)];
    return out;
  }

  function normalizeText(str) {
    return String(str || "")
      .replace(/^(re|fwd?):\s*/i, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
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

  function isRecentlyActive(record) {
    const last = Math.max(Number(record.lastOpenedAt) || 0, Number(record.lastClickedAt) || 0);
    if (!last) return false;
    const windowMs = Math.max(1, Number(settings.activeHours) || 24) * 3600 * 1000;
    return Date.now() - last <= windowMs;
  }

  function needsFollowUp(record) {
    if (!record || (record.openCount || 0) > 0 || record.reminderDisabled) return false;
    const now = Date.now();
    if (record.snoozeUntil && now < Number(record.snoozeUntil)) return false;
    if (record.snoozeUntil && now >= Number(record.snoozeUntil)) return true;
    const sent = Number(record.sentAt) || 0;
    if (!sent) return false;
    const thresholdMs = Math.max(1, Number(settings.reminderHours) || 24) * 3600 * 1000;
    return now - sent >= thresholdMs;
  }

  function getBackendUrl() {
    return String(settings.backendUrl || "").trim().replace(/\/+$/, "");
  }

  function findComposeContainer(bodyEl) {
    return (
      bodyEl.closest('div[role="dialog"]') ||
      bodyEl.closest(".M9") ||
      bodyEl.closest(".adn") ||
      bodyEl.closest("form") ||
      bodyEl.parentElement?.parentElement?.parentElement ||
      bodyEl.parentElement
    );
  }

  function findSendButton(container) {
    if (!container) return null;
    const selectors = [
      'div[role="button"][data-tooltip^="Send"]',
      'div[role="button"][aria-label^="Send"]',
      'div.T-I.aoO[role="button"]',
    ];
    for (const sel of selectors) {
      const btn = container.querySelector(sel);
      if (btn) return btn;
    }
    return null;
  }

  function extractSubject(container) {
    const input = container?.querySelector('input[name="subjectbox"]');
    if (input && input.value.trim()) return input.value.trim();
    const threadHeading = document.querySelector("h2.hP");
    if (threadHeading && threadHeading.textContent.trim()) {
      return threadHeading.textContent.trim();
    }
    return "(No subject)";
  }

  function extractRecipients(container) {
    if (!container) return "";
    const emails = new Set();
    container.querySelectorAll("[email]").forEach((el) => {
      const addr = el.getAttribute("email");
      if (addr && addr.includes("@")) emails.add(addr.trim());
    });
    if (!emails.size) {
      container.querySelectorAll('input[aria-label*="To"], textarea[name="to"]').forEach((el) => {
        const val = (el.value || "").trim();
        if (val) emails.add(val);
      });
    }
    return Array.from(emails).slice(0, 5).join(", ");
  }

  function removeExistingPixel(bodyEl) {
    bodyEl.querySelectorAll('img[data-gt-pixel]').forEach((img) => img.remove());
  }

  function restoreTrackedLinks(bodyEl) {
    bodyEl.querySelectorAll("a[data-gt-orig-href]").forEach((a) => {
      a.setAttribute("href", a.getAttribute("data-gt-orig-href"));
      a.removeAttribute("data-gt-orig-href");
    });
  }

  function rewriteLinksForTracking(bodyEl, trackingId) {
    const base = getBackendUrl();
    if (!base || !settings.trackLinks) return [];
    const trackedUrls = new Set();

    bodyEl.querySelectorAll("a[href]").forEach((a) => {
      const orig = a.getAttribute("data-gt-orig-href") || a.getAttribute("href") || "";
      if (!orig) return;
      // Skip non-http links (mailto:, tel:, #, etc.) and links already pointing to our tracker.
      if (!/^https?:\/\//i.test(orig)) return;
      if (orig.startsWith(`${base}/c/`) || orig.startsWith(`${base}/p/`)) return;
      try {
        const parsed = new URL(orig);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return;
        const normalized = parsed.href;
        a.setAttribute("data-gt-orig-href", normalized);
        a.setAttribute("href", `${base}/c/${encodeURIComponent(trackingId)}?u=${encodeURIComponent(normalized)}`);
        trackedUrls.add(normalized);
      } catch {
        // Ignore malformed URLs.
      }
    });

    return Array.from(trackedUrls).slice(0, 50);
  }

  function injectPixel(bodyEl, trackingId) {
    const base = getBackendUrl();
    if (!base) return false;

    removeExistingPixel(bodyEl);
    const img = document.createElement("img");
    img.src = `${base}/p/${encodeURIComponent(trackingId)}.gif`;
    img.width = 1;
    img.height = 1;
    img.alt = "";
    img.setAttribute("data-gt-pixel", trackingId);
    img.style.cssText =
      "display:block;width:1px;height:1px;max-width:1px;max-height:1px;border:0;outline:none;opacity:0;overflow:hidden;pointer-events:none;";
    bodyEl.appendChild(img);
    return true;
  }

  function updateToggleUI(btn, state) {
    const configured = Boolean(getBackendUrl());
    btn.classList.remove("gt-toggle--on", "gt-toggle--off", "gt-toggle--setup");
    if (!configured) {
      btn.classList.add("gt-toggle--setup");
      btn.innerHTML = `${CHECK_SINGLE_SVG}<span>Setup tracker</span>`;
      btn.title = "Open the Personal Gmail Read Tracker extension popup to set your backend URL.";
      return;
    }
    if (state.enabled) {
      btn.classList.add("gt-toggle--on");
      btn.innerHTML = `${CHECK_DOUBLE_SVG}<span>Track ON</span>`;
      btn.title = "Read receipt tracking is enabled for this email. Click to turn off.";
    } else {
      btn.classList.add("gt-toggle--off");
      btn.innerHTML = `${CHECK_SINGLE_SVG}<span>Track OFF</span>`;
      btn.title = "Read receipt tracking is off for this email. Click to turn on.";
    }
  }

  function handleSend(bodyEl) {
    const state = composeState.get(bodyEl);
    if (!state || state.sent) return;

    const container = findComposeContainer(bodyEl);
    if (!state.enabled || !getBackendUrl()) {
      removeExistingPixel(bodyEl);
      restoreTrackedLinks(bodyEl);
      return;
    }

    const trackingId = state.id || generateId();
    state.id = trackingId;
    const links = rewriteLinksForTracking(bodyEl, trackingId);
    const injected = injectPixel(bodyEl, trackingId);
    if (!injected) return;

    state.sent = true;
    const subject = extractSubject(container);
    const recipient = extractRecipients(container);

    chrome.runtime.sendMessage(
      {
        type: "REGISTER_EMAIL",
        payload: {
          id: trackingId,
          subject,
          recipient,
          sentAt: Date.now(),
          graceSeconds: settings.graceSeconds,
          links,
        },
      },
      () => {
        if (chrome.runtime.lastError) return;
      }
    );
  }

  function enhanceComposeBody(bodyEl) {
    if (composeState.has(bodyEl)) {
      const existing = composeState.get(bodyEl);
      if (existing.toggleBtn) updateToggleUI(existing.toggleBtn, existing);
      return;
    }

    const container = findComposeContainer(bodyEl);
    const sendBtn = findSendButton(container);
    if (!sendBtn || !sendBtn.parentElement) return;

    const state = {
      id: generateId(),
      enabled: Boolean(settings.defaultTrack),
      sent: false,
      toggleBtn: null,
    };

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "gt-toggle";
    toggleBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!getBackendUrl()) {
        alert(
          "Personal Gmail Read Tracker isn't configured yet.\n\nClick the extension icon in Chrome's toolbar, open Settings, and enter your Cloudflare Worker URL and API Secret."
        );
        return;
      }
      state.enabled = !state.enabled;
      if (!state.enabled) {
        removeExistingPixel(bodyEl);
        restoreTrackedLinks(bodyEl);
      }
      updateToggleUI(toggleBtn, state);
    });

    updateToggleUI(toggleBtn, state);
    state.toggleBtn = toggleBtn;
    composeState.set(bodyEl, state);

    // Insert neatly beside Gmail's Send button container.
    const wrapper = document.createElement("div");
    wrapper.className = "gt-toggle-wrap";
    wrapper.appendChild(toggleBtn);
    sendBtn.parentElement.parentElement?.insertBefore(wrapper, sendBtn.parentElement.nextSibling) ||
      sendBtn.parentElement.appendChild(wrapper);

    // Capture Send click BEFORE Gmail serializes the message body.
    sendBtn.addEventListener(
      "mousedown",
      () => handleSend(bodyEl),
      true
    );
    sendBtn.addEventListener(
      "click",
      () => handleSend(bodyEl),
      true
    );

    // Capture Cmd+Enter / Ctrl+Enter shortcut in compose body.
    bodyEl.addEventListener(
      "keydown",
      (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
          handleSend(bodyEl);
        }
      },
      true
    );
  }

  function findMatchForRow(row) {
    if (!trackedEmails.length) return null;
    const subjectEl = row.querySelector("span.bog") || row.querySelector(".y6 span");
    if (!subjectEl) return null;
    const rowSubject = normalizeText(subjectEl.textContent);
    if (!rowSubject) return null;

    const rowEmails = Array.from(row.querySelectorAll("[email]"))
      .map((el) => (el.getAttribute("email") || "").toLowerCase())
      .filter(Boolean);

    // Find best matching tracked email (prefer exact subject + recipient match, newest first).
    let best = null;
    for (const rec of trackedEmails) {
      const recSubject = normalizeText(rec.subject);
      if (!recSubject || recSubject !== rowSubject) continue;

      if (rec.recipient && rowEmails.length) {
        const recAddr = rec.recipient.toLowerCase();
        const recipientMatch = rowEmails.some((addr) => recAddr.includes(addr));
        if (recipientMatch) {
          best = rec;
          break;
        }
      }
      if (!best) best = rec;
    }
    return best;
  }

  function buildTooltip(record) {
    const lines = [];
    if (record.openCount > 0) {
      lines.push(`Read (${record.openCount} open${record.openCount === 1 ? "" : "s"})`);
      lines.push(`First opened: ${formatTime(record.firstOpenedAt)}`);
      lines.push(`Last opened: ${formatTime(record.lastOpenedAt)}`);
      if (record.lastClient) lines.push(`Client: ${record.lastClient}`);
    } else if (record.syncPending) {
      lines.push("Tracked — pending backend sync");
    } else {
      lines.push("Sent — not opened yet");
    }
    if (record.clickCount > 0) {
      lines.push(`Links clicked: ${record.clickCount}×`);
      if (record.lastClickUrl) lines.push(`Last link: ${record.lastClickUrl}`);
    }
    lines.push(`Sent: ${formatTime(record.sentAt)}`);
    return lines.join("\n");
  }

  function renderBadgesInList() {
    // Show ticks and Active/Follow-up tags in Primary Inbox, Sent, Labels, Search, etc.
    // Only skip Drafts/Spam/Trash; untracked emails are never matched anyway.
    const h = (location.hash || "#inbox").toLowerCase();
    const isExcludedView =
      h.startsWith("#drafts") || h.startsWith("#spam") || h.startsWith("#trash");

    document.querySelectorAll("tr.zA").forEach((row) => {
      const existingBadge = row.querySelector(".gt-badge");
      const existingTag = row.querySelector(".gt-row-tag");
      if (isExcludedView) {
        if (existingBadge) existingBadge.remove();
        if (existingTag) existingTag.remove();
        return;
      }

      const match = findMatchForRow(row);
      if (!match) {
        if (existingBadge) existingBadge.remove();
        if (existingTag) existingTag.remove();
        return;
      }

      // Align tick in a clean vertical column right BEFORE "To: ..." (like Mailtrack).
      const recipientCell = row.querySelector(".yW") || row.querySelector("td.yX") || row.querySelector(".y6");
      if (!recipientCell) return;

      // Remove old badge if Gmail recycled the row or previous version placed it in .y6.
      if (existingBadge && existingBadge.parentElement !== recipientCell) {
        existingBadge.remove();
      }
      const badge = (existingBadge && existingBadge.parentElement === recipientCell)
        ? existingBadge
        : document.createElement("span");

      const opened = (match.openCount || 0) > 0;
      const clicked = (match.clickCount || 0) > 0;
      badge.className = `gt-badge ${
        opened
          ? "gt-badge--opened"
          : match.syncPending
          ? "gt-badge--pending"
          : "gt-badge--sent"
      }`;
      badge.innerHTML = `${opened ? CHECK_DOUBLE_SVG : CHECK_SINGLE_SVG}${
        clicked ? `<span class="gt-click-dot" aria-label="Link clicked">${match.clickCount}</span>` : ""
      }`;
      badge.title = buildTooltip(match);

      if (!badge.parentElement) {
        recipientCell.prepend(badge);
      }

      // Right-most status tag: "Active" when recently opened/clicked, "Follow up" when overdue unopened.
      const dateCell = row.querySelector("td.xW");
      if (dateCell) {
        const active = isRecentlyActive(match);
        const followUp = needsFollowUp(match);
        if (!active && !followUp) {
          if (existingTag) existingTag.remove();
        } else {
          const tag = existingTag || document.createElement("span");
          if (active) {
            const last = Math.max(Number(match.lastOpenedAt) || 0, Number(match.lastClickedAt) || 0);
            tag.className = "gt-row-tag gt-row-tag--active";
            tag.textContent = "Active";
            tag.title = `Active — last activity ${timeAgo(last)} (${match.openCount || 0} open${match.openCount === 1 ? "" : "s"}${
              match.clickCount ? `, ${match.clickCount} click${match.clickCount === 1 ? "" : "s"}` : ""
            })`;
          } else {
            tag.className = "gt-row-tag gt-row-tag--followup";
            tag.textContent = "Follow up";
            tag.title = `Unopened since ${formatTime(match.sentAt)} (${timeAgo(match.sentAt)})`;
          }
          if (!existingTag) {
            dateCell.prepend(tag);
          }
        }
      }
    });
  }

  function removeThreadReminder() {
    document.querySelectorAll(".gt-reminder-card").forEach((el) => el.remove());
  }

  function renderThreadReminder(match) {
    if (!match || !needsFollowUp(match)) {
      removeThreadReminder();
      return;
    }

    // Place right below the last message in the open thread (similar to Mailsuite's reminder row).
    const messages = document.querySelectorAll("div.adn, div.gs");
    const anchor = messages.length ? messages[messages.length - 1] : document.querySelector("h2.hP");
    if (!anchor || !anchor.parentElement) return;

    const existing = document.querySelector(`.gt-reminder-card[data-gt-id="${CSS.escape(match.id)}"]`);
    if (existing) return;
    removeThreadReminder();

    const card = document.createElement("div");
    card.className = "gt-reminder-card";
    card.setAttribute("data-gt-id", match.id);

    const recipientText = match.recipient || "this recipient";
    const info = document.createElement("span");
    info.className = "gt-reminder-text";
    info.textContent = `⚠️ Your email to ${recipientText} hasn't been opened yet (sent ${timeAgo(match.sentAt)}). Snooze:`;

    const actions = document.createElement("span");
    actions.className = "gt-reminder-actions";

    const addAction = (label, onClick, muted = false) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = muted ? "gt-reminder-btn gt-reminder-btn--muted" : "gt-reminder-btn";
      btn.textContent = label;
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        onClick();
      });
      actions.appendChild(btn);
    };

    [24, 48, 72].forEach((hrs) => {
      addAction(`${hrs}H`, () => {
        const snoozeUntil = Date.now() + hrs * 3600 * 1000;
        chrome.runtime.sendMessage({ type: "PATCH_EMAIL", id: match.id, patch: { snoozeUntil } }, () => {
          card.remove();
        });
      });
    });

    addAction("Disable", () => {
      chrome.runtime.sendMessage({ type: "PATCH_EMAIL", id: match.id, patch: { reminderDisabled: true } }, () => {
        card.remove();
      });
    }, true);

    card.appendChild(info);
    card.appendChild(actions);
    anchor.after(card);
  }

  function renderBadgeInThreadHeader() {
    const heading = document.querySelector("h2.hP");
    if (!heading) {
      removeThreadReminder();
      return;
    }

    const existing = heading.parentElement?.querySelector(".gt-thread-badge");
    const normTitle = normalizeText(heading.textContent);
    const match = trackedEmails.find((e) => normalizeText(e.subject) === normTitle);

    if (!match) {
      if (existing) existing.remove();
      removeThreadReminder();
      return;
    }

    const badge = existing || document.createElement("span");
    const opened = (match.openCount || 0) > 0;
    const clicked = (match.clickCount || 0) > 0;
    const active = isRecentlyActive(match);
    badge.className = `gt-thread-badge ${opened ? "gt-thread-badge--opened" : "gt-thread-badge--sent"}`;
    badge.innerHTML = opened
      ? `${CHECK_DOUBLE_SVG}<span>Read ${match.openCount}×${clicked ? ` · ${match.clickCount} click${match.clickCount === 1 ? "" : "s"}` : ""}${active ? " · Active" : ""}</span>`
      : `${CHECK_SINGLE_SVG}<span>${match.syncPending ? "Pending sync" : "Sent • Unread"}</span>`;
    badge.title = buildTooltip(match);

    if (!existing) {
      heading.after(badge);
    }

    renderThreadReminder(match);
  }

  function scanAndEnhance() {
    renderQueued = false;
    document
      .querySelectorAll('div[aria-label="Message Body"][contenteditable="true"], div.Am.Al.editable[contenteditable="true"]')
      .forEach(enhanceComposeBody);
    renderBadgesInList();
    renderBadgeInThreadHeader();
  }

  function queueScan() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(scanAndEnhance);
  }

  function loadInitialState() {
    chrome.runtime.sendMessage({ type: "GET_SETTINGS" }, (res) => {
      if (res?.ok && res.settings) {
        settings = res.settings;
        queueScan();
      }
    });
    chrome.runtime.sendMessage({ type: "GET_EMAILS" }, (res) => {
      if (res?.ok && Array.isArray(res.emails)) {
        trackedEmails = res.emails;
        queueScan();
      }
    });
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "sync" && changes.settings?.newValue) {
      settings = { ...settings, ...changes.settings.newValue };
      queueScan();
    }
    if (area === "local" && changes.trackedEmails?.newValue) {
      trackedEmails = changes.trackedEmails.newValue;
      queueScan();
    }
  });

  window.addEventListener("hashchange", queueScan);

  // Refresh ticks without having to click the extension icon: sync when Gmail
  // loads, when the tab gets focus, and every 30s while it is visible. The Worker
  // answers "unchanged" cheaply, so this costs almost nothing.
  let lastKick = 0;
  function kickSync() {
    const now = Date.now();
    if (now - lastKick < 20000) return;
    lastKick = now;
    try {
      chrome.runtime.sendMessage({ type: "SYNC_EMAILS" }, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      // Extension was reloaded; this old page script is orphaned until Gmail is refreshed.
    }
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) kickSync();
  });
  window.addEventListener("focus", kickSync);
  setInterval(() => {
    if (!document.hidden) kickSync();
  }, 30000);

  const observer = new MutationObserver(queueScan);
  observer.observe(document.documentElement, { childList: true, subtree: true });

  loadInitialState();
  kickSync();
})();
