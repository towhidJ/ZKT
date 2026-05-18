/**
 * ZKT Multi-Device TCP Server
 * - Direct TCP : GEP Office
 * - BioTime API: HQ Room
 *
 * Install: npm install node-zklib ws express sqlite3
 * Run:     node zkt-tcp-server.js
 */

const ZKLib = require("node-zklib");
const WebSocket = require("ws");
const express = require("express");
const http = require("http");
const https = require("https");
const urlLib = require("url");
const sqlite3 = require("sqlite3").verbose();
const path = require("path");

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const PORT = 8080;

app.use(express.json()); // Add JSON middleware for POST requests

// ─────────────────────────────────────────────────────────────────────────────
//  DATABASE INIT
// ─────────────────────────────────────────────────────────────────────────────
const dbPath = path.join(__dirname, "zkt.db");
const db = new sqlite3.Database(dbPath, (err) => {
  if (err) console.error("❌ Database connection error:", err.message);
  else console.log("✅ Connected to SQLite database.");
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
const BIOTIME = {
  baseUrl: "http://192.168.10.11:81",
  username: "admin",
  password: "2910@Azneo",
  pollIntervalMs: 30000,
};

// ─────────────────────────────────────────────────────────────────────────────
//  STATE
// ─────────────────────────────────────────────────────────────────────────────
const deviceState = {};
let biotimeToken = null;
let biotimeTokenExpiry = 0;

// poll start time = আজ 00:00:00
let lastPollTime = (() => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.toISOString().slice(0, 19);
})();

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
  const msg = JSON.stringify(data);
  wss.clients.forEach((c) => {
    if (c.readyState === WebSocket.OPEN) c.send(msg);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  BIOTIME: Login
// ─────────────────────────────────────────────────────────────────────────────
async function biotimeLogin() {
  console.log("🔐 [BioTime] Logging in...");
  const res = await httpRequest(
    `${BIOTIME.baseUrl}/jwt-api-token-auth/`,
    { method: "POST", headers: { "Content-Type": "application/json" } },
    { username: BIOTIME.username, password: BIOTIME.password },
  );
  if (res.status !== 200)
    throw new Error(`BioTime login failed: HTTP ${res.status} → ${res.body}`);
  const json = JSON.parse(res.body);
  if (!json.token) throw new Error("BioTime: no token in response");
  biotimeToken = json.token;
  biotimeTokenExpiry = Date.now() + 23 * 60 * 60 * 1000;
  console.log("✅ [BioTime] Login OK");
}

async function ensureToken() {
  if (!biotimeToken || Date.now() >= biotimeTokenExpiry) await biotimeLogin();
  return biotimeToken;
}

// ─────────────────────────────────────────────────────────────────────────────
//  BIOTIME: fetch records
// ─────────────────────────────────────────────────────────────────────────────
async function fetchBiotimeRecords(startTime, pageSize = 1000) {
  const token = await ensureToken();
  const url =
    `${BIOTIME.baseUrl}/iclock/api/transactions/` +
    `?start_time=${encodeURIComponent(startTime)}&page_size=${pageSize}&format=json`;

  let res = await httpRequest(url, {
    headers: { Authorization: `JWT ${token}` },
  });

  if (res.status === 401) {
    console.warn("[BioTime] 401 – re-logging in...");
    biotimeToken = null;
    const t2 = await ensureToken();
    res = await httpRequest(url, { headers: { Authorization: `JWT ${t2}` } });
  }

  if (res.status !== 200) throw new Error(`BioTime API: HTTP ${res.status}`);
  return JSON.parse(res.body).data || [];
}

// ─────────────────────────────────────────────────────────────────────────────
//  BIOTIME device: today history + polling
// ─────────────────────────────────────────────────────────────────────────────
async function connectBiotimeDevice(device) {
  const { id, name, ip } = device;
  deviceState[id] = { ...device, online: false };
  broadcast({
    type: "device_status",
    id,
    name,
    ip,
    online: false,
    status: "CONNECTING (BioTime)",
  });

  try {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const allLogs = await fetchBiotimeRecords(
      todayStart.toISOString().slice(0, 19),
    );

    const todayLogs = allLogs.filter((l) => isToday(l.punch_time));
    console.log(
      `📋 [BioTime/${name}] ${todayLogs.length} today records (of ${allLogs.length} total)`,
    );

    todayLogs.forEach((log) => {
      broadcast({
        type: "attendance",
        source: "history",
        deviceId: id,
        deviceName: name,
        deviceIp: "BioTime",
        pin: String(log.emp_code),
        time: log.punch_time,
        status: normalizePunchState(log.punch_state),
      });
    });
    broadcast({ type: "history_done", deviceId: id, count: todayLogs.length });

    deviceState[id].online = true;
    broadcast({
      type: "device_status",
      id,
      name,
      ip,
      online: true,
      status: "ONLINE (BioTime)",
    });

    lastPollTime = new Date().toISOString().slice(0, 19);

    setInterval(async () => {
      try {
        const newLogs = await fetchBiotimeRecords(lastPollTime, 200);
        const todayNew = newLogs.filter((l) => isToday(l.punch_time));

        if (todayNew.length > 0) {
          console.log(`🟢 [BioTime/${name}] ${todayNew.length} new record(s)`);
          todayNew.forEach((log) => {
            broadcast({
              type: "attendance",
              source: "realtime",
              deviceId: id,
              deviceName: name,
              deviceIp: "BioTime",
              pin: String(log.emp_code),
              time: log.punch_time,
              status: normalizePunchState(log.punch_state),
              timestamp: Date.now(),
            });
          });
          lastPollTime = new Date().toISOString().slice(0, 19);
        }

        broadcast({
          type: "heartbeat",
          deviceId: id,
          name,
          time: new Date().toISOString(),
        });

        if (!deviceState[id].online) {
          deviceState[id].online = true;
          broadcast({
            type: "device_status",
            id,
            name,
            ip,
            online: true,
            status: "ONLINE (BioTime)",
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
  return connectTcpDevice(device);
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

// ─────────────────────────────────────────────────────────────────────────────
//  WebSocket: send state on new connection
// ─────────────────────────────────────────────────────────────────────────────
wss.on("connection", async (ws) => {
  console.log("🖥️  Dashboard connected");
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
  .then(() => {
    server.listen(PORT, async () => {
      console.log(`\n🚀 ZKT Server → port ${PORT}`);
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
