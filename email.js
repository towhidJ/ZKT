/**
 * email.js
 * ---------------------------------------------------------------------------
 * Platform email notifications (nodemailer). Same philosophy as sms.js:
 * without SMTP credentials it runs in MOCK mode — everything is logged to
 * email_log so the flow is testable; add SMTP_* to .env to go live.
 *
 * Events wired from zkttcp.js / routes.js:
 *   - subscription.expiring  (7 days / 1 day before expiry, daily check)
 *   - device.offline         (device down > 10 min)
 *   - account.welcome        (new org account created with an email)
 */

let nodemailer = null;
try {
  nodemailer = require("nodemailer");
} catch (_) {
  /* dependency not installed → mock mode */
}

let h = null;
function bind(helpers) {
  h = helpers;
}

const SMTP = {
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT) || 587,
  user: process.env.SMTP_USER,
  pass: process.env.SMTP_PASS,
  from: process.env.SMTP_FROM || "ZKT SaaS <no-reply@localhost>",
};

const live = !!(nodemailer && SMTP.host && SMTP.user && SMTP.pass);
let transporter = null;
if (live) {
  transporter = nodemailer.createTransport({
    host: SMTP.host,
    port: SMTP.port,
    secure: SMTP.port === 465,
    auth: { user: SMTP.user, pass: SMTP.pass },
  });
}

const LOG_SQL = `INSERT INTO email_log (tenant_id, to_email, subject, body, event, status, response, created_at)
  VALUES (?,?,?,?,?,?,?, datetime('now', (SELECT COALESCE(tz_offset_minutes,360) FROM tenants WHERE id = COALESCE(?, -1)) || ' minutes'))`;

async function sendMail(tenantId, to, subject, body, event) {
  if (!to) return { skipped: "no recipient" };
  try {
    if (!live) {
      console.log(`📧 [email mock] → ${to}: ${subject}`);
      await h.run(LOG_SQL, [tenantId, to, subject, body, event, "sent", "MOCK", tenantId]);
      return { ok: true, mock: true };
    }
    const info = await transporter.sendMail({
      from: SMTP.from,
      to,
      subject,
      text: body,
    });
    await h.run(LOG_SQL, [
      tenantId, to, subject, body, event, "sent",
      String(info.messageId || "").slice(0, 200), tenantId,
    ]);
    return { ok: true };
  } catch (err) {
    await h.run(LOG_SQL, [tenantId, to, subject, body, event, "failed", err.message, tenantId]);
    console.error("❌ email failed:", err.message);
    return { ok: false, error: err.message };
  }
}

// All org_admin emails for a tenant.
async function orgAdminEmails(tenantId) {
  const rows = await h.all(
    `SELECT email FROM accounts
     WHERE tenant_id = ? AND role = 'org_admin' AND status = 'active'
       AND email IS NOT NULL AND email != ''`,
    [tenantId],
  );
  return rows.map((r) => r.email);
}

// ── Subscription expiry reminders (call daily) ─────────────────────────────
// Emails org admins when the current subscription expires in 7 or 1 day(s).
// email_log itself is the dedup: one reminder per tenant+days_left+expiry.
async function checkExpiringSubscriptions() {
  const rows = await h.all(`
    SELECT t.id AS tenant_id, t.name, s.expiry_date, p.name AS package,
      CAST(julianday(s.expiry_date) - julianday(date('now', COALESCE(t.tz_offset_minutes,360) || ' minutes')) AS INTEGER) AS days_left
    FROM tenants t
    JOIN subscriptions s ON s.id = (SELECT MAX(id) FROM subscriptions WHERE tenant_id = t.id)
    JOIN packages p ON p.id = s.package_id
    WHERE t.status = 'active'`);

  for (const r of rows) {
    if (r.days_left !== 7 && r.days_left !== 1) continue;
    const event = `subscription.expiring.${r.days_left}d.${r.expiry_date}`;
    const already = await h.get(
      "SELECT id FROM email_log WHERE tenant_id = ? AND event = ? LIMIT 1",
      [r.tenant_id, event],
    );
    if (already) continue;
    const emails = await orgAdminEmails(r.tenant_id);
    for (const to of emails) {
      await sendMail(
        r.tenant_id,
        to,
        `Your ${r.package} subscription expires in ${r.days_left} day(s)`,
        `Dear admin,\n\nThe ${r.package} subscription for "${r.name}" expires on ${r.expiry_date}.\nPlease renew to avoid service interruption.\n\n— ZKT SaaS`,
        event,
      );
    }
    // even with no admin emails, log once so we don't rescan forever
    if (emails.length === 0) {
      await h.run(LOG_SQL, [
        r.tenant_id, "", `expiry reminder (${r.days_left}d)`, "no admin email on file",
        event, "skipped", "no recipients", r.tenant_id,
      ]);
    }
  }
}

// ── Device offline alerts (call every few minutes with deviceState) ────────
const OFFLINE_ALERT_MS = 10 * 60 * 1000;
async function checkOfflineDevices(deviceState) {
  const now = Date.now();
  for (const id in deviceState) {
    const dev = deviceState[id];
    if (dev.online) {
      dev.offlineSince = null;
      dev.offlineAlerted = false;
      continue;
    }
    if (!dev.offlineSince) dev.offlineSince = now;
    if (dev.offlineAlerted || now - dev.offlineSince < OFFLINE_ALERT_MS) continue;
    dev.offlineAlerted = true;
    if (!dev.tenant_id) continue;
    const emails = await orgAdminEmails(dev.tenant_id);
    for (const to of emails) {
      await sendMail(
        dev.tenant_id,
        to,
        `Device offline: ${dev.name || id}`,
        `Device "${dev.name || id}" (${dev.ip || "?"}) has been offline for more than 10 minutes.\nPunches are not being received from it.\n\n— ZKT SaaS`,
        "device.offline",
      );
    }
  }
}

// ── Welcome email on account creation ─────────────────────────────────────
async function sendWelcome(tenantId, email, username) {
  if (!email) return;
  return sendMail(
    tenantId,
    email,
    "Welcome to ZKT SaaS",
    `Hello,\n\nAn account (${username}) has been created for you on ZKT SaaS.\nSign in with your username and the password you were given, and change the password after first login.\n\n— ZKT SaaS`,
    "account.welcome",
  );
}

module.exports = {
  bind,
  sendMail,
  checkExpiringSubscriptions,
  checkOfflineDevices,
  sendWelcome,
  isLive: () => live,
};
