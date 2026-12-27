/**
 * Optional: Free Daily Report Email via Google Apps Script (lands in your Gmail inbox
 * just like "Mailsuite Daily Report" — zero third-party services, zero cost).
 *
 * Setup (2 minutes):
 * 1. Open https://script.google.com -> New project.
 * 2. Paste this file and set WORKER_URL + API_SECRET (use Project Settings -> Script Properties!).
 * 3. Add a Time-driven Trigger -> Day timer -> 8am to 9am -> run `sendDailyTrackerReport`.
 */

function sendDailyTrackerReport() {
  const props = PropertiesService.getScriptProperties();
  const workerUrl = (props.getProperty("WORKER_URL") || "").replace(/\/+$/, "");
  const apiSecret = props.getProperty("API_SECRET");
  if (!workerUrl || !apiSecret) {
    throw new Error("Set WORKER_URL and API_SECRET in Project Settings -> Script Properties.");
  }

  const res = UrlFetchApp.fetch(workerUrl + "/api/report?hours=24", {
    headers: { Authorization: "Bearer " + apiSecret },
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) {
    throw new Error("Report fetch failed (" + res.getResponseCode() + "): " + res.getContentText());
  }

  const report = JSON.parse(res.getContentText());
  const t = report.totals || {};
  if (!t.tracked && !t.active && !t.followup) {
    return; // Skip empty days.
  }

  const esc = function (s) {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  };
  const dateLabel = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "MMM d, yyyy");
  const subject = "Read Tracker Daily Report " + dateLabel + ": " + report.summary;

  const renderList = function (title, items, badgeColor, badgeText) {
    if (!items || !items.length) return "";
    const rows = items
      .map(function (e) {
        return (
          '<li style="margin:6px 0;font-size:13px;color:#1e293b;">' +
          '<strong>' + esc(e.subject || "(No subject)") + '</strong>' +
          ' <span style="color:#64748b;">&mdash; ' + esc(e.recipient || "Unknown") + '</span>' +
          ' <span style="background:' + badgeColor + ';padding:1px 6px;border-radius:999px;font-size:11px;font-weight:600;">' + esc(badgeText(e)) + '</span>' +
          "</li>"
        );
      })
      .join("");
    return '<h3 style="margin:18px 0 6px;font-size:14px;color:#0f172a;">' + title + "</h3><ul style='padding-left:18px;margin:0;'>" + rows + "</ul>";
  };

  const html =
    '<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:560px;color:#0f172a;">' +
    '<h2 style="margin:0 0 4px;font-size:18px;color:#0077cc;">&#10003;&#10003; Daily Read Report</h2>' +
    '<p style="margin:0 0 14px;font-size:13px;color:#64748b;">' + esc(dateLabel) + " &middot; " + esc(report.summary) + "</p>" +
    '<table style="width:100%;border-collapse:collapse;margin-bottom:14px;">' +
    '<tr>' +
    '<td style="padding:10px;border:1px solid #e2e8f0;text-align:center;"><div style="font-size:20px;font-weight:700;">' + (t.tracked || 0) + '</div><div style="font-size:11px;color:#64748b;">Tracked</div></td>' +
    '<td style="padding:10px;border:1px solid #e2e8f0;text-align:center;"><div style="font-size:20px;font-weight:700;color:#0095f6;">' + (t.read || 0) + '</div><div style="font-size:11px;color:#64748b;">Read</div></td>' +
    '<td style="padding:10px;border:1px solid #e2e8f0;text-align:center;"><div style="font-size:20px;font-weight:700;color:#d97706;">' + (t.unread || 0) + '</div><div style="font-size:11px;color:#64748b;">Unread</div></td>' +
    '<td style="padding:10px;border:1px solid #e2e8f0;text-align:center;"><div style="font-size:20px;font-weight:700;color:#0d9488;">' + (t.clicks || 0) + '</div><div style="font-size:11px;color:#64748b;">Clicks</div></td>' +
    '</tr></table>' +
    renderList("Recently Active (" + (report.activeEmails || []).length + ")", report.activeEmails, "#e7f5ff", function (e) {
      return (e.openCount || 0) + " read" + (e.clickCount ? ", " + e.clickCount + " click" : "");
    }) +
    renderList("Needs Follow-up (" + (report.unopenedEmails || []).length + ")", report.unopenedEmails, "#fef3c7", function () {
      return "Unread 24h+";
    }) +
    "</div>";

  MailApp.sendEmail({
    to: Session.getActiveUser().getEmail(),
    subject: subject,
    body: "Read Tracker Daily Report (" + dateLabel + "): " + report.summary,
    htmlBody: html,
  });
}
