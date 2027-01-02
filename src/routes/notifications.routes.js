const express = require("express");
const { authenticateToken, requirePermissions } = require("../middleware");
const {
  getOrgSettings,
  saveOrgSettings,
  getVapidKeys,
  saveSubscription,
  removeSubscription,
  countDevices,
  testMessage,
  basePayload,
  listInbox,
  markInboxRead,
  sendOnce,
  sendLateWarningsNow,
  sendSameDayLeaveNow,
  deliverPendingToDevice,
} = require("../notifications");

function createNotificationsRouter(prisma) {
  const router = express.Router();
  router.use(authenticateToken);

  // GET /api/notifications/vapid-public-key: key the browser needs to subscribe
  router.get("/vapid-public-key", async (_req, res, next) => {
    try {
      const { publicKey } = await getVapidKeys(prisma);
      res.json({ publicKey });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/notifications/status: is push on for my devices + org master switch
  router.get("/status", async (req, res, next) => {
    try {
      const settings = req.user.organizationId ? await getOrgSettings(prisma, req.user.organizationId) : null;
      res.json({ devices: await countDevices(prisma, req.user.userId), enabled: settings ? settings.enabled : false });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/notifications/inbox: my notifications (newest first) + unread count
  router.get("/inbox", async (req, res, next) => {
    try {
      res.json(await listInbox(prisma, req.user.userId, req.query.limit));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/notifications/inbox/read { id? }: mark one (or all) as read
  router.post("/inbox/read", async (req, res, next) => {
    try {
      const id = req.body?.id;
      if (id && !/^[0-9a-f-]{36}$/i.test(String(id))) return res.status(400).json({ message: "Invalid id." });
      await markInboxRead(prisma, req.user.userId, id || null);
      res.json({ success: true });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/notifications/subscribe { subscription }
  router.post("/subscribe", async (req, res, next) => {
    try {
      await saveSubscription(prisma, {
        organizationId: req.user.organizationId,
        userId: req.user.userId,
        subscription: req.body?.subscription,
        userAgent: req.headers["user-agent"],
      });
      res.json({ success: true });
      // Unread warnings sent before this device allowed push arrive now (in the background)
      deliverPendingToDevice(prisma, req.user.userId, req.body.subscription);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/notifications/unsubscribe { endpoint }
  router.post("/unsubscribe", async (req, res, next) => {
    try {
      await removeSubscription(prisma, { userId: req.user.userId, endpoint: req.body?.endpoint });
      res.json({ success: true });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/notifications/test: sends a test notification to my own devices
  router.post("/test", async (req, res, next) => {
    try {
      const settings = await getOrgSettings(prisma, req.user.organizationId);
      const lang = req.body?.language === "bn" || req.body?.language === "en" ? req.body.language : settings.language;
      const stamp = Date.now();
      // Also saved in the in-app notification list
      const devices = await sendOnce(prisma, {
        organizationId: req.user.organizationId,
        userId: req.user.userId,
        kind: "TEST",
        refKey: String(stamp),
        payload: basePayload(testMessage(lang), { tag: `test-${stamp}` }),
      });
      if (!devices) {
        return res.status(400).json({
          message: "Test added to your notification list, but no device has push turned on. Open the installed app on your phone and allow notifications.",
        });
      }
      res.json({ success: true, devices });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/notifications/late-warnings/send-now (admin): warn everyone already over the limit this month
  router.post("/late-warnings/send-now", requirePermissions(prisma, "organization.settings"), async (req, res, next) => {
    try {
      res.json(await sendLateWarningsNow(prisma, req.user.organizationId));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/notifications/same-day-leave/send-now (admin): warn pending same-day leave applications now
  router.post("/same-day-leave/send-now", requirePermissions(prisma, "organization.settings"), async (req, res, next) => {
    try {
      res.json(await sendSameDayLeaveNow(prisma, req.user.organizationId));
    } catch (err) {
      next(err);
    }
  });

  // GET /api/notifications/settings (admin)
  router.get("/settings", requirePermissions(prisma, "organization.settings"), async (req, res, next) => {
    try {
      res.json(await getOrgSettings(prisma, req.user.organizationId));
    } catch (err) {
      next(err);
    }
  });

  // PATCH /api/notifications/settings (admin)
  router.patch("/settings", requirePermissions(prisma, "organization.settings"), async (req, res, next) => {
    try {
      const current = await getOrgSettings(prisma, req.user.organizationId);
      const body = req.body || {};
      const next_ = {
        ...current,
        ...body,
        lateWarning: { ...current.lateWarning, ...(body.lateWarning || {}) },
      };
      res.json(await saveOrgSettings(prisma, req.user.organizationId, next_));
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = { createNotificationsRouter };
