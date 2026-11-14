/**
 * routes.js
 * ---------------------------------------------------------------------------
 * All SaaS management REST endpoints, registered onto the express app.
 *
 *   /api/auth/*   – login, me, change-password
 *   /api/admin/*  – super_admin: tenants, packages, subscriptions, accounts
 *   /api/org/*    – org_admin/operator: devices, members, sms, attendance
 *                   (tenant-scoped + gated on an active subscription)
 *
 * Wired from zkttcp.js via register(ctx) where ctx supplies db helpers,
 * auth/sms modules, and device runtime hooks.
 */

module.exports = function register(ctx) {
  const {
    app, h, auth, sms, webhook, email: emailer,
    deviceState, connectDevice, removeDevice, adms,
  } = ctx;
  const {
    requireAuth,
    requireRole,
    requireActiveSubscription,
    resolveTenantId,
    getActiveSubscription,
    checkLimit,
    hashPassword,
    login,
    loginRateLimiter,
    PASSWORD_MIN,
  } = auth;

  const wrap = (fn) => (req, res) =>
    Promise.resolve(fn(req, res)).catch((e) => {
      console.error("API error:", e.message);
      res.status(500).json({ error: e.message });
    });

  // ── AUTH ──────────────────────────────────────────────────────────────
  app.post(
    "/api/auth/login",
    loginRateLimiter,
    wrap(async (req, res) => {
      const { username, password } = req.body || {};
      if (!username || !password)
        return res.status(400).json({ error: "username and password required" });
      try {
        const result = await login(username, password);
        res.json(result);
      } catch (e) {
        res.status(401).json({ error: e.message });
      }
    }),
  );

  app.get(
    "/api/auth/me",
    requireAuth,
    wrap(async (req, res) => {
      const acc = await h.get(
        "SELECT id, username, role, tenant_id, name, email, language FROM accounts WHERE id = ?",
        [req.account.accountId],
      );
      let subscription = null;
      let tenant = null;
      if (acc && acc.tenant_id) {
        subscription = await getActiveSubscription(acc.tenant_id);
        tenant = await h.get("SELECT * FROM tenants WHERE id = ?", [
          acc.tenant_id,
        ]);
      }
      res.json({ account: acc, tenant, subscription });
    }),
  );

  // Self-service profile update (currently: UI language)
  app.patch(
    "/api/auth/me",
    requireAuth,
    wrap(async (req, res) => {
      const { language } = req.body || {};
      if (language && !["en", "bn"].includes(language))
        return res.status(400).json({ error: "unsupported language" });
      if (language)
        await h.run("UPDATE accounts SET language = ? WHERE id = ?", [
          language,
          req.account.accountId,
        ]);
      res.json({ ok: true });
    }),
  );

  app.post(
    "/api/auth/change-password",
    requireAuth,
    wrap(async (req, res) => {
      const { oldPassword, newPassword } = req.body || {};
      if (!newPassword || newPassword.length < 6)
        return res.status(400).json({ error: "newPassword too short" });
      const bcrypt = require("bcryptjs");
      const acc = await h.get("SELECT * FROM accounts WHERE id = ?", [
        req.account.accountId,
      ]);
      if (!(await bcrypt.compare(oldPassword || "", acc.password_hash)))
        return res.status(400).json({ error: "Old password incorrect" });
      await h.run("UPDATE accounts SET password_hash = ? WHERE id = ?", [
        await hashPassword(newPassword),
        acc.id,
      ]);
      res.json({ ok: true });
    }),
  );

  // ── SUPER-ADMIN: overview ─────────────────────────────────────────────
  app.get(
    "/api/admin/overview",
    requireAuth,
    requireRole("super_admin"),
    wrap(async (req, res) => {
      const tenants = await h.get("SELECT COUNT(*) AS n FROM tenants");
      const devices = await h.get("SELECT COUNT(*) AS n FROM devices");
      const members = await h.get("SELECT COUNT(*) AS n FROM members");
      const platformUsers = await h.get(
        "SELECT COUNT(*) AS n FROM accounts",
      );
      // A tenant's "current" subscription = its newest row (highest id).
      const active = await h.get(`
        SELECT COUNT(*) AS n FROM (
          SELECT s.* FROM subscriptions s
          WHERE s.id = (SELECT MAX(id) FROM subscriptions WHERE tenant_id = s.tenant_id)
        ) x WHERE x.expiry_date >= date('now','+6 hours')`);
      const expiring = await h.get(`
        SELECT COUNT(*) AS n FROM (
          SELECT s.* FROM subscriptions s
          WHERE s.id = (SELECT MAX(id) FROM subscriptions WHERE tenant_id = s.tenant_id)
        ) x WHERE x.expiry_date >= date('now','+6 hours') AND x.expiry_date <= date('now','+6 hours','+15 day')`);
      const expired = await h.get(`
        SELECT COUNT(*) AS n FROM tenants t
        WHERE NOT EXISTS (
          SELECT 1 FROM subscriptions s
          WHERE s.tenant_id = t.id AND s.expiry_date >= date('now','+6 hours')
        )`);
      res.json({
        tenants: tenants.n,
        devices: devices.n,
        members: members.n,
        platformUsers: platformUsers.n,
        activeSubscriptions: active.n,
        expiringSoon: expiring.n,
        expiredOrNone: expired.n,
      });
    }),
  );

  // ── SUPER-ADMIN: tenants ──────────────────────────────────────────────
  app.get(
    "/api/admin/tenants",
    requireAuth,
    requireRole("super_admin"),
    wrap(async (req, res) => {
      // Newest subscription per tenant (any status) so expired orgs show too.
      const rows = await h.all(`
        SELECT t.*,
          (SELECT p.name FROM subscriptions s JOIN packages p ON p.id = s.package_id
           WHERE s.id = (SELECT MAX(id) FROM subscriptions WHERE tenant_id = t.id)) AS package_name,
          (SELECT s.expiry_date FROM subscriptions s
           WHERE s.id = (SELECT MAX(id) FROM subscriptions WHERE tenant_id = t.id)) AS expiry_date,
          (SELECT CAST(julianday(s.expiry_date) - julianday(date('now','+6 hours')) AS INTEGER)
           FROM subscriptions s
           WHERE s.id = (SELECT MAX(id) FROM subscriptions WHERE tenant_id = t.id)) AS days_left,
          (SELECT COUNT(*) FROM devices d WHERE d.tenant_id = t.id) AS device_count,
          (SELECT COUNT(*) FROM members m WHERE m.tenant_id = t.id) AS member_count
        FROM tenants t ORDER BY t.id DESC`);
      res.json(rows);
    }),
  );

  app.post(
    "/api/admin/tenants",
    requireAuth,
    requireRole("super_admin"),
    wrap(async (req, res) => {
      const { name, slug, type, tz_offset_minutes } = req.body || {};
      if (!name) return res.status(400).json({ error: "name required" });
      const r = await h.run(
        "INSERT INTO tenants (name, slug, type, tz_offset_minutes) VALUES (?,?,?,?)",
        [name, slug || null, type || "school", tz_offset_minutes ?? 360],
      );
      res.status(201).json({ id: r.lastID });
    }),
  );

  app.patch(
    "/api/admin/tenants/:id",
    requireAuth,
    requireRole("super_admin"),
    wrap(async (req, res) => {
      const { name, status, type, tz_offset_minutes } = req.body || {};
      await h.run(
        `UPDATE tenants SET name = COALESCE(?,name), status = COALESCE(?,status),
           type = COALESCE(?,type), tz_offset_minutes = COALESCE(?,tz_offset_minutes)
         WHERE id = ?`,
        [name ?? null, status ?? null, type ?? null, tz_offset_minutes ?? null, req.params.id],
      );
      res.json({ ok: true });
    }),
  );

  // Delete an organization and everything under it (cascade).
  app.delete(
    "/api/admin/tenants/:id",
    requireAuth,
    requireRole("super_admin"),
    wrap(async (req, res) => {
      const id = req.params.id;
      // stop + forget the org's running devices first
      const devs = await h.all("SELECT id FROM devices WHERE tenant_id = ?", [id]);
      devs.forEach((d) => removeDevice(d.id));
      for (const t of [
        "devices",
        "members",
        "subscriptions",
        "accounts",
        "sms_settings",
        "sms_log",
        "webhook_settings",
        "webhook_log",
        "attendance_logs",
      ]) {
        await h.run(`DELETE FROM ${t} WHERE tenant_id = ?`, [id]);
      }
      await h.run("DELETE FROM tenants WHERE id = ?", [id]);
      res.json({ ok: true });
    }),
  );

  // Assign / renew subscription (expires any previous active one)
  app.post(
    "/api/admin/tenants/:id/subscription",
    requireAuth,
    requireRole("super_admin"),
    wrap(async (req, res) => {
      const { packageId, startDate, expiryDate } = req.body || {};
      if (!packageId || !expiryDate)
        return res
          .status(400)
          .json({ error: "packageId and expiryDate required" });
      await h.run(
        "UPDATE subscriptions SET status='expired' WHERE tenant_id = ? AND status='active'",
        [req.params.id],
      );
      const r = await h.run(
        `INSERT INTO subscriptions (tenant_id, package_id, start_date, expiry_date, status)
         VALUES (?,?,?,?,'active')`,
        [
          req.params.id,
          packageId,
          startDate || new Date().toISOString().slice(0, 10),
          expiryDate,
        ],
      );
      res.status(201).json({ id: r.lastID });
    }),
  );

  // ── SUPER-ADMIN: per-organization detail (info, devices, logs, SMS) ────
  const onlySuper = [requireAuth, requireRole("super_admin")];

  // Full picture of one organization.
  app.get(
    "/api/admin/tenants/:id/detail",
    ...onlySuper,
    wrap(async (req, res) => {
      const id = req.params.id;
      const tenant = await h.get("SELECT * FROM tenants WHERE id = ?", [id]);
      if (!tenant) return res.status(404).json({ error: "Not found" });
      const subscription = await getActiveSubscription(id); // active only, or null
      const latest = await h.get(
        `SELECT s.*, p.name AS package_name,
                CAST(julianday(s.expiry_date) - julianday(date('now','+6 hours')) AS INTEGER) AS days_left
         FROM subscriptions s JOIN packages p ON p.id = s.package_id
         WHERE s.tenant_id = ? ORDER BY s.id DESC LIMIT 1`,
        [id],
      );
      const dc = await h.get(
        "SELECT COUNT(*) AS n FROM devices WHERE tenant_id = ?",
        [id],
      );
      const mc = await h.get(
        "SELECT COUNT(*) AS n FROM members WHERE tenant_id = ?",
        [id],
      );
      const smsUsed = await sms.smsSentThisMonth(id);
      const accounts = await h.all(
        "SELECT id, username, role, name, status FROM accounts WHERE tenant_id = ? ORDER BY id",
        [id],
      );
      res.json({
        tenant,
        subscription,
        latest,
        usage: { devices: dc.n, members: mc.n, smsThisMonth: smsUsed },
        accounts,
      });
    }),
  );

  app.get(
    "/api/admin/tenants/:id/devices",
    ...onlySuper,
    wrap(async (req, res) => {
      const rows = await h.all("SELECT * FROM devices WHERE tenant_id = ?", [
        req.params.id,
      ]);
      res.json(
        rows.map((d) => ({ ...d, online: deviceState[d.id]?.online || false })),
      );
    }),
  );

  // Device/attendance logs for an organization.
  app.get(
    "/api/admin/tenants/:id/attendance",
    ...onlySuper,
    wrap(async (req, res) => {
      const { date, pin } = req.query;
      const clauses = ["tenant_id = ?"];
      const params = [req.params.id];
      if (date) {
        clauses.push("substr(time,1,10) = ?");
        params.push(date);
      }
      if (pin) {
        clauses.push("pin = ?");
        params.push(pin);
      }
      res.json(
        await h.all(
          `SELECT * FROM attendance_logs WHERE ${clauses.join(" AND ")}
           ORDER BY time DESC LIMIT 500`,
          params,
        ),
      );
    }),
  );

  // SMS gateway config for an organization (super-admin sets the API).
  app.get(
    "/api/admin/tenants/:id/sms-settings",
    ...onlySuper,
    wrap(async (req, res) => {
      const s =
        (await h.get("SELECT * FROM sms_settings WHERE tenant_id = ?", [
          req.params.id,
        ])) || { tenant_id: Number(req.params.id), send_to: "guardian" };
      if (s.api_token) s.api_token = "••••••••";
      res.json({ settings: s });
    }),
  );

  app.put(
    "/api/admin/tenants/:id/sms-settings",
    ...onlySuper,
    wrap(async (req, res) => {
      const id = req.params.id;
      const b = req.body || {};
      let token = b.api_token;
      if (token === "••••••••") token = undefined; // keep existing
      const exists = await h.get(
        "SELECT tenant_id FROM sms_settings WHERE tenant_id = ?",
        [id],
      );
      if (exists) {
        await h.run(
          `UPDATE sms_settings SET
             provider = COALESCE(?,provider), api_url = COALESCE(?,api_url),
             api_token = COALESCE(?,api_token), sid = COALESCE(?,sid),
             template = COALESCE(?,template), send_to = COALESCE(?,send_to)
           WHERE tenant_id = ?`,
          [
            b.provider ?? null,
            b.api_url ?? null,
            token ?? null,
            b.sid ?? null,
            b.template ?? null,
            b.send_to ?? null,
            id,
          ],
        );
      } else {
        await h.run(
          `INSERT INTO sms_settings (tenant_id, provider, api_url, api_token, sid, template, send_to)
           VALUES (?,?,?,?,?,?,?)`,
          [
            id,
            b.provider || "sslwireless",
            b.api_url || null,
            token || null,
            b.sid || null,
            b.template || null,
            b.send_to || "guardian",
          ],
        );
      }
      res.json({ ok: true });
    }),
  );

  app.get(
    "/api/admin/tenants/:id/sms-log",
    ...onlySuper,
    wrap(async (req, res) => {
      res.json(
        await h.all(
          "SELECT * FROM sms_log WHERE tenant_id = ? ORDER BY id DESC LIMIT 100",
          [req.params.id],
        ),
      );
    }),
  );

  app.post(
    "/api/admin/tenants/:id/sms-test",
    ...onlySuper,
    wrap(async (req, res) => {
      const { phone, message } = req.body || {};
      if (!phone) return res.status(400).json({ error: "phone required" });
      const result = await sms.sendSms(
        req.params.id,
        phone,
        message || "ZKT SaaS test SMS ✅",
        null,
      );
      res.json(result);
    }),
  );

  // ── SUPER-ADMIN: packages ─────────────────────────────────────────────
  app.get(
    "/api/admin/packages",
    requireAuth,
    requireRole("super_admin"),
    wrap(async (req, res) => {
      res.json(await h.all("SELECT * FROM packages ORDER BY price ASC"));
    }),
  );

  app.post(
    "/api/admin/packages",
    requireAuth,
    requireRole("super_admin"),
    wrap(async (req, res) => {
      const b = req.body || {};
      if (!b.name) return res.status(400).json({ error: "name required" });
      const r = await h.run(
        `INSERT INTO packages (name, max_devices, max_users, sms_enabled, sms_monthly_limit, reports_enabled, price)
         VALUES (?,?,?,?,?,?,?)`,
        [
          b.name,
          b.max_devices ?? 1,
          b.max_users ?? 100,
          b.sms_enabled ? 1 : 0,
          b.sms_monthly_limit ?? 0,
          b.reports_enabled ? 1 : 0,
          b.price ?? 0,
        ],
      );
      res.status(201).json({ id: r.lastID });
    }),
  );

  app.patch(
    "/api/admin/packages/:id",
    requireAuth,
    requireRole("super_admin"),
    wrap(async (req, res) => {
      const b = req.body || {};
      await h.run(
        `UPDATE packages SET
           name = COALESCE(?,name),
           max_devices = COALESCE(?,max_devices),
           max_users = COALESCE(?,max_users),
           sms_enabled = COALESCE(?,sms_enabled),
           sms_monthly_limit = COALESCE(?,sms_monthly_limit),
           reports_enabled = COALESCE(?,reports_enabled),
           price = COALESCE(?,price)
         WHERE id = ?`,
        [
          b.name ?? null,
          b.max_devices ?? null,
          b.max_users ?? null,
          b.sms_enabled === undefined ? null : b.sms_enabled ? 1 : 0,
          b.sms_monthly_limit ?? null,
          b.reports_enabled === undefined ? null : b.reports_enabled ? 1 : 0,
          b.price ?? null,
          req.params.id,
        ],
      );
      res.json({ ok: true });
    }),
  );

  app.delete(
    "/api/admin/packages/:id",
    requireAuth,
    requireRole("super_admin"),
    wrap(async (req, res) => {
      await h.run("DELETE FROM packages WHERE id = ?", [req.params.id]);
      res.json({ ok: true });
    }),
  );

  // ── SUPER-ADMIN: accounts (create org admins/operators) ───────────────
  app.get(
    "/api/admin/accounts",
    requireAuth,
    requireRole("super_admin"),
    wrap(async (req, res) => {
      const { tenantId } = req.query;
      const rows = tenantId
        ? await h.all(
            "SELECT id, tenant_id, username, role, name, email, status FROM accounts WHERE tenant_id = ? ORDER BY id",
            [tenantId],
          )
        : await h.all(
            "SELECT id, tenant_id, username, role, name, email, status FROM accounts ORDER BY id",
          );
      res.json(rows);
    }),
  );

  app.post(
    "/api/admin/accounts",
    requireAuth,
    requireRole("super_admin"),
    wrap(async (req, res) => {
      const { tenantId, username, password, role, name, email } = req.body || {};
      if (!username || !password || !role)
        return res
          .status(400)
          .json({ error: "username, password, role required" });
      if (password.length < PASSWORD_MIN)
        return res
          .status(400)
          .json({ error: `password must be at least ${PASSWORD_MIN} characters` });
      if (!["org_admin", "operator"].includes(role))
        return res.status(400).json({ error: "role must be org_admin/operator" });
      try {
        const r = await h.run(
          `INSERT INTO accounts (tenant_id, username, password_hash, role, name, email)
           VALUES (?,?,?,?,?,?)`,
          [
            tenantId || null,
            username,
            await hashPassword(password),
            role,
            name || null,
            email || null,
          ],
        );
        // welcome email (fire-and-forget; mock-logged without SMTP creds)
        emailer
          .sendWelcome(tenantId || null, email, username)
          .catch(() => {});
        res.status(201).json({ id: r.lastID });
      } catch (e) {
        if (String(e.message).includes("UNIQUE"))
          return res.status(400).json({ error: "username already exists" });
        throw e;
      }
    }),
  );

  app.patch(
    "/api/admin/accounts/:id",
    requireAuth,
    requireRole("super_admin"),
    wrap(async (req, res) => {
      const b = req.body || {};
      if (b.role && !["org_admin", "operator"].includes(b.role))
        return res.status(400).json({ error: "role must be org_admin/operator" });
      // never let this endpoint touch a super_admin account
      const target = await h.get("SELECT role FROM accounts WHERE id = ?", [
        req.params.id,
      ]);
      if (!target) return res.status(404).json({ error: "Account not found" });
      if (target.role === "super_admin")
        return res.status(403).json({ error: "Cannot edit super_admin here" });
      await h.run(
        `UPDATE accounts SET
           name = COALESCE(?,name), role = COALESCE(?,role),
           status = COALESCE(?,status), tenant_id = COALESCE(?,tenant_id)
         WHERE id = ?`,
        [
          b.name ?? null,
          b.role ?? null,
          b.status ?? null,
          b.tenantId ?? null,
          req.params.id,
        ],
      );
      if (b.password) {
        if (b.password.length < PASSWORD_MIN)
          return res
            .status(400)
            .json({ error: `password must be at least ${PASSWORD_MIN} characters` });
        await h.run("UPDATE accounts SET password_hash = ? WHERE id = ?", [
          await hashPassword(b.password),
          req.params.id,
        ]);
      }
      res.json({ ok: true });
    }),
  );

  app.delete(
    "/api/admin/accounts/:id",
    requireAuth,
    requireRole("super_admin"),
    wrap(async (req, res) => {
      await h.run("DELETE FROM accounts WHERE id = ? AND role != 'super_admin'", [
        req.params.id,
      ]);
      res.json({ ok: true });
    }),
  );

  // ── ORG: subscription + usage ─────────────────────────────────────────
  app.get(
    "/api/org/subscription",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) => {
      const dc = await h.get(
        "SELECT COUNT(*) AS n FROM devices WHERE tenant_id = ?",
        [req.tenantId],
      );
      const mc = await h.get(
        "SELECT COUNT(*) AS n FROM members WHERE tenant_id = ?",
        [req.tenantId],
      );
      const smsUsed = await sms.smsSentThisMonth(req.tenantId);
      res.json({
        subscription: req.sub,
        usage: {
          devices: dc.n,
          members: mc.n,
          smsThisMonth: smsUsed,
        },
      });
    }),
  );

  // ── ORG: devices ──────────────────────────────────────────────────────
  app.get(
    "/api/org/devices",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) => {
      const rows = await h.all("SELECT * FROM devices WHERE tenant_id = ?", [
        req.tenantId,
      ]);
      res.json(
        rows.map((d) => ({
          ...d,
          online: deviceState[d.id]?.online || false,
        })),
      );
    }),
  );

  app.post(
    "/api/org/devices",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) => {
      const { id, name, type, ip, port, inport, serial, terminal_ip } =
        req.body || {};
      if (!id || !name || !type)
        return res.status(400).json({ error: "id, name, type required" });
      // ADMS devices are matched by serial (they push to us); others need an IP
      if (type === "adms" && !serial)
        return res.status(400).json({ error: "serial required for ADMS devices" });
      if (type !== "adms" && !ip)
        return res.status(400).json({ error: "ip required" });
      const gate = await checkLimit(req.tenantId, "max_devices", "devices");
      if (!gate.allowed) return res.status(403).json({ error: gate.reason });
      try {
        await h.run(
          "INSERT INTO devices (id, name, type, ip, port, inport, serial, terminal_ip, tenant_id) VALUES (?,?,?,?,?,?,?,?,?)",
          [id, name, type, ip || null, port || null, inport || null, serial || null, terminal_ip || null, req.tenantId],
        );
      } catch (e) {
        if (String(e.message).includes("UNIQUE"))
          return res.status(400).json({ error: "Device ID already exists" });
        throw e;
      }
      if (adms) adms.invalidateSerialCache();
      connectDevice({
        id,
        name,
        type,
        ip,
        port,
        inport,
        serial,
        tenant_id: req.tenantId,
      });
      res.status(201).json({ ok: true });
    }),
  );

  app.patch(
    "/api/org/devices/:id",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) => {
      const dev = await h.get(
        "SELECT * FROM devices WHERE id = ? AND tenant_id = ?",
        [req.params.id, req.tenantId],
      );
      if (!dev) return res.status(404).json({ error: "Device not found" });
      const b = req.body || {};
      await h.run(
        `UPDATE devices SET
           name = COALESCE(?,name), type = COALESCE(?,type), ip = COALESCE(?,ip),
           port = COALESCE(?,port), inport = COALESCE(?,inport),
           serial = COALESCE(?,serial), terminal_ip = COALESCE(?,terminal_ip)
         WHERE id = ?`,
        [
          b.name ?? null,
          b.type ?? null,
          b.ip ?? null,
          b.port ?? null,
          b.inport ?? null,
          b.serial ?? null,
          b.terminal_ip ?? null,
          req.params.id,
        ],
      );
      if (adms) adms.invalidateSerialCache();
      // reconnect with the fresh settings
      const updated = await h.get("SELECT * FROM devices WHERE id = ?", [
        req.params.id,
      ]);
      removeDevice(req.params.id);
      connectDevice(updated);
      res.json({ ok: true });
    }),
  );

  app.delete(
    "/api/org/devices/:id",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) => {
      const dev = await h.get(
        "SELECT * FROM devices WHERE id = ? AND tenant_id = ?",
        [req.params.id, req.tenantId],
      );
      if (!dev) return res.status(404).json({ error: "Device not found" });
      removeDevice(req.params.id);
      await h.run("DELETE FROM devices WHERE id = ?", [req.params.id]);
      res.json({ ok: true });
    }),
  );

  // ── ORG: members (students/employees) ─────────────────────────────────
  app.get(
    "/api/org/members",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) => {
      res.json(
        await h.all(
          "SELECT * FROM members WHERE tenant_id = ? ORDER BY name",
          [req.tenantId],
        ),
      );
    }),
  );

  app.post(
    "/api/org/members",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) => {
      const b = req.body || {};
      if (!b.pin) return res.status(400).json({ error: "pin required" });
      const gate = await checkLimit(req.tenantId, "max_users", "members");
      if (!gate.allowed) return res.status(403).json({ error: gate.reason });
      try {
        const r = await h.run(
          `INSERT INTO members (tenant_id, pin, name, phone, guardian_phone, class_name, section)
           VALUES (?,?,?,?,?,?,?)`,
          [
            req.tenantId,
            String(b.pin),
            b.name || null,
            b.phone || null,
            b.guardian_phone || null,
            b.class_name || null,
            b.section || null,
          ],
        );
        res.status(201).json({ id: r.lastID });
      } catch (e) {
        if (String(e.message).includes("UNIQUE"))
          return res
            .status(400)
            .json({ error: "A member with this PIN already exists" });
        throw e;
      }
    }),
  );

  app.patch(
    "/api/org/members/:id",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) => {
      const b = req.body || {};
      await h.run(
        `UPDATE members SET
           name = COALESCE(?,name), phone = COALESCE(?,phone),
           guardian_phone = COALESCE(?,guardian_phone),
           class_name = COALESCE(?,class_name), section = COALESCE(?,section),
           status = COALESCE(?,status)
         WHERE id = ? AND tenant_id = ?`,
        [
          b.name ?? null,
          b.phone ?? null,
          b.guardian_phone ?? null,
          b.class_name ?? null,
          b.section ?? null,
          b.status ?? null,
          req.params.id,
          req.tenantId,
        ],
      );
      res.json({ ok: true });
    }),
  );

  app.delete(
    "/api/org/members/:id",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) => {
      await h.run("DELETE FROM members WHERE id = ? AND tenant_id = ?", [
        req.params.id,
        req.tenantId,
      ]);
      res.json({ ok: true });
    }),
  );

  // ── ORG: SMS settings + log + test ────────────────────────────────────
  app.get(
    "/api/org/sms-settings",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) => {
      const s =
        (await h.get("SELECT * FROM sms_settings WHERE tenant_id = ?", [
          req.tenantId,
        ])) || { tenant_id: req.tenantId, send_to: "guardian" };
      // never leak the raw token to the browser
      if (s.api_token) s.api_token = "••••••••";
      res.json({ settings: s, sms_enabled: !!req.sub.sms_enabled });
    }),
  );

  app.put(
    "/api/org/sms-settings",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) => {
      const b = req.body || {};
      const exists = await h.get(
        "SELECT tenant_id FROM sms_settings WHERE tenant_id = ?",
        [req.tenantId],
      );
      // keep existing token if the masked placeholder comes back unchanged
      let token = b.api_token;
      if (token === "••••••••") token = undefined;
      if (exists) {
        await h.run(
          `UPDATE sms_settings SET
             provider = COALESCE(?,provider), api_url = COALESCE(?,api_url),
             api_token = COALESCE(?,api_token), sid = COALESCE(?,sid),
             template = COALESCE(?,template), send_to = COALESCE(?,send_to)
           WHERE tenant_id = ?`,
          [
            b.provider ?? null,
            b.api_url ?? null,
            token ?? null,
            b.sid ?? null,
            b.template ?? null,
            b.send_to ?? null,
            req.tenantId,
          ],
        );
      } else {
        await h.run(
          `INSERT INTO sms_settings (tenant_id, provider, api_url, api_token, sid, template, send_to)
           VALUES (?,?,?,?,?,?,?)`,
          [
            req.tenantId,
            b.provider || "sslwireless",
            b.api_url || null,
            token || null,
            b.sid || null,
            b.template || null,
            b.send_to || "guardian",
          ],
        );
      }
      res.json({ ok: true });
    }),
  );

  app.get(
    "/api/org/sms-log",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) => {
      res.json(
        await h.all(
          "SELECT * FROM sms_log WHERE tenant_id = ? ORDER BY id DESC LIMIT 100",
          [req.tenantId],
        ),
      );
    }),
  );

  app.post(
    "/api/org/sms-test",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) => {
      if (!req.sub.sms_enabled)
        return res
          .status(403)
          .json({ error: "SMS not enabled in your package" });
      const { phone, message } = req.body || {};
      if (!phone) return res.status(400).json({ error: "phone required" });
      const result = await sms.sendSms(
        req.tenantId,
        phone,
        message || "ZKT SaaS test SMS ✅",
        null,
      );
      res.json(result);
    }),
  );

  // ── ORG: attendance (scoped) ──────────────────────────────────────────
  app.get(
    "/api/org/attendance",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) => {
      const { date, pin } = req.query;
      const clauses = ["tenant_id = ?"];
      const params = [req.tenantId];
      if (date) {
        clauses.push("substr(time,1,10) = ?");
        params.push(date);
      }
      if (pin) {
        clauses.push("pin = ?");
        params.push(pin);
      }
      const rows = await h.all(
        `SELECT * FROM attendance_logs WHERE ${clauses.join(" AND ")}
         ORDER BY time DESC LIMIT 500`,
        params,
      );
      res.json(rows);
    }),
  );

  // ── WEBHOOK settings (shared by org + super-admin) ────────────────────
  // Returns the LIST of a tenant's webhooks (secrets masked).
  const getWebhooks = async (tenantId) => {
    const rows = await h.all(
      "SELECT * FROM webhook_settings WHERE tenant_id = ? ORDER BY id",
      [tenantId],
    );
    return rows.map((s) => ({
      ...s,
      secret: s.secret ? "••••••••" : "", // never leak the raw secret
    }));
  };
  // Create ONE webhook for a tenant → returns its new id.
  const createWebhook = async (tenantId, w) => {
    const r = await h.run(
      `INSERT INTO webhook_settings (tenant_id, label, url, secret, enabled, events)
       VALUES (?,?,?,?,?,?)`,
      [tenantId, w.label || null, w.url || null, w.secret || null,
       w.enabled ? 1 : 0, w.events || "attendance"],
    );
    return r.lastID;
  };
  // Update ONE webhook (only if it belongs to this tenant). Masked secret kept.
  const updateWebhook = async (tenantId, wid, w) => {
    let secret = w.secret;
    if (secret === "••••••••") secret = undefined; // keep existing on update
    const r = await h.run(
      `UPDATE webhook_settings SET label = ?, url = ?, secret = COALESCE(?,secret),
         enabled = ?, events = ? WHERE id = ? AND tenant_id = ?`,
      [w.label || null, w.url || null, secret ?? null, w.enabled ? 1 : 0,
       w.events || "attendance", wid, tenantId],
    );
    return r.changes > 0;
  };
  // Delete ONE webhook (only if it belongs to this tenant).
  const deleteWebhook = async (tenantId, wid) => {
    const r = await h.run(
      "DELETE FROM webhook_settings WHERE id = ? AND tenant_id = ?",
      [wid, tenantId],
    );
    return r.changes > 0;
  };
  // "now" in a tenant's local time, formatted like device punch times.
  const tenantNow = (offsetMinutes) =>
    new Date(Date.now() + (offsetMinutes ?? 360) * 60000)
      .toISOString()
      .slice(0, 19)
      .replace("T", " ");

  const samplePunch = (offsetMinutes) => ({
    deviceId: "DEV-TEST",
    deviceName: "Test Device",
    deviceIp: "0.0.0.0",
    pin: "1001",
    time: tenantNow(offsetMinutes),
    status: "0",
    source: "test",
  });

  // Org-scoped
  app.get(
    "/api/org/webhook",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) => res.json({ webhooks: await getWebhooks(req.tenantId) })),
  );
  app.post(
    "/api/org/webhook",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) => {
      const id = await createWebhook(req.tenantId, req.body || {});
      res.json({ ok: true, id });
    }),
  );
  app.put(
    "/api/org/webhook/:wid",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) => {
      const ok = await updateWebhook(req.tenantId, req.params.wid, req.body || {});
      if (!ok) return res.status(404).json({ error: "Webhook not found" });
      res.json({ ok: true });
    }),
  );
  app.delete(
    "/api/org/webhook/:wid",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) => {
      const ok = await deleteWebhook(req.tenantId, req.params.wid);
      if (!ok) return res.status(404).json({ error: "Webhook not found" });
      res.json({ ok: true });
    }),
  );
  app.post(
    "/api/org/webhook-test",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) =>
      res.json(
        await webhook.deliver(
          req.tenantId,
          "attendance.punch",
          samplePunch(req.sub.tz_offset_minutes),
        ),
      ),
    ),
  );
  app.get(
    "/api/org/webhook-log",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) =>
      res.json(
        await h.all(
          "SELECT * FROM webhook_log WHERE tenant_id = ? ORDER BY id DESC LIMIT 100",
          [req.tenantId],
        ),
      ),
    ),
  );

  // ── Dead letter: দেখা ও replay ───────────────────────────────────────────
  // যেসব punch receiver এ পৌঁছায়নি (যেমন secret mismatch এ 401), সেগুলো
  // webhook_dead_letter এ জমা থাকে। Endpoint/secret ঠিক করার পর এখান থেকেই
  // আবার পাঠানো যায় — device এ ফিরে যাওয়ার দরকার হয় না।
  app.get(
    "/api/org/webhook-dead-letter",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) =>
      res.json(
        await h.all(
          `SELECT id, webhook_id, url, event, status_code, error, attempts, replayed_at, created_at,
                  length(payload) AS payload_bytes
           FROM webhook_dead_letter
           WHERE tenant_id = ? AND (? = '1' OR replayed_at IS NULL)
           ORDER BY id DESC LIMIT 500`,
          [req.tenantId, req.query.all === "1" ? "1" : "0"],
        ),
      ),
    ),
  );

  app.post(
    "/api/org/webhook/replay",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) => {
      const limit = Math.min(Math.max(Number(req.body?.limit) || 500, 1), 5000);
      const rows = await h.all(
        `SELECT id, event, payload FROM webhook_dead_letter
         WHERE tenant_id = ? AND replayed_at IS NULL
         ORDER BY id ASC LIMIT ?`,
        [req.tenantId, limit],
      );

      let sent = 0;
      const failed = [];
      // Sequential — receiver এর in/out summary read-modify-write করে, তাই
      // একসাথে পাঠালে একই employee+date এ race হবে।
      for (const row of rows) {
        let payload;
        try {
          payload = JSON.parse(row.payload);
        } catch {
          failed.push({ id: row.id, error: "unparsable payload" });
          continue;
        }
        // event/tenantId deliver() নিজেই বসায়, তাই বাদ দিয়ে দিই
        const { event, tenantId, ...rest } = payload;
        const out = await webhook.deliver(req.tenantId, row.event, rest);
        if (out.ok) {
          await h.run(
            "UPDATE webhook_dead_letter SET replayed_at = datetime('now','+6 hours') WHERE id = ?",
            [row.id],
          );
          sent++;
        } else {
          failed.push({ id: row.id, error: out.error || "delivery failed" });
        }
      }

      res.json({ pending: rows.length, replayed: sent, failed: failed.length, failures: failed.slice(0, 20) });
    }),
  );

  // Super-admin-scoped (per tenant id)
  const superOnly = [requireAuth, requireRole("super_admin")];
  app.get(
    "/api/admin/tenants/:id/webhook",
    ...superOnly,
    wrap(async (req, res) => res.json({ webhooks: await getWebhooks(req.params.id) })),
  );
  app.post(
    "/api/admin/tenants/:id/webhook",
    ...superOnly,
    wrap(async (req, res) => {
      const id = await createWebhook(req.params.id, req.body || {});
      res.json({ ok: true, id });
    }),
  );
  app.put(
    "/api/admin/tenants/:id/webhook/:wid",
    ...superOnly,
    wrap(async (req, res) => {
      const ok = await updateWebhook(req.params.id, req.params.wid, req.body || {});
      if (!ok) return res.status(404).json({ error: "Webhook not found" });
      res.json({ ok: true });
    }),
  );
  app.delete(
    "/api/admin/tenants/:id/webhook/:wid",
    ...superOnly,
    wrap(async (req, res) => {
      const ok = await deleteWebhook(req.params.id, req.params.wid);
      if (!ok) return res.status(404).json({ error: "Webhook not found" });
      res.json({ ok: true });
    }),
  );
  app.post(
    "/api/admin/tenants/:id/webhook-test",
    ...superOnly,
    wrap(async (req, res) => {
      const t = await h.get(
        "SELECT tz_offset_minutes FROM tenants WHERE id = ?",
        [req.params.id],
      );
      res.json(
        await webhook.deliver(
          req.params.id,
          "attendance.punch",
          samplePunch(t && t.tz_offset_minutes),
        ),
      );
    }),
  );
  app.get(
    "/api/admin/tenants/:id/webhook-log",
    ...superOnly,
    wrap(async (req, res) =>
      res.json(
        await h.all(
          "SELECT * FROM webhook_log WHERE tenant_id = ? ORDER BY id DESC LIMIT 100",
          [req.params.id],
        ),
      ),
    ),
  );

  // ── AGENT KEYS: LAN agents authenticate with these ─────────────────────
  app.get(
    "/api/org/agent-keys",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) =>
      res.json(
        await h.all(
          "SELECT id, name, key, last_seen, created_at FROM agent_keys WHERE tenant_id = ? ORDER BY id DESC",
          [req.tenantId],
        ),
      ),
    ),
  );

  app.post(
    "/api/org/agent-keys",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) => {
      const { name } = req.body || {};
      const key = require("crypto").randomBytes(24).toString("hex");
      const r = await h.run(
        "INSERT INTO agent_keys (tenant_id, key, name) VALUES (?,?,?)",
        [req.tenantId, key, name || "LAN Agent"],
      );
      res.status(201).json({ id: r.lastID, key });
    }),
  );

  app.delete(
    "/api/org/agent-keys/:id",
    requireAuth,
    requireActiveSubscription,
    wrap(async (req, res) => {
      await h.run("DELETE FROM agent_keys WHERE id = ? AND tenant_id = ?", [
        req.params.id,
        req.tenantId,
      ]);
      res.json({ ok: true });
    }),
  );

  // ── REPORTS: platform owner ───────────────────────────────────────────
  const clampDays = (q, def, max) =>
    Math.min(Math.max(parseInt(q, 10) || def, 1), max);

  // Punches per day (all orgs) + totals per org, over the last N days.
  app.get(
    "/api/admin/reports/attendance",
    ...superOnly,
    wrap(async (req, res) => {
      const days = clampDays(req.query.days, 14, 90);
      const since = `-${days - 1} day`;
      const perDay = await h.all(
        `SELECT substr(time,1,10) AS date, COUNT(*) AS count
         FROM attendance_logs
         WHERE substr(time,1,10) >= date('now','+6 hours',?)
         GROUP BY substr(time,1,10) ORDER BY date`,
        [since],
      );
      const perOrg = await h.all(
        `SELECT t.id AS tenant_id, t.name, COUNT(a.id) AS count
         FROM tenants t
         LEFT JOIN attendance_logs a
           ON a.tenant_id = t.id AND substr(a.time,1,10) >= date('now','+6 hours',?)
         GROUP BY t.id ORDER BY count DESC`,
        [since],
      );
      res.json({ days, perDay, perOrg });
    }),
  );

  // SMS sent/failed per org over the last N days.
  app.get(
    "/api/admin/reports/sms",
    ...superOnly,
    wrap(async (req, res) => {
      const days = clampDays(req.query.days, 30, 90);
      const since = `-${days - 1} day`;
      const perOrg = await h.all(
        `SELECT t.id AS tenant_id, t.name,
           SUM(CASE WHEN s.status='sent' THEN 1 ELSE 0 END) AS sent,
           SUM(CASE WHEN s.status='failed' THEN 1 ELSE 0 END) AS failed
         FROM tenants t
         LEFT JOIN sms_log s
           ON s.tenant_id = t.id AND date(s.created_at) >= date('now','+6 hours',?)
         GROUP BY t.id ORDER BY sent DESC`,
        [since],
      );
      res.json({ days, perOrg });
    }),
  );

  // Webhook delivery health per org over the last N days.
  app.get(
    "/api/admin/reports/webhooks",
    ...superOnly,
    wrap(async (req, res) => {
      const days = clampDays(req.query.days, 30, 90);
      const since = `-${days - 1} day`;
      const perOrg = await h.all(
        `SELECT t.id AS tenant_id, t.name,
           SUM(CASE WHEN w.ok=1 THEN 1 ELSE 0 END) AS ok,
           SUM(CASE WHEN w.ok=0 THEN 1 ELSE 0 END) AS failed
         FROM tenants t
         LEFT JOIN webhook_log w
           ON w.tenant_id = t.id AND date(w.created_at) >= date('now','+6 hours',?)
         GROUP BY t.id ORDER BY ok DESC`,
        [since],
      );
      res.json({ days, perOrg });
    }),
  );

  // Subscription / revenue snapshot: current package per org + totals.
  app.get(
    "/api/admin/reports/subscriptions",
    ...superOnly,
    wrap(async (req, res) => {
      const rows = await h.all(
        `SELECT t.id AS tenant_id, t.name AS tenant, p.name AS package, p.price,
                s.start_date, s.expiry_date,
                CAST(julianday(s.expiry_date) - julianday(date('now','+6 hours')) AS INTEGER) AS days_left
         FROM tenants t
         LEFT JOIN subscriptions s
           ON s.id = (SELECT MAX(id) FROM subscriptions WHERE tenant_id = t.id)
         LEFT JOIN packages p ON p.id = s.package_id
         ORDER BY days_left ASC`,
      );
      const byPackage = await h.all(
        `SELECT p.name, COUNT(*) AS orgs, SUM(p.price) AS revenue
         FROM subscriptions s
         JOIN packages p ON p.id = s.package_id
         WHERE s.id IN (SELECT MAX(id) FROM subscriptions GROUP BY tenant_id)
           AND s.expiry_date >= date('now','+6 hours')
         GROUP BY p.id ORDER BY revenue DESC`,
      );
      const activeRevenue = byPackage.reduce((a, r) => a + (r.revenue || 0), 0);
      res.json({ rows, byPackage, activeRevenue });
    }),
  );

  // ── REPORTS: organization (gated by package reports_enabled) ──────────
  const requireReports = (req, res, next) => {
    if (!req.sub.reports_enabled)
      return res.status(403).json({ error: "Reports not enabled in your package" });
    next();
  };

  // Daily report: per member first-in / last-out / punch count for a date.
  app.get(
    "/api/org/reports/daily",
    requireAuth,
    requireActiveSubscription,
    requireReports,
    wrap(async (req, res) => {
      const date =
        req.query.date || tenantNow(req.sub.tz_offset_minutes).slice(0, 10);
      const rows = await h.all(
        `SELECT a.pin, m.name, m.class_name, m.section,
                MIN(substr(a.time,12,8)) AS first_in,
                MAX(substr(a.time,12,8)) AS last_out,
                COUNT(*) AS punches
         FROM attendance_logs a
         LEFT JOIN members m ON m.tenant_id = a.tenant_id AND m.pin = a.pin
         WHERE a.tenant_id = ? AND substr(a.time,1,10) = ?
         GROUP BY a.pin ORDER BY first_in`,
        [req.tenantId, date],
      );
      const totalMembers = await h.get(
        "SELECT COUNT(*) AS n FROM members WHERE tenant_id = ? AND status='active'",
        [req.tenantId],
      );
      res.json({ date, present: rows.length, totalMembers: totalMembers.n, rows });
    }),
  );

  // Monthly report: punches per day for a YYYY-MM month.
  app.get(
    "/api/org/reports/monthly",
    requireAuth,
    requireActiveSubscription,
    requireReports,
    wrap(async (req, res) => {
      const month =
        req.query.month || tenantNow(req.sub.tz_offset_minutes).slice(0, 7);
      const perDay = await h.all(
        `SELECT substr(time,1,10) AS date, COUNT(*) AS count,
                COUNT(DISTINCT pin) AS unique_members
         FROM attendance_logs
         WHERE tenant_id = ? AND substr(time,1,7) = ?
         GROUP BY substr(time,1,10) ORDER BY date`,
        [req.tenantId, month],
      );
      res.json({ month, perDay });
    }),
  );
};
