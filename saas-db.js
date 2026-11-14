/**
 * saas-db.js
 * ---------------------------------------------------------------------------
 * Multi-tenant SaaS schema on top of the existing SQLite `zkt.db`.
 *
 * Adds: tenants (organizations), packages, subscriptions, accounts (login),
 * members (students/employees whose attendance is tracked), sms_settings,
 * sms_log. Also migrates tenant_id onto the existing devices & attendance_logs
 * tables, and seeds a super-admin + default packages + a default tenant so the
 * previously-configured devices keep working.
 *
 * Exposes small promise helpers (run/get/all) so the rest of the app can use
 * async/await instead of sqlite3 callbacks.
 */

const bcrypt = require("bcryptjs");

// Promise wrappers around the callback-based sqlite3 `db`.
function makeHelpers(db) {
  const run = (sql, params = []) =>
    new Promise((resolve, reject) => {
      db.run(sql, params, function (err) {
        if (err) reject(err);
        else resolve({ lastID: this.lastID, changes: this.changes });
      });
    });
  const get = (sql, params = []) =>
    new Promise((resolve, reject) => {
      db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
    });
  const all = (sql, params = []) =>
    new Promise((resolve, reject) => {
      db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
    });
  return { run, get, all };
}

// Add a column to an existing table only if it isn't there yet.
async function addColumnIfMissing(helpers, table, column, definition) {
  const cols = await helpers.all(`PRAGMA table_info(${table})`);
  if (!cols.some((c) => c.name === column)) {
    await helpers.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    console.log(`🛠️  migrated: ${table}.${column} added`);
  }
}

// Old databases had ONE webhook per tenant (tenant_id was the PRIMARY KEY and
// there was no `id` column). Rebuild the table so a tenant can have many rows,
// carrying the single existing webhook over as the first row.
async function migrateWebhooksToMulti(h) {
  const cols = await h.all(`PRAGMA table_info(webhook_settings)`);
  if (cols.some((c) => c.name === "id")) return; // already multi-webhook shape

  await h.run(`ALTER TABLE webhook_settings RENAME TO webhook_settings_old`);
  await h.run(`CREATE TABLE webhook_settings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL,
    label TEXT,
    url TEXT,
    secret TEXT,
    enabled INTEGER DEFAULT 0,
    events TEXT DEFAULT 'attendance'
  )`);
  await h.run(
    `INSERT INTO webhook_settings (tenant_id, label, url, secret, enabled, events)
     SELECT tenant_id, 'Default', url, secret, enabled, events FROM webhook_settings_old`,
  );
  await h.run(`DROP TABLE webhook_settings_old`);
  console.log("🛠️  migrated: webhook_settings → multiple webhooks per tenant");
}

