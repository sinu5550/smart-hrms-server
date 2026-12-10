// Live change notifications over Server-Sent Events (plain HTTP, separate from the device WebSocket tunnel).
//
// Each logged-in browser tab keeps ONE open GET /api/realtime/stream connection. Nothing is polled:
// when data changes (e.g. payroll approved / reverted), the server writes a tiny event such as
//   event: change   data: {"topic":"payroll"}
// to every connection of that organization, and the page refetches that data once.
// A comment line is sent every 25s only to keep proxies from closing an idle connection.
//
// Attendance written by devices / ISUP / QR is detected WITHOUT touching that code: while at least one
// tab is connected, the server asks the database every 3s for "last change time + row count" of the last
// two days' attendance (one tiny indexed query for all organizations). Only when it moved, the changed
// employees are looked up and one "attendance" event is pushed. With nobody connected it does nothing.

const express = require("express");
const { authenticateToken } = require("./middleware");

const HEARTBEAT_MS = 25000;
const MAX_PER_USER = 10;
const WATCH_MS = 3000;

// organizationId -> Set<{ res, userId }>
const clients = new Map();

function publish(organizationId, topic, extra = {}) {
  const set = clients.get(String(organizationId || ""));
  if (!set || set.size === 0) return;
  const payload = `event: change\ndata: ${JSON.stringify({ topic, ...extra })}\n\n`;
  for (const c of set) {
    try {
      c.res.write(payload);
    } catch {
      /* connection already closed; cleaned up on 'close' */
    }
  }
}

// Router middleware: after any successful POST / PUT / PATCH / DELETE, notify the organization once.
// The tab that made the change sends X-Client-Id so it can ignore its own echo (it already refreshed).
function publishOnChange(topic) {
  return (req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
    res.on("finish", () => {
      if (res.statusCode < 400 && req.user?.organizationId) {
        publish(req.user.organizationId, topic, { origin: String(req.headers["x-client-id"] || "") });
      }
    });
    next();
  };
}

// ---------- attendance watcher ----------
const lastSeen = new Map(); // organizationId -> { m: ms of max(updated_at), c: row count }
let watchTimer = null;
let watching = false;

async function watchTick(prisma) {
  if (watching || clients.size === 0) return;
  watching = true;
  try {
    const orgs = [...clients.keys()];
    const rows = await prisma.$queryRaw`
      SELECT organization_id::text AS org, max(updated_at) AS m, count(*)::int AS c
      FROM attendances
      WHERE organization_id = ANY(${orgs}::uuid[]) AND date >= CURRENT_DATE - 1
      GROUP BY organization_id`;
    for (const r of rows) {
      const m = r.m ? new Date(r.m).getTime() : 0;
      const prev = lastSeen.get(r.org);
      lastSeen.set(r.org, { m, c: r.c });
      if (!prev || (prev.m === m && prev.c === r.c)) continue; // first look = baseline only
      let users = [];
      if (m > prev.m) {
        const changed = await prisma.$queryRaw`
          SELECT DISTINCT user_id::text AS u FROM attendances
          WHERE organization_id = ${r.org}::uuid AND date >= CURRENT_DATE - 1 AND updated_at > ${new Date(prev.m)}`;
        users = changed.map((x) => x.u);
      }
      publish(r.org, "attendance", { users });
    }
    // forget organizations nobody is watching any more
    for (const org of lastSeen.keys()) if (!clients.has(org)) lastSeen.delete(org);
  } catch (err) {
    console.warn("Realtime attendance watcher:", err.message);
  } finally {
    watching = false;
  }
}

function startWatcher(prisma) {
  if (watchTimer || !prisma) return;
  watchTimer = setInterval(() => watchTick(prisma), WATCH_MS);
  if (watchTimer.unref) watchTimer.unref();
}

function createRealtimeRouter(prisma) {
  startWatcher(prisma);
  const router = express.Router();

  router.get("/stream", authenticateToken, (req, res) => {
    const organizationId = String(req.user.organizationId || "");
    const userId = String(req.user.userId || "");
    if (!organizationId) return res.status(400).end();

    let set = clients.get(organizationId);
    if (!set) {
      set = new Set();
      clients.set(organizationId, set);
    }
    // Protect the server from runaway tabs of one user
    const mine = [...set].filter((c) => c.userId === userId);
    if (mine.length >= MAX_PER_USER) {
      try {
        mine[0].res.end();
      } catch {
        /* ignore */
      }
      set.delete(mine[0]);
    }

    req.socket.setTimeout(0);
    req.socket.setKeepAlive(true);
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(`retry: 5000\n\n`);
    res.write(`event: ready\ndata: {}\n\n`);

    const client = { res, userId, isManager: ["PLATFORM_ADMIN", "OWNER", "ADMIN", "HR"].includes(req.user.role) };
    set.add(client);

    const heartbeat = setInterval(() => {
      try {
        res.write(`: ping\n\n`);
      } catch {
        /* ignore */
      }
    }, HEARTBEAT_MS);

    req.on("close", () => {
      clearInterval(heartbeat);
      set.delete(client);
      if (set.size === 0) clients.delete(organizationId);
    });
  });

  return router;
}

module.exports = { createRealtimeRouter, publish, publishOnChange };
