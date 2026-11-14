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

// created_at is stamped in the TENANT's local time (offset from tenants table)
const LOG_SQL = `INSERT INTO webhook_log (tenant_id, url, event, payload, status_code, ok, response, created_at)
  VALUES (?,?,?,?,?,?,?, datetime('now', (SELECT COALESCE(tz_offset_minutes,360) FROM tenants WHERE id = ?) || ' minutes'))`;

// Failed deliveries are parked here so the punch is never lost — see
// webhook_dead_letter in saas-db.js and POST /api/org/webhook/replay.
const DEAD_SQL = `INSERT INTO webhook_dead_letter (tenant_id, webhook_id, url, event, payload, status_code, error, attempts, created_at)
  VALUES (?,?,?,?,?,?,?,?, datetime('now', (SELECT COALESCE(tz_offset_minutes,360) FROM tenants WHERE id = ?) || ' minutes'))`;

const MAX_ATTEMPTS = Number(process.env.WEBHOOK_MAX_ATTEMPTS ?? 4);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * একটা delivery retry করার মত কি না।
 * 5xx আর network/timeout = সাময়িক, retry করলে কাজ হতে পারে।
 * 4xx (যেমন 401 invalid signature) = config ভুল; retry করে লাভ নেই, সরাসরি
 * dead-letter এ রেখে দেওয়াই ঠিক যাতে secret ঠিক করার পর replay করা যায়।
 */
function isRetryable(status) {
  return status === 0 || status >= 500;
}

// POST an event to a SINGLE webhook config row, logging the outcome.
//
// আগে এটা এক চেষ্টায় হাল ছেড়ে দিত — কোনো retry, queue বা dead-letter ছিল না।
// ফলে receiver একটু সময়ের জন্য ভুল secret নিয়ে থাকলেও ওই সময়ের প্রতিটা punch
// চিরতরে হারিয়ে যেত (প্রোডাকশনে একদিনে ২২,৩৯০টা delivery এভাবে ঝরেছে)।
async function deliverOne(tenantId, event, bodyStr, s) {
  const headers = { "X-ZKT-Event": event };
  if (s.secret) {
    headers["X-ZKT-Signature"] =
      "sha256=" +
      crypto.createHmac("sha256", s.secret).update(bodyStr).digest("hex");
  }

  let status = 0;
  let response = "";
  let error = null;

  for (let attempt = 1; attempt <= Math.max(1, MAX_ATTEMPTS); attempt++) {
    try {
      const res = await post(s.url, bodyStr, headers);
      status = res.status;
      response = String(res.body).slice(0, 500);
      error = null;
    } catch (err) {
      status = 0;
      response = err.message;
      error = err.message;
    }

    const ok = status >= 200 && status < 300;

    // শুধু শেষ ফলাফলটাই webhook_log এ যায়, নাহলে প্রতিটা retry আলাদা row
    // বানিয়ে log টা ফুলে যেত আর ok/fail হিসাব ভুল দেখাত।
    if (ok || !isRetryable(status) || attempt === Math.max(1, MAX_ATTEMPTS)) {
      await h.run(LOG_SQL, [
        tenantId, s.url, event, bodyStr, status, ok ? 1 : 0, response, tenantId,
      ]);

      if (!ok) {
        try {
          await h.run(DEAD_SQL, [
            tenantId, s.id ?? null, s.url, event, bodyStr, status,
            error || response, attempt, tenantId,
          ]);
        } catch (e) {
          console.error("❌ dead-letter write failed:", e.message);
        }
      }
      return ok ? { ok, status } : { ok: false, status, error: error || response };
    }

    // Exponential backoff: 500ms, 1s, 2s …
    await sleep(500 * 2 ** (attempt - 1));
  }
}

// Deliver an event to ALL of a tenant's enabled webhooks. Each is logged.
async function deliver(tenantId, event, payload) {
  const rows = await h.all(
    "SELECT * FROM webhook_settings WHERE tenant_id = ? AND enabled = 1 AND url IS NOT NULL AND url != ''",
    [tenantId],
  );
  if (!rows || rows.length === 0) return { skipped: true };

  const bodyStr = JSON.stringify({ event, tenantId, ...payload });
  const results = await Promise.all(
    rows.map((s) => deliverOne(tenantId, event, bodyStr, s)),
  );

  // Aggregate: ok if at least one delivered; report per-webhook detail too.
  const ok = results.some((r) => r.ok);
  return { ok, count: results.length, results };
}

// Fired on each real-time punch (fire-and-forget from broadcast()).
async function notifyPunch(tenantId, punch) {
  return deliver(tenantId, "attendance.punch", punch);
}

/**
 * History/backfill punches — sent as ONE batch instead of a call per punch.
 *
 * Without this, punches read from a device's stored log (source: "history")
 * never reached the tenant at all: broadcast() only fired the webhook for
 * "realtime" punches, so a device that was offline for a few days — or a
 * tenant whose webhook was configured later — silently lost those days.
 *
 * Receivers must treat this as idempotent (same pin+time may arrive again).
 */
async function notifyPunchBatch(tenantId, records, common = {}) {
  if (!Array.isArray(records) || records.length === 0) return { skipped: true };
  return deliver(tenantId, "attendance.batch", { ...common, records });
}

module.exports = { bind, deliver, notifyPunch, notifyPunchBatch };
