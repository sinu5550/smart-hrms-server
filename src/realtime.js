// Live change notifications over Server-Sent Events (plain HTTP, separate from the device WebSocket tunnel).
//
// Each logged-in browser tab keeps ONE open GET /api/realtime/stream connection. Nothing is polled:
// when data changes (e.g. payroll approved / reverted), the server writes a tiny event such as
//   event: change   data: {"topic":"payroll"}
// to every connection of that organization, and the page refetches that data once.
// A comment line is sent every 25s only to keep proxies from closing an idle connection.

const express = require("express");
const { authenticateToken } = require("./middleware");

const HEARTBEAT_MS = 25000;
const MAX_PER_USER = 10;

// organizationId -> Set<{ res, userId }>
const clients = new Map();

function publish(organizationId, topic, extra = {}) {
  const set = clients.get(String(organizationId || ""));
  if (!set || set.size === 0) return;
  const payload = `event: change\ndata: ${JSON.stringify({ topic, ...extra })}\n\n`;
  for (const c of set) {
    if (extra.userIds && !extra.userIds.includes(c.userId) && !c.isManager) continue;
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

function createRealtimeRouter() {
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
