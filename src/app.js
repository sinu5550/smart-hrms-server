try { require("./embedded-env"); } catch (e) {}
require("dotenv").config();
const express = require("express");
const cors = require("cors");
const { prisma } = require("./prisma");

const { createAuthRouter } = require("./routes/auth.routes");
const { createAttendanceRouter } = require("./routes/attendance.routes");
const { createEmployeesRouter } = require("./routes/employees.routes");
const { createDepartmentsRouter } = require("./routes/departments.routes");
const { createDesignationsRouter } = require("./routes/designations.routes");
const { createOrganizationsRouter } = require("./routes/organizations.routes");
const { createRolesRouter } = require("./routes/roles.routes");
const { createSettingsRouter } = require("./routes/settings.routes");
const { createDevicesRouter } = require("./routes/devices.routes");
const { createCoreHrRouter } = require("./routes/core-hr.routes");
const { createPayrollRouter } = require("./routes/payroll.routes");
const { createRealtimeRouter } = require("./realtime");
const { createOutworkRouter } = require("./routes/outwork.routes");
const { createLoansRouter } = require("./routes/loans.routes");
const { createLeaveRouter } = require("./routes/leave.routes");
const { createNotificationsRouter } = require("./routes/notifications.routes");
const { startNotificationJobs } = require("./notifications");
const { setupDeviceTunnelServer } = require("./device-tunnel");
const { setupIsupServer } = require("./isup-gateway");

const app = express();

app.set("trust proxy", true);

// Configure CORS
const configuredOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean)
  : null;

const allowedOrigins = configuredOrigins && configuredOrigins.length > 0
  ? configuredOrigins
  : [
      "http://localhost:3000",
      "http://127.0.0.1:3000",
      "http://localhost:3001",
      "http://127.0.0.1:3001",
    ];

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (allowedOrigins.indexOf(origin) !== -1 || allowedOrigins.includes("*")) {
        return callback(null, true);
      }
      return callback(null, true);
    },
    credentials: true,
  })
);

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

// Health check routes
app.get("/", (_req, res) => {
  res.json({
    status: "ok",
    name: "Enterprise HRMS API",
    timestamp: new Date().toISOString(),
  });
});

app.get("/health", (_req, res) => {
  res.json({
    status: "healthy",
    timestamp: new Date().toISOString(),
  });
});

app.get("/api/health", (_req, res) => {
  res.json({
    status: "healthy",
    timestamp: new Date().toISOString(),
  });
});

// Client crash reports from the app's error page. Only written to the server log (no database).
// Sent as text/plain (navigator.sendBeacon), so it needs no CORS preflight.
const clientErrorHits = new Map();
app.post("/client-errors", express.text({ type: "*/*", limit: "16kb" }), (req, res) => {
  try {
    const ip = String(req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim();
    const now = Date.now();
    const hit = clientErrorHits.get(ip);
    if (hit && now - hit.start < 10 * 60 * 1000) {
      hit.count += 1;
      if (hit.count > 30) return res.status(204).end();
    } else {
      clientErrorHits.set(ip, { start: now, count: 1 });
      if (clientErrorHits.size > 5000) clientErrorHits.clear();
    }
    let body = req.body;
    if (typeof body === "string") {
      try { body = JSON.parse(body); } catch { body = { message: body }; }
    }
    const cut = (v, n) => (v == null ? undefined : String(v).slice(0, n));
    console.warn("[client-error]", JSON.stringify({
      at: new Date().toISOString(),
      ip,
      where: cut(body?.where, 40),
      name: cut(body?.name, 120),
      message: cut(body?.message, 1000),
      digest: cut(body?.digest, 80),
      url: cut(body?.url, 300),
      user: cut(body?.user, 160),
      ua: cut(req.headers["user-agent"], 300),
      stack: cut(body?.stack, 3000),
    }));
  } catch {}
  res.status(204).end();
});

// Additive schema guard: makes sure the new optional columns (users.work_mode,
// leave_requests.leave_dates / handover_* / contact_during_leave) exist before
// any API request uses them. It only ADDs missing columns; existing data is never touched.
const { ensureAdditiveSchema } = require("./schema-guard");
const schemaReady = ensureAdditiveSchema(prisma)
  .then((added) => {
    if (added.length) console.log("Schema guard added columns:", added.join(", "));
  })
  .catch((err) => console.error("Schema guard failed (no data changed):", err.message));

// Mount /api prefixed routes
const apiRouter = express.Router();

apiRouter.use(async (_req, _res, next) => {
  await schemaReady;
  next();
});

apiRouter.use("/auth", createAuthRouter(prisma));
apiRouter.use("/attendance", createAttendanceRouter(prisma));
apiRouter.use("/employees", createEmployeesRouter(prisma));
apiRouter.use("/payroll", createPayrollRouter(prisma));
apiRouter.use("/realtime", createRealtimeRouter(prisma));
apiRouter.use("/departments", createDepartmentsRouter(prisma));
apiRouter.use("/designations", createDesignationsRouter(prisma));
apiRouter.use("/organizations", createOrganizationsRouter(prisma));
apiRouter.use("/roles", createRolesRouter(prisma));
apiRouter.use("/shifts", createSettingsRouter(prisma));
apiRouter.use("/settings", createSettingsRouter(prisma));
apiRouter.use("/devices", createDevicesRouter(prisma));
apiRouter.use("/core-hr", createCoreHrRouter(prisma));
apiRouter.use("/outwork", createOutworkRouter(prisma));
apiRouter.use("/loans", createLoansRouter(prisma));
apiRouter.use("/leave", createLeaveRouter(prisma));
apiRouter.use("/notifications", createNotificationsRouter(prisma));

app.use("/api", apiRouter);

// Global Error Handler
app.use((err, _req, res, _next) => {
  console.error("Unhandled API Error:", err);
  const status = err.status || err.statusCode || 500;
  const message = err.message || "Internal server error";
  res.status(status).json({ message, error: process.env.NODE_ENV === "development" ? err : undefined });
});

module.exports = app;

if (require.main === module) {
  const port = process.env.PORT || 7000;
  const server = app.listen(port, () => {
    console.log(`Enterprise HRMS Backend (Node.js/Express) live on port ${port}`);
  });
  setupDeviceTunnelServer(server);
  // Push notifications: late warnings checked every 15 minutes (reads attendance, writes only notification tables)
  startNotificationJobs(prisma, schemaReady);
}

