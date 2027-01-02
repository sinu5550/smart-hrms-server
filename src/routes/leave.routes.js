const express = require("express");
const { Prisma } = require("@prisma/client");
const { authenticateToken, requireRoles } = require("../middleware");
const { publishOnChange } = require("../realtime");
const { runSameDayLeaveWarnings } = require("../notifications");

function createLeaveRouter(prisma) {
  const router = express.Router();
  router.use(publishOnChange("leave"));
  router.use(authenticateToken);

  // Helper to ensure default leave types exist for the organization
  async function ensureDefaultLeaveTypes(organizationId) {
    const existing = await prisma.leaveType.findMany({ where: { organizationId } });
    if (existing.length === 0) {
      const defaults = [
        { name: "CASUAL", daysAllowed: 10, isPaid: true },
        { name: "SICK", daysAllowed: 14, isPaid: true },
        { name: "ANNUAL", daysAllowed: 15, isPaid: true },
      ];
      for (const d of defaults) {
        await prisma.leaveType.create({
          data: {
            organizationId,
            name: d.name,
            daysAllowed: d.daysAllowed,
            isPaid: d.isPaid,
          },
        }).catch(() => {});
      }
    }
    return prisma.leaveType.findMany({ where: { organizationId } });
  }

  // Optional leave types from the official leave form that are created on first use
  const OPTIONAL_LEAVE_TYPES = {
    MATERNITY: { daysAllowed: 112, isPaid: true },
    PATERNITY: { daysAllowed: 5, isPaid: true },
    UNPAID: { daysAllowed: 0, isPaid: false },
  };

  async function resolveLeaveType(organizationId, leaveTypeName) {
    const types = await ensureDefaultLeaveTypes(organizationId);
    let matched = types.find((t) => t.name === leaveTypeName);
    if (!matched && OPTIONAL_LEAVE_TYPES[leaveTypeName]) {
      const def = OPTIONAL_LEAVE_TYPES[leaveTypeName];
      matched = await prisma.leaveType
        .create({ data: { organizationId, name: leaveTypeName, daysAllowed: def.daysAllowed, isPaid: def.isPaid } })
        .catch(() => null);
      if (!matched) {
        matched = await prisma.leaveType.findFirst({ where: { organizationId, name: leaveTypeName } });
      }
    }
    return matched || types[0] || null;
  }

  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const normalizeDateList = (list) =>
    Array.from(
      new Set(
        (Array.isArray(list) ? list : [])
          .map((d) => String(d || "").slice(0, 10))
          .filter((d) => DATE_RE.test(d) && !isNaN(new Date(d).getTime()))
      )
    ).sort();

  // Attach handover colleague details (handover_to_id has no FK relation, so resolve manually)
  async function attachHandoverUsers(requests, organizationId) {
    const ids = Array.from(new Set(requests.map((r) => r.handoverToId).filter(Boolean)));
    if (ids.length === 0) return requests.map((r) => ({ ...r, handoverTo: null }));
    const users = await prisma.user.findMany({
      where: { id: { in: ids }, organizationId },
      select: {
        id: true,
        fullName: true,
        employeeId: true,
        designation: { select: { name: true } },
      },
    });
    const map = new Map(users.map((u) => [u.id, u]));
    return requests.map((r) => ({ ...r, handoverTo: r.handoverToId ? map.get(r.handoverToId) || null : null }));
  }

  // GET /api/leave/handover-candidates
  // Work handover candidates for an applicant:
  // - Everyone: active colleagues of their OWN department
  // - Department Heads only: additionally the heads of ALL other departments
  async function getHandoverCandidates(organizationId, applicantId) {
    const me = await prisma.user.findUnique({ where: { id: applicantId }, select: { departmentId: true } });
    const headedCount = await prisma.department.count({ where: { organizationId, headUserId: applicantId } });
    const isApplicantHead = headedCount > 0;

    const select = {
      id: true,
      fullName: true,
      employeeId: true,
      avatarUrl: true,
      designation: { select: { name: true } },
      department: { select: { name: true } },
    };
    const activeFilter = { organizationId, isDeleted: false, id: { not: applicantId }, status: { notIn: ["RESIGNED", "TERMINATED"] } };

    const colleagues = me?.departmentId
      ? await prisma.user.findMany({ where: { ...activeFilter, departmentId: me.departmentId }, select })
      : [];
    colleagues.sort((a, b) =>
      (a.employeeId || "").localeCompare(b.employeeId || "", undefined, { numeric: true, sensitivity: "base" })
    );
    const result = colleagues.map((c) => ({ ...c, group: "DEPARTMENT", headOf: null }));

    if (isApplicantHead) {
      const depts = await prisma.department.findMany({
        where: { organizationId, headUserId: { not: null } },
        select: { name: true, headUserId: true },
        orderBy: { name: "asc" },
      });
      const headIds = Array.from(new Set(depts.map((d) => d.headUserId).filter((id) => id && id !== applicantId)));
      const heads = headIds.length
        ? await prisma.user.findMany({ where: { ...activeFilter, id: { in: headIds } }, select })
        : [];
      const already = new Set(result.map((r) => r.id));
      for (const h of heads) {
        const headOf = depts.filter((d) => d.headUserId === h.id).map((d) => d.name).join(", ");
        if (already.has(h.id)) {
          const existing = result.find((r) => r.id === h.id);
          if (existing) existing.headOf = headOf;
          continue;
        }
        result.push({ ...h, group: "DEPT_HEAD", headOf });
      }
    }
    return result;
  }

  // GET /api/leave/handover-candidates
  router.get("/handover-candidates", async (req, res, next) => {
    try {
      const list = await getHandoverCandidates(req.user.organizationId, req.user.userId);
      return res.status(200).json(list);
    } catch (err) {
      next(err);
    }
  });

  // GET /api/leave/balance?userId=<optional, managers only>
  // Live leave balance for the current year computed from leave types and approved/pending requests
  router.get("/balance", async (req, res, next) => {
    try {
      const organizationId = req.user.organizationId;
      const targetUserId = req.query.userId && req.query.userId !== req.user.userId ? String(req.query.userId) : req.user.userId;

      if (targetUserId !== req.user.userId) {
        const role = req.user.role;
        const allowed = ["OWNER", "ADMIN", "HR", "PLATFORM_ADMIN"].includes(role) || req.user.isOwner;
        if (!allowed) {
          const target = await prisma.user.findFirst({ where: { id: targetUserId, organizationId }, select: { departmentId: true } });
          const heads = target?.departmentId
            ? await prisma.department.findFirst({ where: { id: target.departmentId, organizationId, headUserId: req.user.userId } })
            : null;
          if (!heads) return res.status(403).json({ message: "Not allowed to view this balance." });
        }
      }

      const types = await ensureDefaultLeaveTypes(organizationId);
      const year = Number(new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" }).slice(0, 4));
      const yearStart = new Date(Date.UTC(year, 0, 1));
      const yearEnd = new Date(Date.UTC(year, 11, 31));

      const requests = await prisma.leaveRequest.findMany({
        where: {
          organizationId,
          userId: targetUserId,
          status: { in: ["APPROVED", "PENDING"] },
          startDate: { lte: yearEnd },
          endDate: { gte: yearStart },
        },
        select: { leaveTypeId: true, totalDays: true, status: true },
      });

      const balances = types.map((t) => {
        const used = requests
          .filter((r) => r.leaveTypeId === t.id && r.status === "APPROVED")
          .reduce((sum, r) => sum + Number(r.totalDays || 0), 0);
        const pending = requests
          .filter((r) => r.leaveTypeId === t.id && r.status === "PENDING")
          .reduce((sum, r) => sum + Number(r.totalDays || 0), 0);
        return {
          leaveTypeId: t.id,
          name: t.name,
          isPaid: t.isPaid,
          allowed: t.daysAllowed,
          used: Math.round(used * 100) / 100,
          pending: Math.round(pending * 100) / 100,
          remaining: Math.max(0, Math.round((t.daysAllowed - used) * 100) / 100),
        };
      });

      return res.status(200).json({ year, balances });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/leave/types
  router.get("/types", async (req, res, next) => {
    try {
      const types = await ensureDefaultLeaveTypes(req.user.organizationId);
      return res.status(200).json(types);
    } catch (err) {
      next(err);
    }
  });

  // GET /api/leave (Admin/HR/Owner sees all, Dept Head sees department, Employee sees own)
  router.get("/", async (req, res, next) => {
    try {
      const organizationId = req.user.organizationId;
      const callerUserId = req.user.userId;
      const userRole = req.user.role;

      const callerUser = await prisma.user.findUnique({
        where: { id: callerUserId },
        select: {
          role: true,
          email: true,
          permissions: true,
          department: { select: { name: true } },
          organization: { select: { ownerEmail: true } },
        },
      });

      const permissions = Array.isArray(callerUser?.permissions) ? callerUser.permissions : [];
      const isOwner = Boolean(
        userRole === "OWNER" ||
        userRole === "PLATFORM_ADMIN" ||
        callerUser?.role === "OWNER" ||
        (callerUser?.organization?.ownerEmail && callerUser?.email?.toLowerCase() === callerUser?.organization?.ownerEmail?.toLowerCase()) ||
        req.user.isOwner
      );
      const isAdminOrHr = Boolean(
        userRole === "ADMIN" ||
        userRole === "HR" ||
        callerUser?.role === "ADMIN" ||
        callerUser?.role === "HR" ||
        callerUser?.department?.name === "HR & Admin"
      );
      const hasLeavePerm = Boolean(
        permissions.includes("attendance.view") ||
        permissions.includes("attendance.manage") ||
        permissions.includes("employees.view")
      );

      const isManager = isOwner || isAdminOrHr || hasLeavePerm;

      // Check if user is head of any departments
      const headedDepts = await prisma.department.findMany({
        where: { organizationId, headUserId: callerUserId },
        select: { id: true },
      });
      const headedDeptIds = headedDepts.map((d) => d.id);
      const isDeptHead = headedDeptIds.length > 0;

      const isPortalRequest = req.query.portal === "true";

      let whereClause = {};
      if (isPortalRequest) {
        // If query is explicitly from employee portal:
        // - If dept head: see their own leaves + their headed department members' leaves
        // - If not dept head: ONLY see their own leaves
        if (isDeptHead) {
          whereClause = {
            organizationId,
            OR: [
              { userId: callerUserId },
              { user: { departmentId: { in: headedDeptIds } } },
            ],
          };
        } else {
          whereClause = { organizationId, userId: callerUserId };
        }
      } else if (isManager) {
        whereClause = { organizationId };
      } else if (isDeptHead) {
        // Dept Head sees their own leaves OR leaves of members in their department
        whereClause = {
          organizationId,
          OR: [
            { userId: callerUserId },
            { user: { departmentId: { in: headedDeptIds } } },
          ],
        };
      } else {
        whereClause = { organizationId, userId: callerUserId };
      }

      const requests = await prisma.leaveRequest.findMany({
        where: whereClause,
        orderBy: { createdAt: "desc" },
        include: {
          leaveType: { select: { id: true, name: true, isPaid: true } },
          user: {
            select: {
              id: true,
              fullName: true,
              employeeId: true,
              avatarUrl: true,
              email: true,
              phone: true,
              departmentId: true,
              department: { select: { id: true, name: true, headUserId: true } },
              designation: { select: { id: true, name: true } },
              branch: { select: { id: true, name: true } },
            },
          },
        },
      });

      return res.status(200).json(await attachHandoverUsers(requests, organizationId));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/leave (Apply for Leave)
  router.post("/", async (req, res, next) => {
    try {
      const {
        leaveTypeName,
        startDate,
        endDate,
        totalDays,
        reason,
        dateMode, // "SINGLE" | "RANGE" | "MULTIPLE" (optional, defaults to range behaviour)
        leaveDates, // ["YYYY-MM-DD", ...] for MULTIPLE
        handoverToId,
        handoverNote,
        contactDuringLeave,
      } = req.body || {};
      const organizationId = req.user.organizationId;
      const userId = req.user.userId;

      if (!reason || !String(reason).trim()) {
        return res.status(400).json({ message: "Reason for leave is required." });
      }
      // Limits keep the printed application on one A4 page (same limits as the portal form)
      if (String(reason).trim().length > 600) {
        return res.status(400).json({ message: "Reason is too long (maximum 600 characters)." });
      }
      if (handoverNote && String(handoverNote).trim().length > 300) {
        return res.status(400).json({ message: "Handover note is too long (maximum 300 characters)." });
      }
      if (contactDuringLeave && String(contactDuringLeave).trim().length > 100) {
        return res.status(400).json({ message: "Contact during leave is too long (maximum 100 characters)." });
      }

      const matchedType = await resolveLeaveType(organizationId, leaveTypeName);
      if (!matchedType) {
        return res.status(400).json({ message: "Invalid leave type." });
      }

      let start;
      let end;
      let days;
      let specificDates = null;

      if (dateMode === "MULTIPLE") {
        const dates = normalizeDateList(leaveDates);
        if (dates.length === 0) {
          return res.status(400).json({ message: "Please select at least one leave date." });
        }
        if (dates.length > 60) {
          return res.status(400).json({ message: "Too many dates selected in one application (max 60)." });
        }
        start = dates[0];
        end = dates[dates.length - 1];
        days = dates.length;
        // Only store the explicit list when the dates are not one continuous run
        const continuous =
          Math.round((new Date(end).getTime() - new Date(start).getTime()) / 86400000) + 1 === dates.length;
        specificDates = continuous ? null : dates;
      } else {
        if (!startDate) {
          return res.status(400).json({ message: "Leave date is required." });
        }
        start = String(startDate).slice(0, 10);
        end = dateMode === "SINGLE" ? start : String(endDate || startDate).slice(0, 10);
        if (!DATE_RE.test(start) || !DATE_RE.test(end)) {
          return res.status(400).json({ message: "Invalid leave date format." });
        }
        if (end < start) {
          return res.status(400).json({ message: "End date cannot be before start date." });
        }
        const diffDays = Math.round((new Date(end).getTime() - new Date(start).getTime()) / 86400000) + 1;
        days = Number(totalDays);
        if (!days || isNaN(days) || days <= 0) {
          days = diffDays > 0 ? diffDays : 1;
        } else if (leaveTypeName !== "SHORT_LEAVE" && diffDays > 0 && diffDays > days) {
          // Automatically sync inclusive day count for multi-day leaves (e.g. 11 Nov to 12 Nov = 2 Days)
          days = diffDays;
        }
      }

      // Optional work handover: only to an active colleague of the SAME department
      let validHandoverId = null;
      if (handoverToId) {
        const candidates = await getHandoverCandidates(organizationId, userId);
        const match = candidates.find((c) => c.id === String(handoverToId));
        if (!match) {
          return res.status(400).json({ message: "Handover person must be from your department (or a department head, for department heads)." });
        }
        validHandoverId = match.id;
      }

      const created = await prisma.leaveRequest.create({
        data: {
          organizationId,
          userId,
          leaveTypeId: matchedType.id,
          startDate: new Date(start),
          endDate: new Date(end),
          totalDays: days,
          reason: String(reason).trim(),
          status: "PENDING",
          leaveDates: specificDates || undefined,
          handoverToId: validHandoverId,
          handoverNote: handoverNote ? String(handoverNote).trim() || null : null,
          contactDuringLeave: contactDuringLeave ? String(contactDuringLeave).trim() || null : null,
        },
        include: {
          leaveType: true,
          user: {
            select: { id: true, fullName: true, employeeId: true },
          },
        },
      });

      // Applied on the leave day itself: warn the employee (notification only, the leave is not changed)
      runSameDayLeaveWarnings(prisma, created.id).catch((err) => console.warn("Same-day leave warning:", err.message));

      return res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  // PATCH /api/leave/:id/dept-head-status (Department Head approves or rejects)
  router.patch("/:id/dept-head-status", async (req, res, next) => {
    try {
      const { id } = req.params;
      const { deptHeadStatus, note } = req.body || {};
      const organizationId = req.user.organizationId;
      const callerUserId = req.user.userId;
      const isManager = req.user.role === "ADMIN" || req.user.role === "HR";

      const existing = await prisma.leaveRequest.findFirst({
        where: { id, organizationId },
        include: {
          user: { select: { id: true, departmentId: true } },
        },
      });

      if (!existing) {
        return res.status(404).json({ message: "Leave request not found." });
      }

      // Verify that caller is the Head of the employee's department (or Admin/HR)
      if (!isManager) {
        if (!existing.user?.departmentId) {
          return res.status(403).json({ message: "Employee does not belong to any department." });
        }
        const dept = await prisma.department.findFirst({
          where: { id: existing.user.departmentId, organizationId, headUserId: callerUserId },
        });
        if (!dept) {
          return res.status(403).json({ message: "Only the designated Department Head can review this leave." });
        }
      }

      const updated = await prisma.leaveRequest.update({
        where: { id },
        data: {
          deptHeadStatus: deptHeadStatus === "REJECTED" ? "REJECTED" : "APPROVED",
          deptHeadActionedAt: new Date(),
          deptHeadNote: note || null,
        },
        include: {
          leaveType: true,
          user: {
            select: { id: true, fullName: true, employeeId: true, department: { select: { name: true } } },
          },
        },
      });

      return res.status(200).json(updated);
    } catch (err) {
      next(err);
    }
  });

  // PATCH /api/leave/:id/status (Admin/HR/Owner directly approves or rejects)
  router.patch("/:id/status", async (req, res, next) => {
    try {
      const { id } = req.params;
      const { status, rejectionNote } = req.body || {};
      const organizationId = req.user.organizationId;
      const callerUserId = req.user.userId;
      const userRole = req.user.role;

      const callerUser = await prisma.user.findUnique({
        where: { id: callerUserId },
        select: {
          role: true,
          email: true,
          permissions: true,
          department: { select: { name: true } },
          organization: { select: { ownerEmail: true } },
        },
      });

      const permissions = Array.isArray(callerUser?.permissions) ? callerUser.permissions : [];
      const isOwner = Boolean(
        userRole === "OWNER" ||
        userRole === "PLATFORM_ADMIN" ||
        callerUser?.role === "OWNER" ||
        (callerUser?.organization?.ownerEmail && callerUser?.email?.toLowerCase() === callerUser?.organization?.ownerEmail?.toLowerCase()) ||
        req.user.isOwner
      );
      const isAdminOrHr = Boolean(
        userRole === "ADMIN" ||
        userRole === "HR" ||
        callerUser?.role === "ADMIN" ||
        callerUser?.role === "HR" ||
        callerUser?.department?.name === "HR & Admin"
      );
      const canManage = isOwner || isAdminOrHr || permissions.includes("attendance.manage");

      if (!canManage) {
        return res.status(403).json({ message: "Only HR, Admin or Owner can sanction leave applications." });
      }

      const existing = await prisma.leaveRequest.findFirst({
        where: { id, organizationId },
      });

      if (!existing) {
        return res.status(404).json({ message: "Leave request not found." });
      }

      const updated = await prisma.leaveRequest.update({
        where: { id },
        data: {
          status: status || "APPROVED",
          deptHeadStatus: "APPROVED", // Automatically cleared upon Admin/HR action
          rejectionNote: rejectionNote || null,
          actionedById: callerUserId,
        },
      });

      return res.status(200).json(updated);
    } catch (err) {
      next(err);
    }
  });

  // PATCH /api/leave/:id/grant-dates
  // HR / Admin / Owner chooses exactly which requested days are granted.
  //   body: { dates: ["YYYY-MM-DD", ...], note? }
  // - PENDING leave: approves it for the chosen days only.
  // - APPROVED leave: changes the granted days (days removed earlier can be granted again).
  // The choice is limited to the days the employee asked for (current days + days removed earlier).
  // Days not granted are kept in cancelled_dates with an audit line; nothing is deleted.
  router.patch("/:id/grant-dates", async (req, res, next) => {
    try {
      const { id } = req.params;
      const organizationId = req.user.organizationId;
      const callerUserId = req.user.userId;
      const userRole = req.user.role;
      const note = String(req.body?.note || "").trim().slice(0, 300);
      const chosen = normalizeDateList(req.body?.dates);

      const callerUser = await prisma.user.findUnique({
        where: { id: callerUserId },
        select: { role: true, email: true, permissions: true, department: { select: { name: true } }, organization: { select: { ownerEmail: true } } },
      });
      const perms = Array.isArray(callerUser?.permissions) ? callerUser.permissions : [];
      const canManage = Boolean(
        ["OWNER", "PLATFORM_ADMIN", "ADMIN", "HR"].includes(userRole) ||
          ["OWNER", "ADMIN", "HR"].includes(callerUser?.role) ||
          callerUser?.department?.name === "HR & Admin" ||
          (callerUser?.organization?.ownerEmail && callerUser?.email?.toLowerCase() === callerUser.organization.ownerEmail.toLowerCase()) ||
          req.user.isOwner ||
          perms.includes("attendance.manage")
      );
      if (!canManage) {
        return res.status(403).json({ message: "Only HR, Admin or Owner can choose granted leave days." });
      }

      const existing = await prisma.leaveRequest.findFirst({ where: { id, organizationId } });
      if (!existing) return res.status(404).json({ message: "Leave request not found." });
      if (!["PENDING", "APPROVED"].includes(existing.status)) {
        return res.status(400).json({ message: "Days can only be chosen for pending or approved leave." });
      }
      if (chosen.length === 0) {
        return res.status(400).json({ message: "Select at least one day to grant. To refuse the whole leave, use Reject or Cancel." });
      }

      // Days currently in the leave
      const startStr = existing.startDate.toISOString().slice(0, 10);
      const endStr = existing.endDate.toISOString().slice(0, 10);
      let currentDates = normalizeDateList(existing.leaveDates);
      if (currentDates.length === 0) {
        for (let d = new Date(`${startStr}T00:00:00Z`); d <= new Date(`${endStr}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
          currentDates.push(d.toISOString().slice(0, 10));
        }
      }
      // Everything the employee asked for = current days + days removed earlier
      const pool = normalizeDateList([...currentDates, ...normalizeDateList(existing.cancelledDates)]);
      if (chosen.some((d) => !pool.includes(d))) {
        return res.status(400).json({ message: "You can only grant days the employee applied for." });
      }

      const first = chosen[0];
      const last = chosen[chosen.length - 1];
      const continuous = Math.round((new Date(last).getTime() - new Date(first).getTime()) / 86400000) + 1 === chosen.length;
      // Keep the same day-weight per date (normally 1 day per date; short leave keeps its fraction)
      const perDate = Number(existing.totalDays || currentDates.length) / currentDates.length;
      const notGranted = pool.filter((d) => !chosen.includes(d));

      const stamp = new Date();
      const auditLine = `[GRANTED ${stamp.toISOString().slice(0, 10)}] ${chosen.length} of ${pool.length} day(s): ${chosen.join(", ")}${note ? ` — ${note}` : ""}`;
      const data = {
        startDate: new Date(`${first}T00:00:00Z`),
        endDate: new Date(`${last}T00:00:00Z`),
        leaveDates: continuous ? Prisma.DbNull : chosen,
        totalDays: Math.round(perDate * chosen.length * 100) / 100,
        cancelledDates: notGranted.length ? notGranted : Prisma.DbNull,
        cancelNote: existing.cancelNote ? `${existing.cancelNote}\n${auditLine}` : auditLine,
        status: "APPROVED",
        deptHeadStatus: "APPROVED",
        actionedById: callerUserId,
      };

      const updated = await prisma.leaveRequest.update({
        where: { id },
        data,
        include: {
          leaveType: true,
          user: { select: { id: true, fullName: true, employeeId: true, department: { select: { name: true } } } },
        },
      });

      return res.status(200).json({
        success: true,
        message: `${chosen.length} day(s) granted${notGranted.length ? `, ${notGranted.length} not granted` : ""}.`,
        request: updated,
      });
    } catch (err) {
      next(err);
    }
  });

  // PATCH /api/leave/:id/cancel
  // Cancel a leave after approval (e.g. employee came to office), fully or only specific dates.
  //   body: { cancelDates?: ["YYYY-MM-DD"], reason }   (no cancelDates = cancel the whole leave)
  // - HR / Admin / Owner (or attendance.manage) and the employee's Department Head can cancel APPROVED or PENDING leave.
  // - The employee can withdraw their own PENDING leave.
  // The record is never deleted: cancelled dates, who and why are kept for audit; balances update automatically.
  router.patch("/:id/cancel", async (req, res, next) => {
    try {
      const { id } = req.params;
      const organizationId = req.user.organizationId;
      const callerUserId = req.user.userId;
      const userRole = req.user.role;
      const reason = String(req.body?.reason || "").trim();
      const requestedDates = normalizeDateList(req.body?.cancelDates);

      const existing = await prisma.leaveRequest.findFirst({
        where: { id, organizationId },
        include: { user: { select: { id: true, departmentId: true } } },
      });
      if (!existing) return res.status(404).json({ message: "Leave request not found." });
      if (!["APPROVED", "PENDING"].includes(existing.status)) {
        return res.status(400).json({ message: "Only approved or pending leave can be cancelled." });
      }

      const callerUser = await prisma.user.findUnique({
        where: { id: callerUserId },
        select: { role: true, email: true, permissions: true, organization: { select: { ownerEmail: true } } },
      });
      const perms = Array.isArray(callerUser?.permissions) ? callerUser.permissions : [];
      const isManager = Boolean(
        ["OWNER", "PLATFORM_ADMIN", "ADMIN", "HR"].includes(userRole) ||
          ["OWNER", "ADMIN", "HR"].includes(callerUser?.role) ||
          (callerUser?.organization?.ownerEmail && callerUser?.email?.toLowerCase() === callerUser.organization.ownerEmail.toLowerCase()) ||
          perms.includes("attendance.manage")
      );
      let isDeptHead = false;
      if (!isManager && existing.user?.departmentId) {
        isDeptHead = Boolean(
          await prisma.department.findFirst({
            where: { id: existing.user.departmentId, organizationId, headUserId: callerUserId },
            select: { id: true },
          })
        );
      }
      const isOwnLeave = existing.userId === callerUserId;
      const canCancel = isManager || (isDeptHead && !isOwnLeave) || (isOwnLeave && existing.status === "PENDING");
      if (!canCancel) {
        return res.status(403).json({
          message: existing.status === "APPROVED"
            ? "Approved leave can only be cancelled by HR, Admin or your Department Head."
            : "You are not allowed to cancel this leave.",
        });
      }
      if (existing.status === "APPROVED" && !reason) {
        return res.status(400).json({ message: "Please write a reason for cancelling this approved leave." });
      }

      // All dates currently covered by this leave
      const startStr = existing.startDate.toISOString().slice(0, 10);
      const endStr = existing.endDate.toISOString().slice(0, 10);
      let currentDates = normalizeDateList(existing.leaveDates);
      if (currentDates.length === 0) {
        currentDates = [];
        for (let d = new Date(`${startStr}T00:00:00Z`); d <= new Date(`${endStr}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
          currentDates.push(d.toISOString().slice(0, 10));
        }
      }

      const isPartial = requestedDates.length > 0 && requestedDates.length < currentDates.length;
      if (requestedDates.some((d) => !currentDates.includes(d))) {
        return res.status(400).json({ message: "Selected dates must be within this leave." });
      }

      const previouslyCancelled = normalizeDateList(existing.cancelledDates);
      const stamp = new Date();
      const auditLine = `[${isPartial ? "PARTIAL CANCEL" : "CANCELLED"} ${stamp.toISOString().slice(0, 10)}] ${reason || "Withdrawn"}`;
      const cancelNote = existing.cancelNote ? `${existing.cancelNote}\n${auditLine}` : auditLine;

      let data;
      if (!isPartial) {
        data = {
          status: "CANCELLED",
          cancelledDates: normalizeDateList([...previouslyCancelled, ...currentDates]),
          cancelNote,
          cancelledById: callerUserId,
          cancelledAt: stamp,
        };
      } else {
        const remaining = currentDates.filter((d) => !requestedDates.includes(d));
        const first = remaining[0];
        const last = remaining[remaining.length - 1];
        const continuous =
          Math.round((new Date(last).getTime() - new Date(first).getTime()) / 86400000) + 1 === remaining.length;
        // Keep the same day-weight per date (normally 1 day per date)
        const perDate = Number(existing.totalDays || currentDates.length) / currentDates.length;
        data = {
          startDate: new Date(`${first}T00:00:00Z`),
          endDate: new Date(`${last}T00:00:00Z`),
          leaveDates: continuous ? null : remaining,
          totalDays: Math.round(perDate * remaining.length * 100) / 100,
          cancelledDates: normalizeDateList([...previouslyCancelled, ...requestedDates]),
          cancelNote,
          cancelledById: callerUserId,
          cancelledAt: stamp,
        };
        if (data.leaveDates === null) data.leaveDates = Prisma.DbNull;
      }

      const updated = await prisma.leaveRequest.update({
        where: { id },
        data,
        include: {
          leaveType: true,
          user: { select: { id: true, fullName: true, employeeId: true, department: { select: { name: true } } } },
        },
      });

      return res.status(200).json({
        success: true,
        message: isPartial
          ? `${requestedDates.length} day(s) cancelled. Remaining leave: ${updated.totalDays} day(s).`
          : "Leave cancelled.",
        request: updated,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = { createLeaveRouter };
