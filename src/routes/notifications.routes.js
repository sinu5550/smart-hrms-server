const express = require("express");
const { authenticateToken, requirePermissions } = require("../middleware");
const {
  getOrgSettings,
  saveOrgSettings,
  getVapidKeys,
  saveSubscription,
  removeSubscription,
  countDevices,
  sendToUser,
  testMessage,
  basePayload,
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
      const devices = await sendToUser(prisma, req.user.userId, basePayload(testMessage(lang), { tag: `test-${Date.now()}` }));
      if (!devices) {
        return res.status(400).json({
          message: "No device with notifications turned on. Open the installed app on your phone and allow notifications first.",
        });
      }
      res.json({ success: true, devices });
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
