/**
 * ZKT Multi-Device TCP Server
 * - Direct TCP : GEP Office
 * - BioTime API: HQ Room
 *
 * Install: npm install node-zklib ws express sqlite3
 * Run:     node zkt-tcp-server.js
 */

require("dotenv").config();
const ZKLib = require("node-zklib");
const WebSocket = require("ws");
const express = require("express");
const { initSaasSchema } = require("./saas-db");
const auth = require("./auth");
const sms = require("./sms");
const webhook = require("./webhook");
const email = require("./email");
const registerRoutes = require("./routes");
const registerAdms = require("./adms-push");
const http = require("http");
const https = require("https");
const urlLib = require("url");
const sqlite3 = require("sqlite3").verbose();
const path = require("path");

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const PORT = Number(process.env.PORT) || 8080;

// Resilience: a flaky device (e.g. node-zklib socket error) must never crash
// the whole SaaS server. Log and keep serving all other tenants.
process.on("unhandledRejection", (reason) => {
  const msg = reason && reason.message ? reason.message : String(reason);
  console.error("⚠️  Unhandled rejection (kept alive):", msg);
});
process.on("uncaughtException", (err) => {
  console.error("⚠️  Uncaught exception (kept alive):", err && err.message);
});

app.use(express.json()); // Add JSON middleware for POST requests

// Basic security headers (API-only server; no inline HTML to protect).
app.use((req, res, next) => {
  res.header("X-Content-Type-Options", "nosniff");
  res.header("X-Frame-Options", "DENY");
  res.header("Referrer-Policy", "no-referrer");
  next();
});
app.disable("x-powered-by");

