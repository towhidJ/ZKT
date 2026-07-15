/**
 * auth.js
 * ---------------------------------------------------------------------------
 * Login, JWT tokens, role/tenant middleware, and subscription+limit gating.
 *
 * Accounts live in zkt.db (accounts table). Passwords are bcrypt-hashed.
 * A JWT (12h) carries { accountId, tenantId, role }.
 *
 * Roles:
 *   super_admin – platform owner (tenant_id NULL), manages tenants/packages
 *   org_admin   – an organization's admin, manages its devices/members
 *   operator    – limited org user (read/attendance)
 */

const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");

const JWT_SECRET = process.env.JWT_SECRET || "zkt-saas-dev-secret-change-me";
const TOKEN_TTL = "12h";

// Never run on the public internet with the baked-in dev secret.
if (
  process.env.NODE_ENV === "production" &&
  JWT_SECRET === "zkt-saas-dev-secret-change-me"
) {
  console.error(
    "❌ FATAL: JWT_SECRET is not set. Set a strong JWT_SECRET in .env before running in production.",
  );
  process.exit(1);
}

// ── Login rate limiting (in-memory, per IP+username) ───────────────────────
const RATE_LIMIT = { max: 10, windowMs: 60_000 };
const loginAttempts = new Map(); // key → [timestamps]

function loginRateLimiter(req, res, next) {
  const key = `${req.ip}|${(req.body && req.body.username) || ""}`;
  const now = Date.now();
  const hits = (loginAttempts.get(key) || []).filter(
    (t) => now - t < RATE_LIMIT.windowMs,
  );
  if (hits.length >= RATE_LIMIT.max) {
    return res
      .status(429)
      .json({ error: "Too many login attempts. Try again in a minute." });
  }
  hits.push(now);
  loginAttempts.set(key, hits);
  // opportunistic cleanup so the map can't grow unbounded
  if (loginAttempts.size > 10_000) loginAttempts.clear();
  next();
}

const PASSWORD_MIN = 6;

let h = null; // db helpers { run, get, all }
function bindDb(helpers) {
  h = helpers;
}

async function hashPassword(plain) {
  return bcrypt.hash(plain, 10);
}

async function login(username, password) {
  const acc = await h.get(
    "SELECT * FROM accounts WHERE username = ? AND status = 'active'",
    [username],
  );
  if (!acc) throw new Error("Invalid username or password");
  const ok = await bcrypt.compare(password, acc.password_hash);
  if (!ok) throw new Error("Invalid username or password");

  const token = jwt.sign(
    { accountId: acc.id, tenantId: acc.tenant_id, role: acc.role },
    JWT_SECRET,
    { expiresIn: TOKEN_TTL },
  );
  return {
    token,
    account: {
      id: acc.id,
      username: acc.username,
      role: acc.role,
      tenantId: acc.tenant_id,
      name: acc.name,
    },
  };
}

// ── Middleware ─────────────────────────────────────────────────────────────
function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Not authenticated" });
  try {
    req.account = jwt.verify(token, JWT_SECRET);
    next();
  } catch (e) {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.account || !roles.includes(req.account.role)) {
      return res.status(403).json({ error: "Forbidden" });
    }
    next();
  };
}

// Resolve which tenant a request operates on.
// super_admin may target any tenant via :tenantId param or ?tenantId / body.
// org users are locked to their own tenant.
function resolveTenantId(req) {
  if (req.account.role === "super_admin") {
    return (
      req.params.tenantId ||
      req.query.tenantId ||
      (req.body && req.body.tenantId) ||
      req.account.tenantId
    );
  }
  return req.account.tenantId;
}

// Load the tenant's currently-active subscription + package limits.
// Returns null if none / expired.
async function getActiveSubscription(tenantId) {
  // "today" is evaluated in the tenant's own timezone; the tenant's offset is
  // also returned so org routes can localize their own "now" computations.
  const row = await h.get(
    `SELECT s.*, p.name AS package_name, p.max_devices, p.max_users,
            p.sms_enabled, p.sms_monthly_limit, p.reports_enabled,
            t.tz_offset_minutes
     FROM subscriptions s
     JOIN packages p ON p.id = s.package_id
     JOIN tenants t ON t.id = s.tenant_id
     WHERE s.tenant_id = ? AND s.status = 'active'
       AND s.expiry_date >= date('now', COALESCE(t.tz_offset_minutes,360) || ' minutes')
     ORDER BY s.expiry_date DESC LIMIT 1`,
    [tenantId],
  );
  return row || null;
}

// Gate a tenant route on a valid subscription; attaches req.tenantId + req.sub.
function requireActiveSubscription(req, res, next) {
  const tenantId = resolveTenantId(req);
  if (!tenantId) return res.status(400).json({ error: "No tenant context" });
  getActiveSubscription(tenantId)
    .then((sub) => {
      if (!sub) {
        return res
          .status(402)
          .json({ error: "No active subscription for this organization" });
      }
      req.tenantId = tenantId;
      req.sub = sub;
      next();
    })
    .catch((e) => res.status(500).json({ error: e.message }));
}

// Enforce a numeric package limit (e.g. max_devices) against a current count.
async function checkLimit(tenantId, limitField, table) {
  const sub = await getActiveSubscription(tenantId);
  if (!sub) return { allowed: false, reason: "No active subscription" };
  const limit = sub[limitField];
  const { n } = await h.get(
    `SELECT COUNT(*) AS n FROM ${table} WHERE tenant_id = ?`,
    [tenantId],
  );
  if (n >= limit)
    return {
      allowed: false,
      reason: `Package limit reached (${limitField.replace("max_", "")}: ${limit})`,
    };
  return { allowed: true, current: n, limit };
}

module.exports = {
  bindDb,
  hashPassword,
  login,
  requireAuth,
  requireRole,
  resolveTenantId,
  getActiveSubscription,
  requireActiveSubscription,
  checkLimit,
  loginRateLimiter,
  PASSWORD_MIN,
};
