/**
 * webhook.js
 * ---------------------------------------------------------------------------
 * Per-organization outbound webhook. Each tenant configures its own URL; when
 * a real-time punch happens for that tenant, ZKT POSTs the punch to that URL.
 * This lets every organization ingest attendance into its OWN database —
 * replacing the old single hard-coded MySQL (hris) insert.
 *
 * Payload (JSON):
 *   { event, tenantId, deviceId, deviceName, deviceIp, pin, time, status, source }
 * Optional HMAC-SHA256 signature over the raw body in header `X-ZKT-Signature`
 * (value: "sha256=<hex>") so the receiver can verify authenticity.
 */

const https = require("https");
const http = require("http");
const crypto = require("crypto");
const { URL } = require("url");

let h = null;
function bind(helpers) {
  h = helpers;
}

function post(urlStr, bodyStr, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === "https:" ? https : http;
    const req = lib.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === "https:" ? 443 : 80),
        path: u.pathname + u.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(bodyStr),
          ...headers,
        },
        timeout: 8000,
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode, body: data }));
      },
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("Webhook timeout")));
    req.write(bodyStr);
    req.end();
  });
}

// Deliver an event to a tenant's webhook (if enabled). Always logged.
async function deliver(tenantId, event, payload) {
  const s = await h.get("SELECT * FROM webhook_settings WHERE tenant_id = ?", [
    tenantId,
  ]);
  if (!s || !s.enabled || !s.url) return { skipped: true };

  const bodyStr = JSON.stringify({ event, tenantId, ...payload });
  const headers = { "X-ZKT-Event": event };
  if (s.secret) {
    headers["X-ZKT-Signature"] =
      "sha256=" +
      crypto.createHmac("sha256", s.secret).update(bodyStr).digest("hex");
  }

  // created_at is stamped in the TENANT's local time (offset from tenants table)
  const LOG_SQL = `INSERT INTO webhook_log (tenant_id, url, event, payload, status_code, ok, response, created_at)
    VALUES (?,?,?,?,?,?,?, datetime('now', (SELECT COALESCE(tz_offset_minutes,360) FROM tenants WHERE id = ?) || ' minutes'))`;

  try {
    const res = await post(s.url, bodyStr, headers);
    const ok = res.status >= 200 && res.status < 300;
    await h.run(LOG_SQL, [
      tenantId, s.url, event, bodyStr, res.status, ok ? 1 : 0,
      String(res.body).slice(0, 500), tenantId,
    ]);
    return { ok, status: res.status };
  } catch (err) {
    await h.run(LOG_SQL, [
      tenantId, s.url, event, bodyStr, 0, 0, err.message, tenantId,
    ]);
    return { ok: false, error: err.message };
  }
}

// Fired on each real-time punch (fire-and-forget from broadcast()).
async function notifyPunch(tenantId, punch) {
  return deliver(tenantId, "attendance.punch", punch);
}

module.exports = { bind, deliver, notifyPunch };