// CORS: the React dashboard runs on a different origin (e.g. Vite :5173) and
// calls this API. Auth is Bearer-token (no cookies), so "*" is safe here.
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", req.headers.origin || "*");
  res.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.header(
    "Access-Control-Allow-Methods",
    "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  );
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// This process is the API/WS backend. The management UI is the separate
// React app in ZKT-front. Root just reports health.
app.get("/", (req, res) => res.json({ service: "ZKT SaaS API", status: "ok" }));

// ─────────────────────────────────────────────────────────────────────────────
//  DATABASE INIT
// ─────────────────────────────────────────────────────────────────────────────
const dbPath = process.env.ZKT_DB || path.join(__dirname, "zkt.db");
const db = new sqlite3.Database(dbPath, (err) => {
  if (err) console.error("❌ Database connection error:", err.message);
  else console.log("✅ Connected to SQLite database.");
});
// WAL lets API reads proceed while punch INSERTs are writing (rollback-journal
// mode blocks every read during a write, which stalled the org/device pages).
db.serialize(() => {
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA busy_timeout = 5000");
});

function initDB() {
  return new Promise((resolve, reject) => {
    db.serialize(() => {
      db.run(
        `CREATE TABLE IF NOT EXISTS devices (
          id TEXT PRIMARY KEY,
          name TEXT,
          type TEXT,
          ip TEXT,
          port INTEGER,
          inport INTEGER
        )`
      );
      
      db.run(
        `CREATE TABLE IF NOT EXISTS attendance_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          deviceId TEXT,
          pin TEXT,
          time TEXT,
          status TEXT,
          UNIQUE(pin, time)
        )`,
        (err) => {
          if (err) return reject(err);
          // Insert defaults if empty
          db.get("SELECT count(*) as count FROM devices", (err, row) => {
            if (err) return reject(err);
            if (row.count === 0) {
              const stmt = db.prepare(
                "INSERT INTO devices VALUES (?, ?, ?, ?, ?, ?)",
              );
              stmt.run(
                "DEV-01",
                "GEP Office",
                "tcp",
                "202.4.119.76",
                4370,
                4000,
              );
              stmt.run(
                "DEV-02",
                "HQ Room",
                "biotime",
                "192.168.10.205",
                null,
                null,
              );
              stmt.finalize(resolve);
            } else {
              resolve();
            }
          });
        },
      );
    });
  });
}

function getDevicesFromDB() {
  return new Promise((resolve, reject) => {
    db.all("SELECT * FROM devices", (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  BioTime punch_state → standard status
// ─────────────────────────────────────────────────────────────────────────────
function normalizePunchState(state) {
  const s = Number(state);
  if (s === 0) return "0"; // Check In
  if (s === 1) return "1"; // Check Out
  if (s === 2) return "2"; // Break Out
  if (s === 3) return "3"; // Break In
  if (s === 4) return "0"; // Overtime In → IN
  if (s === 5) return "1"; // Overtime Out → OUT
  return "255"; // Unknown
}

// আজকের date string: "2026-05-18"
function todayDateStr() {
  const d = new Date();
  return d.toISOString().slice(0, 10);
}

// log time টা আজকের কিনা
function isToday(timeStr) {
  if (!timeStr) return false;
  return String(timeStr).slice(0, 10) === todayDateStr();
}

// ─────────────────────────────────────────────────────────────────────────────
//  BIOTIME CONFIG
// ─────────────────────────────────────────────────────────────────────────────
// Credentials + poll rate are shared defaults; the server address is ALWAYS
// taken from the device's own ip field (a hardcoded baseUrl here made every
// biotime device poll the same server and show another device's punches).
const BIOTIME = {
  username: "admin",
  password: "2910@Azneo",
  pollIntervalMs: 5000,
};

// One BioTime server hosts many physical terminals. When a dashboard device
// has a serial set, only punches from that terminal (matched against the
// transaction's terminal_sn / terminal_alias / terminal_id) belong to it;
// no serial = take everything from the server (single-terminal setups).
// A device may pin itself to a terminal by serial and/or by terminal IP
// (punch records carry no IP, so IPs resolve through the server's SN→IP map).
function matchesBiotimeTerminal(rec, device, snToIp) {
  const bySerial = device && device.serial;
  const byIp = device && device.terminal_ip;
  if (!device || (!bySerial && !byIp)) return true;
  if (bySerial) {
    const want = String(device.serial).trim().toLowerCase();
    const hit = [rec.terminal_sn, rec.terminal_alias, rec.terminal_id].some(
      (v) => v != null && String(v).trim().toLowerCase() === want,
    );
    if (hit) return true;
  }
  if (byIp && snToIp) {
    const recIp = snToIp[String(rec.terminal_sn)];
    if (recIp && recIp === String(device.terminal_ip).trim()) return true;
  }
  return false;
}

// Terminal list + SN → IP map from the BioTime server's terminals API.
// Stored per device in biotimeState: { terminals: [...], snToIp: {...} }.
async function fetchBiotimeTerminals(deviceId, baseUrl) {
  try {
    const token = await ensureToken(deviceId, baseUrl);
    const res = await httpRequest(
      `${baseUrl}/iclock/api/terminals/?page_size=1000&format=json`,
      { headers: { Authorization: `JWT ${token}` } },
    );
    if (res.status !== 200) return { terminals: [], snToIp: {} };
    const terminals = JSON.parse(res.body).data || [];
    const snToIp = {};
    terminals.forEach((t) => {
      if (t.sn) snToIp[String(t.sn)] = String(t.ip_address || "").trim();
    });
    return { terminals, snToIp };
  } catch (e) {
    console.warn(`[BioTime/${deviceId}] terminals fetch failed: ${e.message}`);
    return { terminals: [], snToIp: {} };
  }
}

// The BioTime terminal record a dashboard device is pinned to (by SN or IP).
function findBiotimeTerminal(device, terminals) {
  if (!terminals || !terminals.length) return null;
  const sn = device.serial && String(device.serial).trim().toLowerCase();
  const tip = device.terminal_ip && String(device.terminal_ip).trim();
  return (
    terminals.find(
      (t) =>
        (sn &&
          [t.sn, t.alias, t.terminal_name].some(
            (v) => v != null && String(v).trim().toLowerCase() === sn,
          )) ||
        (tip && String(t.ip_address || "").trim() === tip),
    ) || null
  );
}

// Is a BioTime terminal itself alive? Prefer last_activity recency; fall back
// to the state/status flag some BioTime versions expose.
function biotimeTerminalOnline(t) {
  if (!t) return false;
  if (t.last_activity) {
    const ts = new Date(String(t.last_activity).replace(" ", "T")).getTime();
    if (!isNaN(ts)) return Date.now() - ts < 10 * 60 * 1000;
  }
  if (t.state != null) return Number(t.state) === 1;
  if (t.status != null) return Number(t.status) === 1;
  return false;
}

// Device ip → BioTime base URL. Accepts "host", "host:port", or a full URL;
// falls back to the device's port column when the ip has no port of its own.
function biotimeBaseUrl(ip, port) {
  if (!ip) return null;
  if (/^https?:\/\//i.test(ip)) return ip.replace(/\/+$/, "");
  if (!/:\d+$/.test(ip) && port) return `http://${ip}:${port}`;
  return `http://${ip}`;
}

// ─────────────────────────────────────────────────────────────────────────────
//  STATE
// ─────────────────────────────────────────────────────────────────────────────
const deviceState = {};
let saasH = null; // SQLite promise helpers, set after schema init (agent auth)

// Per-BioTime-server auth/poll state, keyed by device id — MUST stay per
// device so two BioTime devices never share a token or poll cursor.
// { token, tokenExpiry, lastPollTime }
const biotimeState = {};

// poll start time = আজ 00:00:00
function todayStartStr() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.toISOString().slice(0, 19);
}

// ─────────────────────────────────────────────────────────────────────────────
//  HELPER: HTTP/HTTPS request
// ─────────────────────────────────────────────────────────────────────────────
function httpRequest(urlStr, options = {}, body = null) {
  return new Promise((resolve, reject) => {
    const parsed = new urlLib.URL(urlStr);
    const isHttps = parsed.protocol === "https:";
    const lib = isHttps ? https : http;
    const bodyStr = body
      ? typeof body === "string"
        ? body
        : JSON.stringify(body)
      : null;

    const reqOpts = {
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: options.method || "GET",
      headers: { ...options.headers },
    };
    if (bodyStr) reqOpts.headers["Content-Length"] = Buffer.byteLength(bodyStr);

    const req = lib.request(reqOpts, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  BROADCAST
// ─────────────────────────────────────────────────────────────────────────────
function broadcast(data) {
  if (data.type === "attendance") {
    // Resolve the owning tenant from the device so every downstream write is scoped.
    const dev = deviceState[data.deviceId];
    const tenantId = (dev && dev.tenant_id) || null;
    data.tenantId = tenantId;

    try {
      const stmt = db.prepare(
        "INSERT OR IGNORE INTO attendance_logs (deviceId, pin, time, status, tenant_id) VALUES (?, ?, ?, ?, ?)",
      );
      stmt.run(data.deviceId, data.pin, data.time, data.status, tenantId);
      stmt.finalize();
    } catch (err) {
      console.error("❌ Failed to save attendance to DB:", err.message);
    }

    // Outward notifications fire ONLY for genuinely new (real-time) punches —
    // never for today's history replayed on server restart. Each is scoped to
    // the punch's owning organization and runs fire-and-forget.
    if (tenantId && data.source === "realtime") {
      // Per-org webhook: the org ingests the punch into its OWN database.
      webhook
        .notifyPunch(tenantId, {
          deviceId: data.deviceId,
          deviceName: data.deviceName,
          // Punch messages already carry the resolved terminal IP; the
          // device row's ip is only the BioTime SERVER address.
          deviceIp:
            data.deviceIp ||
            (dev && (dev.terminal_ip || dev.ip)),
          pin: String(data.pin),
          time: data.time,
          status: String(data.status),
          source: data.source,
        })
        .catch((e) => console.error("❌ Webhook failed:", e.message));

      // SMS alert (respects package sms_enabled + monthly limit).
      sms
        .notifyPunch(tenantId, data.pin, data.time, data.status)
        .catch((e) => console.error("❌ SMS notify failed:", e.message));
    }
  }

  const msg = JSON.stringify(data);
  wss.clients.forEach((c) => {
    if (c.readyState !== WebSocket.OPEN) return;
    // Tenant isolation: a scoped client only receives its own tenant's punches.
    // Unscoped clients (no token / super_admin) still see everything (back-compat).
    if (
      data.type === "attendance" &&
      c.tenantId &&
      data.tenantId &&
      c.tenantId !== data.tenantId
    ) {
      return;
    }
    c.send(msg);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  BIOTIME: Login
// ─────────────────────────────────────────────────────────────────────────────
async function biotimeLogin(deviceId, baseUrl) {
  console.log(`🔐 [BioTime/${deviceId}] Logging in to ${baseUrl}...`);
  const res = await httpRequest(
    `${baseUrl}/jwt-api-token-auth/`,
    { method: "POST", headers: { "Content-Type": "application/json" } },
    { username: BIOTIME.username, password: BIOTIME.password },
  );
  if (res.status !== 200)
    throw new Error(`BioTime login failed: HTTP ${res.status} → ${res.body}`);
  const json = JSON.parse(res.body);
  if (!json.token) throw new Error("BioTime: no token in response");
  const st = biotimeState[deviceId] || (biotimeState[deviceId] = {});
  st.token = json.token;
  st.tokenExpiry = Date.now() + 23 * 60 * 60 * 1000;
  console.log(`✅ [BioTime/${deviceId}] Login OK`);
}

async function ensureToken(deviceId, baseUrl) {
  const st = biotimeState[deviceId] || (biotimeState[deviceId] = {});
  if (!st.token || Date.now() >= st.tokenExpiry)
    await biotimeLogin(deviceId, baseUrl);
  return st.token;
}

// ─────────────────────────────────────────────────────────────────────────────
//  BIOTIME: fetch records
// ─────────────────────────────────────────────────────────────────────────────
async function fetchBiotimeRecords(deviceId, baseUrl, startTime, pageSize = 1000) {
  const token = await ensureToken(deviceId, baseUrl);
  const url =
    `${baseUrl}/iclock/api/transactions/` +
    `?start_time=${encodeURIComponent(startTime)}&page_size=${pageSize}&format=json`;

  let res = await httpRequest(url, {
    headers: { Authorization: `JWT ${token}` },
  });

  if (res.status === 401) {
    console.warn(`[BioTime/${deviceId}] 401 – re-logging in...`);
    if (biotimeState[deviceId]) biotimeState[deviceId].token = null;
    const t2 = await ensureToken(deviceId, baseUrl);
    res = await httpRequest(url, { headers: { Authorization: `JWT ${t2}` } });
  }

  if (res.status !== 200) throw new Error(`BioTime API: HTTP ${res.status}`);
  return JSON.parse(res.body).data || [];
}

// ─────────────────────────────────────────────────────────────────────────────
//  BIOTIME device: today history + polling
// ─────────────────────────────────────────────────────────────────────────────
async function connectBiotimeDevice(device) {
  const { id, name, ip, port } = device;
  const baseUrl = biotimeBaseUrl(ip, port);
  deviceState[id] = { ...device, online: false };
  broadcast({
    type: "device_status",
    id,
    name,
    ip,
    online: false,
    status: "CONNECTING (BioTime)",
  });
  if (!baseUrl) {
    console.error(`❌ [BioTime/${name}] no ip configured`);
    broadcast({ type: "device_status", id, name, ip, online: false, status: "NO IP" });
    return;
  }

  try {
    const bst = biotimeState[id] || (biotimeState[id] = {});
    const tinfo = await fetchBiotimeTerminals(id, baseUrl);
    bst.terminals = tinfo.terminals;
    bst.snToIp = tinfo.snToIp;
    // Pinned to one terminal → that terminal's own state decides online/offline
    const pinned = !!(device.serial || device.terminal_ip);
    const termAlive = () =>
      !pinned ||
      biotimeTerminalOnline(findBiotimeTerminal(device, bst.terminals));
    const allLogs = await fetchBiotimeRecords(id, baseUrl, todayStartStr());

    const todayLogs = allLogs.filter(
      (l) =>
        isToday(l.punch_time) && matchesBiotimeTerminal(l, device, bst.snToIp),
    );
    console.log(
      `📋 [BioTime/${name}] ${todayLogs.length} today records (of ${allLogs.length} total)`,
    );

    todayLogs.forEach((log) => {
      broadcast({
        type: "attendance",
        source: "history",
        deviceId: id,
        deviceName: name,
        deviceIp:
          bst.snToIp[String(log.terminal_sn)] || device.terminal_ip || ip,
        pin: String(log.emp_code),
        time: log.punch_time,
        status: normalizePunchState(log.punch_state),
      });
    });
    broadcast({ type: "history_done", deviceId: id, count: todayLogs.length });

    const initialOnline = termAlive();
    deviceState[id].online = initialOnline;
    broadcast({
      type: "device_status",
      id,
      name,
      ip,
      online: initialOnline,
      status: initialOnline ? "ONLINE (BioTime)" : "TERMINAL OFFLINE",
    });

    bst.lastPollTime = new Date().toISOString().slice(0, 19);
    let pollTick = 0;

    deviceState[id].pollTimer = setInterval(async () => {
      try {
        // Refresh the terminal list every ~30s so a terminal going down/up
        // flips this device's status even while the server stays reachable.
        if (pinned && ++pollTick % 6 === 0) {
          const t2 = await fetchBiotimeTerminals(id, baseUrl);
          if (t2.terminals.length) {
            bst.terminals = t2.terminals;
            bst.snToIp = t2.snToIp;
          }
        }
        const newLogs = await fetchBiotimeRecords(
          id,
          baseUrl,
          bst.lastPollTime,
          200,
        );
        const todayNew = newLogs.filter(
          (l) =>
            isToday(l.punch_time) &&
            matchesBiotimeTerminal(l, device, bst.snToIp),
        );

        if (todayNew.length > 0) {
          console.log(`🟢 [BioTime/${name}] ${todayNew.length} new record(s)`);
          todayNew.forEach((log) => {
            broadcast({
              type: "attendance",
              source: "realtime",
              deviceId: id,
              deviceName: name,
              deviceIp:
                bst.snToIp[String(log.terminal_sn)] ||
                device.terminal_ip ||
                ip,
              pin: String(log.emp_code),
              time: log.punch_time,
              status: normalizePunchState(log.punch_state),
              timestamp: Date.now(),
            });
          });
          bst.lastPollTime = new Date().toISOString().slice(0, 19);
        }

        const alive = termAlive();
        if (alive) {
          broadcast({
            type: "heartbeat",
            deviceId: id,
            name,
            time: new Date().toISOString(),
          });
        }
        if (deviceState[id].online !== alive) {
          deviceState[id].online = alive;
          broadcast({
            type: "device_status",
            id,
            name,
            ip,
            online: alive,
            status: alive ? "ONLINE (BioTime)" : "TERMINAL OFFLINE",
          });
        }
      } catch (err) {
        console.error(`❌ [BioTime/${name}] Poll error: ${err.message}`);
        deviceState[id].online = false;
        broadcast({
          type: "device_status",
          id,
          name,
          ip,
          online: false,
          status: "POLL ERROR",
        });
      }
    }, BIOTIME.pollIntervalMs);
  } catch (err) {
    console.error(`❌ [BioTime/${name}] Connect failed: ${err.message}`);
    deviceState[id].online = false;
    broadcast({
      type: "device_status",
      id,
      name,
      ip,
      online: false,
      status: "OFFLINE",
    });
    console.log(`🔄 [BioTime/${name}] Retry in 60s...`);
    setTimeout(() => connectBiotimeDevice(device), 60000);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  TCP device: today history only + realtime
// ─────────────────────────────────────────────────────────────────────────────
async function connectTcpDevice(device) {
  const { id, name, ip, port, inport } = device;

  deviceState[id] = {
    ...device,
    online: false,
    retries: deviceState[id]?.retries || 0,
  };
  broadcast({
    type: "device_status",
    id,
    name,
    ip,
    online: false,
    status: "CONNECTING",
  });

  const zk = new ZKLib(ip, port || 4370, 10000, inport || 5200);

  try {
    await zk.createSocket();
    console.log(`✅ [${name}] TCP Connected — ${ip}:${port}`);

    deviceState[id].online = true;
    deviceState[id].zk = zk;
    deviceState[id].retries = 0;
    broadcast({
      type: "device_status",
      id,
      name,
      ip,
      online: true,
      status: "ONLINE",
    });

    const attendance = await zk.getAttendances();
    const allLogs = attendance?.data || [];

    const todayLogs = allLogs.filter((l) => isToday(l.recordTime));
    console.log(
      `📋 [${name}] ${todayLogs.length} today logs (of ${allLogs.length} total)`,
    );

    todayLogs.forEach((log) => {
      broadcast({
        type: "attendance",
        source: "history",
        deviceId: id,
        deviceName: name,
        deviceIp: ip,
        pin: String(log.deviceUserId),
        time: log.recordTime,
        status: String(log.type),
      });
    });
    broadcast({ type: "history_done", deviceId: id, count: todayLogs.length });

    await zk.getRealTimeLogs((data) => {
      console.log(`🟢 [${name}] Realtime:`, data);
      broadcast({
        type: "attendance",
        source: "realtime",
        deviceId: id,
        deviceName: name,
        deviceIp: ip,
        pin: String(data.userId),
        time: data.recordTime,
        status: String(data.type),
        timestamp: Date.now(),
      });
    });

    const heartbeat = setInterval(async () => {
      try {
        await zk.getInfo();
        broadcast({
          type: "heartbeat",
          deviceId: id,
          name,
          time: new Date().toISOString(),
        });
      } catch (err) {
        console.warn(`⚠️  [${name}] Heartbeat failed: ${err.message}`);
        clearInterval(heartbeat);
        handleTcpDisconnect(device);
      }
    }, 30000);

    deviceState[id].heartbeatTimer = heartbeat;
  } catch (err) {
    console.error(`❌ [${name}] TCP Failed: ${err.message}`);
    try {
      zk.disconnect();
    } catch (_) {}
    deviceState[id].online = false;
    broadcast({
      type: "device_status",
      id,
      name,
      ip,
      online: false,
      status: "OFFLINE",
    });
    scheduleTcpReconnect(device);
  }
}

function handleTcpDisconnect(device) {
  const { id, name } = device;
  console.warn(`⚠️  [${name}] TCP Disconnected`);
  if (deviceState[id]?.heartbeatTimer) {
    clearInterval(deviceState[id].heartbeatTimer);
    deviceState[id].heartbeatTimer = null;
  }
  if (deviceState[id]) deviceState[id].online = false;
  broadcast({
    type: "device_status",
    id,
    name,
    ip: device.ip,
    online: false,
    status: "DISCONNECTED",
  });
  scheduleTcpReconnect(device);
}

function scheduleTcpReconnect(device) {
  const retries = (deviceState[device.id]?.retries || 0) + 1;
  const delay = Math.min(5000 * retries, 60000);
  console.log(
    `🔄 [${device.name}] Reconnecting in ${delay / 1000}s (attempt ${retries})`,
  );
  if (deviceState[device.id]) deviceState[device.id].retries = retries;
  setTimeout(() => connectTcpDevice(device), delay);
}

function connectDevice(device) {
  if (device.type === "biotime") return connectBiotimeDevice(device);
  if (device.type === "adms") {
    // push-based: nothing to dial — the device phones home to /iclock
    deviceState[device.id] = { ...device, online: false };
    broadcast({
      type: "device_status",
      id: device.id,
      name: device.name,
      ip: device.ip,
      online: false,
      status: "WAITING (ADMS)",
    });
    return;
  }
  if (device.type === "agent") {
    // provided by a remote LAN agent; online when the agent connects
    deviceState[device.id] = { ...device, online: false };
    broadcast({
      type: "device_status",
      id: device.id,
      name: device.name,
      ip: device.ip,
      online: false,
      status: "WAITING (AGENT)",
    });
    return;
  }
  return connectTcpDevice(device);
}

// Cleanly stop + forget a device (used when an org deletes it).
function removeDevice(id) {
  const st = deviceState[id];
  if (!st) return;
  if (st.heartbeatTimer) clearInterval(st.heartbeatTimer);
  if (st.pollTimer) clearInterval(st.pollTimer);
  if (st.zk) {
    try {
      st.zk.disconnect();
    } catch (_) {}
  }
  delete deviceState[id];
  delete biotimeState[id];
  console.log(`🗑️  device removed: ${id}`);
}

// ─────────────────────────────────────────────────────────────────────────────
//  DIRECT DEVICE LOG FETCHING
// ─────────────────────────────────────────────────────────────────────────────
async function fetchDeviceLogs(pin, startDate, endDate) {
  let allLogs = [];
  
  // Default to 30 days ago if no start date
  const startTime = startDate ? `${startDate}T00:00:00` : new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 19);
  
  for (const deviceId in deviceState) {
    const dev = deviceState[deviceId];
    if (!dev.online) continue;

    if (dev.type === "biotime") {
      try {
        const records = await fetchBiotimeRecords(
          dev.id,
          biotimeBaseUrl(dev.ip, dev.port),
          startTime,
          10000,
        );
        records.forEach(r => {
          if (
            !matchesBiotimeTerminal(
              r,
              dev,
              (biotimeState[dev.id] || {}).snToIp,
            )
          )
            return;
          if (!pin || String(r.emp_code) === pin) {
            const timeDate = (r.punch_time || "").slice(0, 10);
            if ((!startDate || timeDate >= startDate) && (!endDate || timeDate <= endDate)) {
               allLogs.push({ 
                 id: Math.random().toString(36).substr(2, 9), 
                 deviceId: dev.id, 
                 pin: String(r.emp_code), 
                 time: r.punch_time, 
                 status: normalizePunchState(r.punch_state) 
               });
            }
          }
        });
      } catch(e) { console.error(`❌ [BioTime/${dev.name}] fetch error: ${e.message}`); }
    } else if (dev.type === "tcp" && dev.zk) {
      try {
        const records = await dev.zk.getAttendances();
        if (records && records.data) {
          records.data.forEach(r => {
            if (!pin || String(r.deviceUserId) === pin) {
               let tStr = r.recordTime;
               if (tStr instanceof Date) tStr = tStr.toISOString();
               else tStr = String(tStr);
               
               const tDay = tStr.slice(0, 10);
               if ((!startDate || tDay >= startDate) && (!endDate || tDay <= endDate)) {
                 allLogs.push({ 
                   id: Math.random().toString(36).substr(2, 9), 
                   deviceId: dev.id, 
                   pin: String(r.deviceUserId), 
                   time: tStr.replace('T', ' ').slice(0, 19), 
                   status: String(r.type) 
                 });
               }
            }
          });
        }
      } catch(e) { console.error(`❌ [TCP/${dev.name}] fetch error: ${e.message}`); }
    }
  }
  // Sort descending (newest first)
  return allLogs.sort((a,b) => (a.time < b.time ? 1 : -1));
}

// ─────────────────────────────────────────────────────────────────────────────
//  API ENDPOINTS
// ─────────────────────────────────────────────────────────────────────────────

// Get all devices
app.get("/api/devices", async (req, res) => {
  try {
    const devices = await getDevicesFromDB();
    const withStatus = devices.map((d) => ({
      ...d,
      online: deviceState[d.id]?.online || false,
      status: deviceState[d.id]?.status || "UNKNOWN",
    }));
    res.json(withStatus);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Add a new device
app.post("/api/devices", (req, res) => {
  const { id, name, type, ip, port, inport } = req.body;
  if (!id || !name || !type || !ip) {
    return res
      .status(400)
      .json({ error: "Missing required fields: id, name, type, ip" });
  }

  const stmt = db.prepare(
    "INSERT INTO devices (id, name, type, ip, port, inport) VALUES (?, ?, ?, ?, ?, ?)",
  );
  stmt.run(id, name, type, ip, port || null, inport || null, function (err) {
    if (err) {
      if (err.message.includes("UNIQUE constraint failed")) {
        return res.status(400).json({ error: "Device ID already exists." });
      }
      return res.status(500).json({ error: err.message });
    }
    const newDevice = { id, name, type, ip, port, inport };
    console.log(`📡 New device added: [${name}] ${ip}`);

    // Connect to the new device
    connectDevice(newDevice);

    res
      .status(201)
      .json({ message: "Device added and connecting.", device: newDevice });
  });
  stmt.finalize();
});

// Add user to a device
app.post("/api/devices/:id/users", async (req, res) => {
  const deviceId = req.params.id;
  const { uid, userid, name, password, role, cardno } = req.body;

  if (!userid || !name) {
    return res.status(400).json({ error: "userid and name are required." });
  }

  const device = deviceState[deviceId];
  if (!device) {
    return res
      .status(404)
      .json({ error: "Device not found or not initialized." });
  }

  if (!device.online) {
    return res.status(400).json({ error: "Device is currently offline." });
  }

  if (device.type === "biotime") {
    // For BioTime, users are typically added via BioTime Web API, not TCP.
    return res.status(501).json({
      error:
        "Adding users directly to BioTime devices via this API is not supported. Use the BioTime web interface.",
    });
  }

  if (device.type === "tcp") {
    const zk = device.zk;
    if (!zk) {
      return res
        .status(500)
        .json({ error: "ZKTeco TCP connection instance missing." });
    }

    try {
      // NOTE: node-zklib@1.3.0 might not support setUser natively.
      // If setUser exists in your node-zklib version, it will be called.
      if (typeof zk.setUser === "function") {
        await zk.setUser(
          uid || 1,
          userid,
          name,
          password || "",
          role || 0,
          cardno || 0,
        );
        res.json({
          message: `User ${name} added successfully to device ${deviceId}.`,
        });
      } else {
        return res.status(501).json({
          error:
            "The installed node-zklib version does not support setUser. Please use a library extension or fork that implements user management.",
        });
      }
    } catch (err) {
      console.error(`❌ [${device.name}] Failed to add user: ${err.message}`);
      res.status(500).json({ error: `Failed to add user: ${err.message}` });
    }
  } else {
    res.status(400).json({ error: "Unknown device type." });
  }
});

// Get user attendance history (DIRECT FROM DEVICE)
app.get("/api/attendance/:pin", async (req, res) => {
  try {
    const pin = req.params.pin;
    const { start, end } = req.query;
    const logs = await fetchDeviceLogs(pin, start, end);
    res.json(logs.slice(0, 100));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get user daily punch counts (DIRECT FROM DEVICE)
app.get("/api/attendance/:pin/stats", async (req, res) => {
  try {
    const pin = req.params.pin;
    const { start, end } = req.query;
    const logs = await fetchDeviceLogs(pin, start, end);
    
    const statsMap = {};
    logs.forEach(l => {
      const date = l.time.slice(0, 10);
      statsMap[date] = (statsMap[date] || 0) + 1;
    });

    const statsArray = Object.keys(statsMap)
      .map(date => ({ date, count: statsMap[date] }))
      .sort((a, b) => (a.date < b.date ? 1 : -1))
      .slice(0, 30);
      
    res.json(statsArray);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
//  WebSocket: send state on new connection
// ─────────────────────────────────────────────────────────────────────────────
// ── Remote LAN agent protocol (over the same WS server) ─────────────────────
// Agent sends {type:"agent_auth", key, devices:[{id,name,ip}]} first; on
// success its punches ({type:"agent_punch", ...}) feed broadcast() like any
// local device. See zkt-agent/ for the agent itself.
async function handleAgentMessage(ws, msg) {
  if (msg.type === "agent_auth") {
    if (!saasH) return;
    const row = await saasH.get(
      "SELECT * FROM agent_keys WHERE key = ?",
      [String(msg.key || "")],
    );
    if (!row) {
      ws.send(JSON.stringify({ type: "auth_fail", error: "invalid agent key" }));
      return ws.close();
    }
    ws.isAgent = true;
    ws.agentTenantId = row.tenant_id;
    ws.agentDevices = [];
    await saasH.run(
      "UPDATE agent_keys SET last_seen = datetime('now', (SELECT COALESCE(tz_offset_minutes,360) FROM tenants WHERE id = ?) || ' minutes') WHERE id = ?",
      [row.tenant_id, row.id],
    );
    // register the agent's devices (ephemeral if not in the devices table)
    for (const d of msg.devices || []) {
      const id = String(d.id || "").slice(0, 64);
      if (!id) continue;
      ws.agentDevices.push(id);
      deviceState[id] = {
        ...(deviceState[id] || {}),
        id,
        name: d.name || id,
        ip: d.ip || "agent",
        type: "agent",
        tenant_id: row.tenant_id,
        online: true,
      };
      broadcast({
        type: "device_status",
        id,
        name: d.name || id,
        ip: d.ip || "agent",
        online: true,
        status: "ONLINE (AGENT)",
      });
    }
    console.log(
      `🛰️  Agent connected (tenant ${row.tenant_id}, ${ws.agentDevices.length} device(s))`,
    );
    ws.send(JSON.stringify({ type: "auth_ok" }));
    return;
  }

  if (!ws.isAgent) return; // everything below requires auth

  if (msg.type === "agent_punch") {
    const id = String(msg.deviceId || "agent");
    // punches are only accepted for devices this agent registered
    if (!ws.agentDevices.includes(id)) return;
    broadcast({
      type: "attendance",
      source: "realtime",
      deviceId: id,
      deviceName: (deviceState[id] && deviceState[id].name) || id,
      deviceIp: "AGENT",
      pin: String(msg.pin),
      time: String(msg.time),
      status: String(msg.status ?? "255"),
      timestamp: Date.now(),
    });
  }

  if (msg.type === "agent_device_status") {
    const id = String(msg.deviceId || "");
    if (!ws.agentDevices.includes(id) || !deviceState[id]) return;
    deviceState[id].online = !!msg.online;
    broadcast({
      type: "device_status",
      id,
      name: deviceState[id].name,
      ip: deviceState[id].ip,
      online: !!msg.online,
      status: msg.online ? "ONLINE (AGENT)" : "OFFLINE (AGENT)",
    });
  }
}

wss.on("connection", async (ws, req) => {
  console.log("🖥️  Dashboard connected");

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof msg.type === "string" && msg.type.startsWith("agent_")) {
      handleAgentMessage(ws, msg).catch((e) =>
        console.error("agent msg error:", e.message),
      );
    }
  });

  ws.on("close", () => {
    // agent gone → its devices go offline
    if (ws.isAgent && ws.agentDevices) {
      ws.agentDevices.forEach((id) => {
        if (deviceState[id]) deviceState[id].online = false;
        broadcast({
          type: "device_status",
          id,
          name: deviceState[id] ? deviceState[id].name : id,
          ip: deviceState[id] ? deviceState[id].ip : "agent",
          online: false,
          status: "AGENT DISCONNECTED",
        });
      });
    }
  });

  // Optional tenant scoping: dashboards may connect with ?token=<jwt>.
  // A scoped (org) client only receives its own tenant's punches; an
  // unscoped or super_admin client sees everything (back-compat).
  try {
    const q = urlLib.parse(req.url, true).query;
    if (q && q.token) {
      const jwt = require("jsonwebtoken");
      const secret = process.env.JWT_SECRET || "zkt-saas-dev-secret-change-me";
      const payload = jwt.verify(q.token, secret);
      ws.tenantId = payload.role === "super_admin" ? null : payload.tenantId;
    }
  } catch (e) {
    console.warn("WS token invalid (ignored):", e.message);
  }

  try {
    const devices = await getDevicesFromDB();
    ws.send(
      JSON.stringify({
        type: "init",
        devices: devices.map((d) => ({
          id: d.id,
          name: d.name,
          ip: d.ip,
          type: d.type,
          online: deviceState[d.id]?.online || false,
        })),
      }),
    );
  } catch (err) {
    console.error("WS INIT DB ERROR:", err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
//  START
// ─────────────────────────────────────────────────────────────────────────────
initDB()
  .then(async () => {
    // Multi-tenant SaaS layer: schema + migrations + seeds, then wire modules.
    const h = await initSaasSchema(db);
    saasH = h;
    auth.bindDb(h);
    sms.bind(h, auth.getActiveSubscription);
    webhook.bind(h);
    email.bind(h);
    const adms = registerAdms({ app, h, deviceState, broadcast });
    registerRoutes({
      app,
      h,
      auth,
      sms,
      webhook,
      email,
      deviceState,
      connectDevice,
      removeDevice,
      adms,
    });

    // Email notification timers: expiry reminders (12h) + offline alerts (5m).
    setTimeout(() => {
      email.checkExpiringSubscriptions().catch((e) =>
        console.error("expiry check failed:", e.message),
      );
    }, 30_000);
    setInterval(() => {
      email.checkExpiringSubscriptions().catch((e) =>
        console.error("expiry check failed:", e.message),
      );
    }, 12 * 3600 * 1000);
    setInterval(() => {
      email.checkOfflineDevices(deviceState).catch((e) =>
        console.error("offline check failed:", e.message),
      );
    }, 5 * 60 * 1000);

    server.listen(PORT, async () => {
      console.log(`\n🚀 ZKT SaaS API → port ${PORT}`);
      console.log(`   REST + WebSocket ready (UI: ZKT-front React app)`);
      console.log(`   WebSocket: ws://localhost:${PORT}\n`);

      try {
        const devices = await getDevicesFromDB();
        devices.forEach((d) => {
          console.log(`   → [${d.name}] ${d.ip} (${d.type.toUpperCase()})`);
          connectDevice(d);
        });
      } catch (err) {
        console.error("❌ Failed to load devices on startup:", err);
      }
    });
  })
  .catch((err) => {
    console.error("❌ Database initialization failed:", err);
  });
