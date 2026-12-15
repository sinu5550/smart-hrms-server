const express = require("express");
const { authenticateToken, requireRoles } = require("../middleware");

function createSettingsRouter(prisma) {
  const router = express.Router();

  // ==========================================
  // DESKTOP SUITE AUTO-UPDATE RELEASE CHECK (Public / No token required)
  // ==========================================
  // GET /api/settings/check-update?currentVersionCode=1
  router.get("/check-update", async (req, res, next) => {
    try {
      const currentCode = Number(req.query.currentVersionCode || 1);
      const latestRelease = await prisma.systemUpdateRelease.findFirst({
        orderBy: { versionCode: "desc" },
      });

      if (!latestRelease || latestRelease.versionCode <= currentCode) {
        return res.status(200).json({
          hasUpdate: false,
          currentVersionCode: currentCode,
          latestVersionCode: latestRelease?.versionCode || currentCode,
        });
      }

      return res.status(200).json({
        hasUpdate: true,
        currentVersionCode: currentCode,
        latestVersionCode: latestRelease.versionCode,
        versionName: latestRelease.versionName,
        patchZipUrl: latestRelease.patchZipUrl,
        fileSizeMb: latestRelease.fileSizeMb,
        releaseNotes: latestRelease.releaseNotes,
        isMandatory: latestRelease.isMandatory,
        releasedAt: latestRelease.releasedAt,
      });
    } catch (err) {
      next(err);
    }
  });

  router.use(authenticateToken);

  // GET /api/shifts
  router.get("/", async (req, res, next) => {
    try {
      const shifts = await prisma.officeSetting.findMany({
        where: { organizationId: req.user.organizationId },
        include: {
          _count: {
            select: { users: true },
          },
        },
        orderBy: { updatedAt: "asc" },
      });
      return res.status(200).json(shifts);
    } catch (err) {
      next(err);
    }
  });

  // GET /api/shifts/default
  router.get("/default", async (req, res, next) => {
    try {
      const shift = await prisma.officeSetting.findFirst({
        where: { organizationId: req.user.organizationId, isDefault: true },
      });
      if (!shift) {
        const fallback = await prisma.officeSetting.findFirst({
          where: { organizationId: req.user.organizationId },
        });
        return res.status(200).json(fallback);
      }
      return res.status(200).json(shift);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/shifts
  router.post("/", requireRoles("HR", "ADMIN"), async (req, res, next) => {
    try {
      const dto = req.body || {};
      const organizationId = req.user.organizationId;

      if (dto.isDefault) {
        await prisma.officeSetting.updateMany({
          where: { organizationId },
          data: { isDefault: false },
        });
      }

      const count = await prisma.officeSetting.count({ where: { organizationId } });
      const created = await prisma.officeSetting.create({
        data: {
          ...dto,
          gracePeriodMinutes: dto.gracePeriodMinutes !== undefined ? Number(dto.gracePeriodMinutes) : 30,
          overtimeThresholdMins: dto.overtimeThresholdMins !== undefined ? Number(dto.overtimeThresholdMins) : 30,
          extremeDelayMinutes: dto.extremeDelayMinutes !== undefined ? Math.max(1, Number(dto.extremeDelayMinutes) || 60) : 60,
          organizationId,
          isDefault: dto.isDefault ?? count === 0,
        },
      });

      return res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  // GET /api/shifts/shift or /api/settings/shift compatibility
  router.get("/shift", async (req, res, next) => {
    try {
      const shift = await prisma.officeSetting.findFirst({
        where: { organizationId: req.user.organizationId, isDefault: true },
      });
      if (!shift) {
        const fallback = await prisma.officeSetting.findFirst({
          where: { organizationId: req.user.organizationId },
        });
        return res.status(200).json(fallback);
      }
      return res.status(200).json(shift);
    } catch (err) {
      next(err);
    }
  });

  // PATCH /api/shifts/shift (Update default shift directly)
  router.patch("/shift", requireRoles("HR", "ADMIN"), async (req, res, next) => {
    try {
      const dto = req.body || {};
      const organizationId = req.user.organizationId;

      let targetShift = await prisma.officeSetting.findFirst({
        where: { organizationId, isDefault: true },
      });

      if (!targetShift) {
        targetShift = await prisma.officeSetting.findFirst({
          where: { organizationId },
        });
      }

      const updateData = { ...dto };
      if (dto.gracePeriodMinutes !== undefined) updateData.gracePeriodMinutes = Number(dto.gracePeriodMinutes);
      if (dto.overtimeThresholdMins !== undefined) updateData.overtimeThresholdMins = Number(dto.overtimeThresholdMins);
      if (dto.requireLateReason !== undefined) updateData.requireLateReason = Boolean(dto.requireLateReason);
      if (dto.lateReasonThresholdMins !== undefined) updateData.lateReasonThresholdMins = Number(dto.lateReasonThresholdMins);
      if (dto.extremeDelayMinutes !== undefined) updateData.extremeDelayMinutes = Math.max(1, Number(dto.extremeDelayMinutes) || 60);

      let result;
      if (targetShift) {
        result = await prisma.officeSetting.update({
          where: { id: targetShift.id },
          data: updateData,
        });
      } else {
        result = await prisma.officeSetting.create({
          data: {
            ...updateData,
            organizationId,
            isDefault: true,
          },
        });
      }

      return res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  // PATCH /api/shifts/:id
  router.patch("/:id", requireRoles("HR", "ADMIN"), async (req, res, next) => {
    try {
      const { id } = req.params;
      const dto = req.body || {};
      const organizationId = req.user.organizationId;

      if (dto.isDefault) {
        await prisma.officeSetting.updateMany({
          where: { organizationId },
          data: { isDefault: false },
        });
      }

      const updateData = { ...dto };
      if (dto.gracePeriodMinutes !== undefined) updateData.gracePeriodMinutes = Number(dto.gracePeriodMinutes);
      if (dto.overtimeThresholdMins !== undefined) updateData.overtimeThresholdMins = Number(dto.overtimeThresholdMins);
      if (dto.requireLateReason !== undefined) updateData.requireLateReason = Boolean(dto.requireLateReason);
      if (dto.lateReasonThresholdMins !== undefined) updateData.lateReasonThresholdMins = Number(dto.lateReasonThresholdMins);
      if (dto.extremeDelayMinutes !== undefined) updateData.extremeDelayMinutes = Math.max(1, Number(dto.extremeDelayMinutes) || 60);

      const updated = await prisma.officeSetting.update({
        where: { id },
        data: updateData,
      });

      return res.status(200).json(updated);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/shifts/bulk-overtime-threshold (Set global overtime threshold across all organization shifts)
  router.post("/bulk-overtime-threshold", requireRoles("HR", "ADMIN"), async (req, res, next) => {
    try {
      const { overtimeThresholdMins } = req.body || {};
      const organizationId = req.user.organizationId;

      const mins = Number(overtimeThresholdMins);
      if (isNaN(mins) || mins < 0) {
        return res.status(400).json({ message: "Invalid overtime threshold minutes." });
      }

      await prisma.officeSetting.updateMany({
        where: { organizationId },
        data: { overtimeThresholdMins: mins },
      });

      return res.status(200).json({
        success: true,
        overtimeThresholdMins: mins,
        message: `Overtime threshold buffer set to ${mins} minutes across all shifts successfully.`,
      });
    } catch (err) {
      next(err);
    }
  });

  // DELETE /api/shifts/:id
  router.delete("/:id", requireRoles("HR", "ADMIN"), async (req, res, next) => {
    try {
      const { id } = req.params;
      const organizationId = req.user.organizationId;

      const shift = await prisma.officeSetting.findFirst({ where: { id, organizationId } });
      if (!shift) return res.status(200).json({ message: "Not found or already deleted" });

      const deleted = await prisma.officeSetting.delete({ where: { id } });
      return res.status(200).json(deleted);
    } catch (err) {
      next(err);
    }
  });

  // ==========================================
  // DESKTOP SUITE AUTO-UPDATE RELEASE CHECK
  // ==========================================

  // GET /api/settings/check-update?currentVersionCode=1
  router.get("/check-update", async (req, res, next) => {
    try {
      const currentCode = Number(req.query.currentVersionCode || 1);
      const latestRelease = await prisma.systemUpdateRelease.findFirst({
        orderBy: { versionCode: "desc" },
      });

      if (!latestRelease || latestRelease.versionCode <= currentCode) {
        return res.status(200).json({
          hasUpdate: false,
          currentVersionCode: currentCode,
          latestVersionCode: latestRelease?.versionCode || currentCode,
        });
      }

      return res.status(200).json({
        hasUpdate: true,
        currentVersionCode: currentCode,
        latestVersionCode: latestRelease.versionCode,
        versionName: latestRelease.versionName,
        patchZipUrl: latestRelease.patchZipUrl,
        fileSizeMb: latestRelease.fileSizeMb,
        releaseNotes: latestRelease.releaseNotes,
        isMandatory: latestRelease.isMandatory,
        releasedAt: latestRelease.releasedAt,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = { createSettingsRouter };