async function initSaasSchema(db) {
  const h = makeHelpers(db);

  // ── Organizations (tenants) ────────────────────────────────────────────
  await h.run(`CREATE TABLE IF NOT EXISTS tenants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    slug TEXT UNIQUE,
    type TEXT DEFAULT 'school',
    status TEXT DEFAULT 'active',
    created_at TEXT DEFAULT (datetime('now','+6 hours'))
  )`);

  // ── Subscription packages ──────────────────────────────────────────────
  await h.run(`CREATE TABLE IF NOT EXISTS packages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    max_devices INTEGER DEFAULT 1,
    max_users INTEGER DEFAULT 100,
    sms_enabled INTEGER DEFAULT 0,
    sms_monthly_limit INTEGER DEFAULT 0,
    reports_enabled INTEGER DEFAULT 1,
    price REAL DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','+6 hours'))
  )`);

  // ── Subscriptions (assigned by super-admin) ────────────────────────────
  await h.run(`CREATE TABLE IF NOT EXISTS subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL,
    package_id INTEGER NOT NULL,
    start_date TEXT,
    expiry_date TEXT,
    status TEXT DEFAULT 'active',
    created_at TEXT DEFAULT (datetime('now','+6 hours'))
  )`);

  // ── Login accounts ─────────────────────────────────────────────────────
  // tenant_id NULL  => super_admin (platform owner)
  await h.run(`CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL,
    name TEXT,
    email TEXT,
    status TEXT DEFAULT 'active',
    created_at TEXT DEFAULT (datetime('now','+6 hours'))
  )`);

  // ── Members = students/employees whose attendance is tracked ───────────
  await h.run(`CREATE TABLE IF NOT EXISTS members (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL,
    pin TEXT NOT NULL,
    name TEXT,
    phone TEXT,
    guardian_phone TEXT,
    class_name TEXT,
    section TEXT,
    status TEXT DEFAULT 'active',
    created_at TEXT DEFAULT (datetime('now','+6 hours')),
    UNIQUE(tenant_id, pin)
  )`);

  // ── Per-tenant SMS gateway settings ────────────────────────────────────
  await h.run(`CREATE TABLE IF NOT EXISTS sms_settings (
    tenant_id INTEGER PRIMARY KEY,
    provider TEXT DEFAULT 'sslwireless',
    api_url TEXT,
    api_token TEXT,
    sid TEXT,
    template TEXT,
    send_to TEXT DEFAULT 'guardian'
  )`);

  // ── SMS audit log (also used for monthly-limit counting) ───────────────
  await h.run(`CREATE TABLE IF NOT EXISTS sms_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL,
    member_id INTEGER,
    phone TEXT,
    message TEXT,
    status TEXT,
    response TEXT,
    created_at TEXT DEFAULT (datetime('now','+6 hours'))
  )`);

  // ── Per-tenant outbound webhooks (each org routes punches to its own DB) ──
  // A tenant may configure MANY webhooks; each enabled one receives every event.
  await h.run(`CREATE TABLE IF NOT EXISTS webhook_settings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL,
    label TEXT,
    url TEXT,
    secret TEXT,
    enabled INTEGER DEFAULT 0,
    events TEXT DEFAULT 'attendance'
  )`);
  await migrateWebhooksToMulti(h);
  await h.run(`CREATE INDEX IF NOT EXISTS idx_webhook_tenant
    ON webhook_settings (tenant_id)`);

  // ── Email audit log (expiry reminders, offline alerts, welcome mails) ───
  await h.run(`CREATE TABLE IF NOT EXISTS email_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER,
    to_email TEXT,
    subject TEXT,
    body TEXT,
    event TEXT,
    status TEXT,
    response TEXT,
    created_at TEXT DEFAULT (datetime('now','+6 hours'))
  )`);

  // ── Dead letter: যেসব delivery শেষ চেষ্টাতেও fail করেছে ──────────────────
  // আগে fail করা punch শুধু webhook_log এ ok=0 হিসেবে থাকত — payload টা আর
  // কোথাও ছিল না, তাই receiver ঠিক হওয়ার পরেও সেগুলো আর পাঠানো যেত না।
  // এখানে payload টা রেখে দিলে secret/endpoint ঠিক করার পর replay করা যায়।
  await h.run(`CREATE TABLE IF NOT EXISTS webhook_dead_letter (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL,
    webhook_id INTEGER,
    url TEXT,
    event TEXT,
    payload TEXT,
    status_code INTEGER,
    error TEXT,
    attempts INTEGER,
    replayed_at TEXT,
    created_at TEXT DEFAULT (datetime('now','+6 hours'))
  )`);
  await h.run(`CREATE INDEX IF NOT EXISTS idx_deadletter_pending
    ON webhook_dead_letter (tenant_id, replayed_at)`);

  await h.run(`CREATE TABLE IF NOT EXISTS webhook_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL,
    url TEXT,
    event TEXT,
    payload TEXT,
    status_code INTEGER,
    ok INTEGER,
    response TEXT,
    created_at TEXT DEFAULT (datetime('now','+6 hours'))
  )`);

  // ── Migrate tenant scoping onto existing tables ────────────────────────
  await addColumnIfMissing(h, "devices", "tenant_id", "INTEGER");
  await addColumnIfMissing(h, "attendance_logs", "tenant_id", "INTEGER");

  // ── International: per-tenant timezone (minutes east of UTC; 360 = BD) ──
  await addColumnIfMissing(h, "tenants", "tz_offset_minutes", "INTEGER DEFAULT 360");

  // ── ADMS push devices are matched by serial number ──────────────────────
  await addColumnIfMissing(h, "devices", "serial", "TEXT");

  // ── BioTime terminals may alternatively be matched by their terminal IP ──
  await addColumnIfMissing(h, "devices", "terminal_ip", "TEXT");

  // ── i18n: per-account UI language ────────────────────────────────────────
  await addColumnIfMissing(h, "accounts", "language", "TEXT DEFAULT 'en'");

  // ── Cloud agent keys (LAN agents authenticate with these) ───────────────
  await h.run(`CREATE TABLE IF NOT EXISTS agent_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL,
    key TEXT UNIQUE NOT NULL,
    name TEXT,
    last_seen TEXT,
    created_at TEXT DEFAULT (datetime('now','+6 hours'))
  )`);

  // ── Indexes: every hot query filters on these; without them each request
  //    full-scans the tables while punch INSERTs hold the write lock ────────
  await h.run(`CREATE INDEX IF NOT EXISTS idx_att_tenant_time
    ON attendance_logs (tenant_id, time)`);
  await h.run(`CREATE INDEX IF NOT EXISTS idx_att_pin_time
    ON attendance_logs (pin, time)`);
  await h.run(`CREATE INDEX IF NOT EXISTS idx_devices_tenant
    ON devices (tenant_id)`);
  await h.run(`CREATE INDEX IF NOT EXISTS idx_members_tenant
    ON members (tenant_id)`);
  await h.run(`CREATE INDEX IF NOT EXISTS idx_subs_tenant_status
    ON subscriptions (tenant_id, status)`);
  await h.run(`CREATE INDEX IF NOT EXISTS idx_smslog_tenant_status
    ON sms_log (tenant_id, status, created_at)`);

  // ── Seeds ──────────────────────────────────────────────────────────────
  await seedDefaults(h);

  return h;
}

