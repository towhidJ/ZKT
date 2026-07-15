/**
 * sms.js
 * ---------------------------------------------------------------------------
 * Per-tenant SMS sender. Default provider: SSL Wireless / MIM (Bangladesh),
 * but the HTTP shape is configurable (api_url) so any JSON HTTP SMS gateway
 * can be plugged in. If a tenant has no credentials configured, it runs in
 * MOCK mode (logs + records the SMS) so the flow is testable without a gateway.
 *
 * Called on every attendance punch (fire-and-forget) via notifyPunch().
 * Respects the package's sms_enabled flag + sms_monthly_limit.
 */

const https = require("https");
const http = require("http");
const { URL } = require("url");

let h = null; // db helpers
let getActiveSubscription = null;
function bind(helpers, subFn) {
  h = helpers;
  getActiveSubscription = subFn;
}

function httpPostJson(urlStr, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === "https:" ? https : http;
    const payload = JSON.stringify(body);
    const req = lib.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === "https:" ? 443 : 80),
        path: u.pathname + u.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode, body: data }));
      },
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

// Count SMS already sent this calendar month (for monthly-limit gating).
// "This month" is evaluated in the TENANT's own timezone.
async function smsSentThisMonth(tenantId) {
  const row = await h.get(
    `SELECT COUNT(*) AS n FROM sms_log
     WHERE tenant_id = ? AND status = 'sent'
       AND date(created_at) >= date('now',
         (SELECT COALESCE(tz_offset_minutes,360) FROM tenants WHERE id = ?) || ' minutes',
         'start of month')`,
    [tenantId, tenantId],
  );
  return row.n;
}

function renderTemplate(tpl, vars) {
  const base =
    tpl ||
    "Dear guardian, {name} (ID {pin}) punched attendance at {time} on {date}.";
  return base
    .replace(/{name}/g, vars.name || "")
    .replace(/{pin}/g, vars.pin || "")
    .replace(/{time}/g, vars.time || "")
    .replace(/{date}/g, vars.date || "")
    .replace(/{status}/g, vars.status || "");
}

// created_at is stamped in the TENANT's local time (offset from tenants table)
const SMS_LOG_SQL = `INSERT INTO sms_log (tenant_id, member_id, phone, message, status, response, created_at)
  VALUES (?,?,?,?,?,?, datetime('now', (SELECT COALESCE(tz_offset_minutes,360) FROM tenants WHERE id = ?) || ' minutes'))`;

// Send one SMS through the tenant's configured gateway (or mock).
async function sendSms(tenantId, phone, message, memberId) {
  const settings = await h.get(
    "SELECT * FROM sms_settings WHERE tenant_id = ?",
    [tenantId],
  );

  // No credentials → MOCK (still logged so the app flow is verifiable)
  if (!settings || !settings.api_url || !settings.api_token) {
    console.log(`📭 [SMS mock] tenant ${tenantId} → ${phone}: ${message}`);
    await h.run(SMS_LOG_SQL, [
      tenantId, memberId || null, phone, message, "sent", "MOCK", tenantId,
    ]);
    return { ok: true, mock: true };
  }

  try {
    // SSL Wireless v3 style body; adjust api_url/field names per gateway docs.
    const body = {
      api_token: settings.api_token,
      sid: settings.sid,
      msisdn: phone,
      sms: message,
      csms_id: `${tenantId}-${Date.now()}`,
    };
    const res = await httpPostJson(settings.api_url, body);
    const ok = res.status >= 200 && res.status < 300;
    await h.run(SMS_LOG_SQL, [
      tenantId, memberId || null, phone, message,
      ok ? "sent" : "failed", String(res.body).slice(0, 500), tenantId,
    ]);
    return { ok, response: res.body };
  } catch (err) {
    await h.run(SMS_LOG_SQL, [
      tenantId, memberId || null, phone, message, "failed", err.message, tenantId,
    ]);
    return { ok: false, error: err.message };
  }
}

/**
 * Fire an attendance SMS for a punch, if the tenant's package allows it.
 * @param {number} tenantId
 * @param {string} pin        device user id
 * @param {string} timeStr    punch time
 * @param {string} statusStr  raw status/type (optional)
 */
async function notifyPunch(tenantId, pin, timeStr, statusStr) {
  try {
    if (!tenantId) return;

    const sub = await getActiveSubscription(tenantId);
    if (!sub || !sub.sms_enabled) return; // package has no SMS

    if (sub.sms_monthly_limit > 0) {
      const used = await smsSentThisMonth(tenantId);
      if (used >= sub.sms_monthly_limit) {
        console.warn(
          `⚠️  [SMS] tenant ${tenantId} monthly limit reached (${sub.sms_monthly_limit})`,
        );
        return;
      }
    }

    const member = await h.get(
      "SELECT * FROM members WHERE tenant_id = ? AND pin = ? AND status = 'active'",
      [tenantId, String(pin)],
    );
    if (!member) return; // unknown/untracked person — no SMS

    const settings = await h.get(
      "SELECT * FROM sms_settings WHERE tenant_id = ?",
      [tenantId],
    );
    const sendTo = (settings && settings.send_to) || "guardian";

    const t = new Date(timeStr);
    const vars = {
      name: member.name,
      pin: member.pin,
      time: isNaN(t) ? String(timeStr) : t.toTimeString().slice(0, 8),
      date: isNaN(t)
        ? String(timeStr).slice(0, 10)
        : t.toISOString().slice(0, 10),
      status: statusStr || "",
    };
    const message = renderTemplate(settings && settings.template, vars);

    const targets = [];
    if (sendTo === "self" || sendTo === "both") {
      if (member.phone) targets.push(member.phone);
    }
    if (sendTo === "guardian" || sendTo === "both") {
      if (member.guardian_phone) targets.push(member.guardian_phone);
    }
    if (targets.length === 0 && member.phone) targets.push(member.phone);

    for (const phone of targets) {
      await sendSms(tenantId, phone, message, member.id);
    }
  } catch (err) {
    console.error("❌ [SMS] notifyPunch failed:", err.message);
  }
}

module.exports = { bind, sendSms, notifyPunch, smsSentThisMonth };
