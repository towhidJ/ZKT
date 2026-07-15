/**
 * adms-push.js
 * ---------------------------------------------------------------------------
 * Minimal ZKTeco ADMS / PUSH-SDK ("iclock") server endpoints.
 *
 * ADMS-capable devices are pointed at  http(s)://<cloud>/iclock  and push
 * their attendance logs themselves — no software needed at the customer site.
 * Devices are matched to an organization by SERIAL NUMBER: the org registers
 * a device with type 'adms' and its serial in the Devices UI.
 *
 * Protocol subset implemented:
 *   GET  /iclock/cdata?SN=...&options=all   → option handshake (plain text)
 *   POST /iclock/cdata?SN=...&table=ATTLOG  → punch lines (tab-separated)
 *   GET  /iclock/getrequest?SN=...          → command poll (we send none: "OK")
 *   POST /iclock/devicecmd                  → command results (ack "OK")
 *
 * Every parsed punch feeds the same broadcast() funnel as all other device
 * types — SQLite log, WebSocket dashboards, per-org webhook and SMS included.
 */

const express = require("express");

module.exports = function registerAdms(ctx) {
  const { app, h, deviceState, broadcast } = ctx;

  // Serial → device row cache (refreshed on miss so newly added devices work).
  const bySerial = new Map();
  async function findDevice(sn) {
    if (!sn) return null;
    if (bySerial.has(sn)) return bySerial.get(sn);
    const dev = await h.get(
      "SELECT * FROM devices WHERE serial = ? AND type = 'adms'",
      [sn],
    );
    if (dev) bySerial.set(sn, dev);
    return dev;
  }
  // Invalidate cache when org edits devices (routes.js can call this).
  function invalidateSerialCache() {
    bySerial.clear();
  }

  // Recently seen punches per process (guards against device re-push storms
  // double-firing webhooks/SMS; SQLite has its own UNIQUE guard for storage).
  const seen = new Set();
  const remember = (key) => {
    seen.add(key);
    if (seen.size > 20000) seen.clear();
  };

  function markOnline(dev, req) {
    const st = deviceState[dev.id] || {};
    const wasOnline = st.online;
    deviceState[dev.id] = {
      ...dev,
      ...st,
      tenant_id: dev.tenant_id,
      online: true,
      lastSeen: Date.now(),
      ip: req.ip,
    };
    if (!wasOnline) {
      broadcast({
        type: "device_status",
        id: dev.id,
        name: dev.name,
        ip: req.ip,
        online: true,
        status: "ONLINE (ADMS)",
      });
    }
  }

  // ADMS devices are push-based: mark stale ones offline (no contact 5 min).
  setInterval(() => {
    const now = Date.now();
    for (const id in deviceState) {
      const st = deviceState[id];
      if (st.type !== "adms" || !st.online) continue;
      if (now - (st.lastSeen || 0) > 5 * 60 * 1000) {
        st.online = false;
        broadcast({
          type: "device_status",
          id,
          name: st.name,
          ip: st.ip,
          online: false,
          status: "OFFLINE (ADMS)",
        });
      }
    }
  }, 60 * 1000);

  // iclock speaks plain text; capture raw bodies for all /iclock posts.
  const rawText = express.text({ type: "*/*", limit: "2mb" });

  // ── Handshake: device asks for its options ─────────────────────────────
  app.get("/iclock/cdata", rawText, async (req, res) => {
    const sn = req.query.SN;
    const dev = await findDevice(sn);
    if (!dev) {
      console.warn(`⚠️  [ADMS] unknown serial: ${sn}`);
      return res.status(200).send("OK");
    }
    markOnline(dev, req);
    const t = await h.get(
      "SELECT COALESCE(tz_offset_minutes,360) AS tz FROM tenants WHERE id = ?",
      [dev.tenant_id],
    );
    const tzHours = Math.round(((t && t.tz) || 360) / 60);
    res
      .status(200)
      .type("text/plain")
      .send(
        `GET OPTION FROM: ${sn}\n` +
          `ATTLOGStamp=None\nOPERLOGStamp=9999\nATTPHOTOStamp=None\n` +
          `ErrorDelay=30\nDelay=10\nTransTimes=00:00;14:05\nTransInterval=1\n` +
          `TransFlag=TransData AttLog\tOpLog\n` +
          `TimeZone=${tzHours}\nRealtime=1\nEncrypt=None\n`,
      );
  });

  // ── Data upload: ATTLOG lines → broadcast() ────────────────────────────
  app.post("/iclock/cdata", rawText, async (req, res) => {
    const sn = req.query.SN;
    const table = (req.query.table || "").toUpperCase();
    const dev = await findDevice(sn);
    if (!dev) return res.status(200).send("OK");
    markOnline(dev, req);

    let count = 0;
    if (table === "ATTLOG" && typeof req.body === "string") {
      // one punch per line: PIN \t "YYYY-MM-DD HH:MM:SS" \t status \t verify ...
      for (const line of req.body.split("\n")) {
        const parts = line.trim().split("\t");
        if (parts.length < 2) continue;
        const pin = parts[0].trim();
        const time = parts[1].trim();
        const status = (parts[2] || "255").trim();
        if (!pin || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(time)) continue;

        const key = `${sn}|${pin}|${time}`;
        if (seen.has(key)) continue;
        remember(key);
        count++;

        broadcast({
          type: "attendance",
          source: "realtime",
          deviceId: dev.id,
          deviceName: dev.name,
          deviceIp: "ADMS",
          pin: String(pin),
          time,
          status: String(status),
          timestamp: Date.now(),
        });
      }
      if (count) console.log(`🟢 [ADMS/${dev.name}] ${count} punch(es) via push`);
    }
    res.status(200).send(`OK: ${count}`);
  });

  // ── Command poll: we have no commands for the device ───────────────────
  app.get("/iclock/getrequest", async (req, res) => {
    const dev = await findDevice(req.query.SN);
    if (dev) markOnline(dev, req);
    res.status(200).send("OK");
  });

  // ── Command results / misc uploads: just ack ───────────────────────────
  app.post("/iclock/devicecmd", rawText, (req, res) => res.status(200).send("OK"));
  app.get("/iclock/ping", (req, res) => res.status(200).send("OK"));

  return { invalidateSerialCache };
};