async function seedDefaults(h) {
  // Default packages
  const pkgCount = await h.get("SELECT COUNT(*) AS n FROM packages");
  if (pkgCount.n === 0) {
    await h.run(
      `INSERT INTO packages (name, max_devices, max_users, sms_enabled, sms_monthly_limit, reports_enabled, price)
       VALUES (?,?,?,?,?,?,?)`,
      ["Basic", 1, 100, 0, 0, 1, 0],
    );
    await h.run(
      `INSERT INTO packages (name, max_devices, max_users, sms_enabled, sms_monthly_limit, reports_enabled, price)
       VALUES (?,?,?,?,?,?,?)`,
      ["Standard", 3, 500, 1, 2000, 1, 1500],
    );
    await h.run(
      `INSERT INTO packages (name, max_devices, max_users, sms_enabled, sms_monthly_limit, reports_enabled, price)
       VALUES (?,?,?,?,?,?,?)`,
      ["Premium", 10, 5000, 1, 20000, 1, 5000],
    );
    console.log("🌱 seeded default packages: Basic / Standard / Premium");
  }

  // Super-admin account
  const superAdmin = await h.get(
    "SELECT id FROM accounts WHERE role = 'super_admin' LIMIT 1",
  );
  if (!superAdmin) {
    const username = process.env.SUPERADMIN_USER || "superadmin";
    const pass = process.env.SUPERADMIN_PASS || "admin123";
    const hash = await bcrypt.hash(pass, 10);
    await h.run(
      `INSERT INTO accounts (tenant_id, username, password_hash, role, name)
       VALUES (NULL, ?, ?, 'super_admin', 'Super Admin')`,
      [username, hash],
    );
    console.log(
      `🌱 seeded super-admin → user: ${username}  pass: ${pass}  (change ASAP!)`,
    );
  }

  // Default tenant so pre-existing devices keep a home, + its org-admin
  const tenantCount = await h.get("SELECT COUNT(*) AS n FROM tenants");
  if (tenantCount.n === 0) {
    const t = await h.run(
      `INSERT INTO tenants (name, slug, type, status) VALUES (?,?,?,?)`,
      ["Default Organization", "default", "company", "active"],
    );
    const tenantId = t.lastID;

    // give it a Premium subscription valid for 1 year
    const std = await h.get(
      "SELECT id FROM packages ORDER BY max_devices DESC LIMIT 1",
    );
    const start = new Date().toISOString().slice(0, 10);
    const expiry = new Date(Date.now() + 365 * 86400000)
      .toISOString()
      .slice(0, 10);
    await h.run(
      `INSERT INTO subscriptions (tenant_id, package_id, start_date, expiry_date, status)
       VALUES (?,?,?,?,'active')`,
      [tenantId, std.id, start, expiry],
    );

    // org-admin for the default tenant
    const hash = await bcrypt.hash("admin123", 10);
    await h.run(
      `INSERT INTO accounts (tenant_id, username, password_hash, role, name)
       VALUES (?, 'orgadmin', ?, 'org_admin', 'Org Admin')`,
      [tenantId, hash],
    );

    // adopt any pre-existing devices/logs that have no tenant yet
    await h.run("UPDATE devices SET tenant_id = ? WHERE tenant_id IS NULL", [
      tenantId,
    ]);
    await h.run(
      "UPDATE attendance_logs SET tenant_id = ? WHERE tenant_id IS NULL",
      [tenantId],
    );
    console.log(
      `🌱 seeded default tenant (id ${tenantId}) → org-admin user: orgadmin  pass: admin123`,
    );
  }
}

// SQLite date/time modifier for a tenant offset, e.g. 360 → "+360 minutes".
// Usage: datetime('now', ?) / date('now', ?) with this as the parameter.
function tzMod(offsetMinutes) {
  const m = Number.isFinite(offsetMinutes) ? offsetMinutes : 360;
  return `${m >= 0 ? "+" : ""}${m} minutes`;
}

// SQL fragment that resolves a tenant's offset inline (for queries that only
// have the tenant id): datetime('now', (<TZ_SUBSELECT>) ) with tenantId bound.
const TZ_SUBSELECT =
  "(SELECT COALESCE(tz_offset_minutes,360) FROM tenants WHERE id = ?) || ' minutes'";

module.exports = { initSaasSchema, makeHelpers, tzMod, TZ_SUBSELECT };
