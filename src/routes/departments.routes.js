const express = require("express");
const { recordShiftChange } = require("../shift-history");
const { authenticateToken, requireRoles } = require("../middleware");
const { publishOnChange } = require("../realtime");
const { loadOffDayContext, isOffDayOn, todayBdStr, dateOnlyUtc, toDateStr, orgWeekendList } = require("../offday-utils");

function createDepartmentsRouter(prisma) {
  const router = express.Router();
  router.use(publishOnChange("requests"));

  router.use(authenticateToken);

  // Helper to get active personnel status codes (statuses with count_in_attendance = true)
  async function getAttendanceCountStatusCodes(organizationId) {
    let attendanceCountStatusCodes = ["ACTIVE", "ON_PROBATION"];
    try {
      const statusConfigs = await prisma.$queryRawUnsafe(
        'SELECT code, count_in_attendance as "countInAttendance" FROM hrms.employment_status_configs WHERE organization_id = $1::uuid',
        organizationId
      );
      if (Array.isArray(statusConfigs) && statusConfigs.length > 0) {
        const eligible = statusConfigs.filter((s) => s.countInAttendance).map((s) => s.code);
        if (eligible.length > 0) {
          attendanceCountStatusCodes = eligible;
        }
      }
    } catch (e) {
      // Fallback to active and on probation
    }
    return attendanceCountStatusCodes;
  }

  // GET /api/departments
  router.get("/", async (req, res, next) => {
    try {
      const organizationId = req.user.organizationId;
      const activeStatusCodes = await getAttendanceCountStatusCodes(organizationId);

      const departments = await prisma.department.findMany({
        where: { organizationId },
        include: {
          headUser: {
            select: { id: true, fullName: true, employeeId: true, email: true, avatarUrl: true },
          },
          _count: {
            select: {
              users: {
                where: {
                  isDeleted: false,
                  status: { in: activeStatusCodes },
                },
              },
            },
          },
        },
        orderBy: { name: "asc" },
      });
      return res.status(200).json(departments);
    } catch (err) {
      next(err);
    }
  });

  // GET /api/departments/roster-shift-requests (Must be declared before /:id)
  // Returns roster shift change requests:
  // - Employee gets their own requests
  // - Department Head gets requests for their department
  // - Admin/HR/Owner/departments.manage gets all organization requests
  router.get("/roster-shift-requests", async (req, res, next) => {
    try {
      const organizationId = req.user.organizationId;
      const callerUserId = req.user.userId;
      const userRole = req.user.role;

      const callerUser = await prisma.user.findUnique({
        where: { id: callerUserId },
        select: { role: true, permissions: true },
      });
      const perms = Array.isArray(callerUser?.permissions) ? callerUser.permissions : [];
      const isManager =
        userRole === "OWNER" ||
        userRole === "ADMIN" ||
        userRole === "HR" ||
        userRole === "PLATFORM_ADMIN" ||
        req.user.isOwner ||
        callerUser?.role === "ADMIN" ||
        callerUser?.role === "HR" ||
        perms.includes("departments.manage");

      const headedDepts = await prisma.department.findMany({
        where: { organizationId, headUserId: callerUserId },
        select: { id: true },
      });
      const headedDeptIds = headedDepts.map((d) => d.id);
      const isDeptHead = headedDeptIds.length > 0;

      const isMineOnly = req.query.mine === "true" || req.query.personal === "true";

      let whereClause = { organizationId };

      if (isMineOnly) {
        whereClause.userId = callerUserId;
      } else if (isManager) {
        // Can filter by status if provided in query
      } else if (isDeptHead) {
        whereClause = {
          organizationId,
          user: { departmentId: { in: headedDeptIds } },
        };
      } else {
        whereClause = {
          organizationId,
          userId: callerUserId,
        };
      }

      if (req.query.status && req.query.status !== "ALL") {
        whereClause.status = req.query.status;
      }

      const requests = await prisma.rosterShiftRequest.findMany({
        where: whereClause,
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              employeeId: true,
              email: true,
              avatarUrl: true,
              departmentId: true,
              department: { select: { id: true, name: true, headUserId: true } },
              shift: { select: { id: true, shiftName: true, startTime: true, endTime: true } },
            },
          },
          targetShift: {
            select: { id: true, shiftName: true, startTime: true, endTime: true },
          },
        },
        orderBy: { createdAt: "desc" },
      });

      return res.status(200).json(requests);
    } catch (err) {
      next(err);
    }
  });

  // ==========================================
  // DAY-OFF REQUESTS (ROSTER EMPLOYEE -> DEPT HEAD)
  // ==========================================

  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const addDaysStr = (dateStr, days) => {
    const d = dateOnlyUtc(dateStr);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  };
  const isValidDateStr = (v) => typeof v === "string" && DATE_RE.test(v) && !Number.isNaN(dateOnlyUtc(v).getTime()) && toDateStr(dateOnlyUtc(v)) === v;

  async function getCallerScope(req) {
    const organizationId = req.user.organizationId;
    const callerUserId = req.user.userId;
    const userRole = req.user.role;
    const callerUser = await prisma.user.findUnique({
      where: { id: callerUserId },
      select: { role: true, permissions: true, email: true, organization: { select: { ownerEmail: true } } },
    });
    const perms = Array.isArray(callerUser?.permissions) ? callerUser.permissions : [];
    const isOrgOwnerEmail = Boolean(
      callerUser?.organization?.ownerEmail && callerUser?.email && callerUser.organization.ownerEmail.toLowerCase() === callerUser.email.toLowerCase()
    );
    const isManager =
      ["OWNER", "ADMIN", "HR", "PLATFORM_ADMIN"].includes(userRole) ||
      isOrgOwnerEmail ||
      callerUser?.role === "ADMIN" ||
      callerUser?.role === "HR" ||
      perms.includes("departments.manage");
    const headedDepts = await prisma.department.findMany({
      where: { organizationId, headUserId: callerUserId },
      select: { id: true },
    });
    return { isManager, headedDeptIds: headedDepts.map((d) => d.id) };
  }

  const dayOffInclude = {
    user: {
      select: {
        id: true,
        fullName: true,
        employeeId: true,
        avatarUrl: true,
        departmentId: true,
        rosterOffDays: true,
        department: { select: { id: true, name: true, headUserId: true } },
      },
    },
  };

  const serializeDayOff = (r) => ({
    ...r,
    offDate: toDateStr(r.offDate),
    workDate: r.workDate ? toDateStr(r.workDate) : null,
  });

  // GET /api/departments/dayoff-requests  (?mine=true, ?status=PENDING)
  // Employee: own | Dept Head: own departments | Admin/HR: whole organization
  router.get("/dayoff-requests", async (req, res, next) => {
    try {
      const organizationId = req.user.organizationId;
      const callerUserId = req.user.userId;
      const isMineOnly = req.query.mine === "true" || req.query.personal === "true";
      const where = { organizationId };

      if (isMineOnly) {
        where.userId = callerUserId;
      } else {
        const scope = await getCallerScope(req);
        if (!scope.isManager) {
          if (scope.headedDeptIds.length > 0) where.user = { departmentId: { in: scope.headedDeptIds } };
          else where.userId = callerUserId;
        }
      }
      if (req.query.status && req.query.status !== "ALL") where.status = String(req.query.status);

      const rows = await prisma.dayOffRequest.findMany({
        where,
        include: dayOffInclude,
        orderBy: [{ createdAt: "desc" }],
        take: 500,
      });
      return res.status(200).json(rows.map(serializeDayOff));
    } catch (err) {
      next(err);
    }
  });

  // POST /api/departments/dayoff-requests  { offDate, workDate?, reason }
  router.post("/dayoff-requests", async (req, res, next) => {
    try {
      const organizationId = req.user.organizationId;
      const callerUserId = req.user.userId;
      const offDate = String(req.body?.offDate || "").trim();
      const workDateRaw = String(req.body?.workDate || "").trim();
      const workDate = workDateRaw || null;
      const reason = String(req.body?.reason || "").trim();

      if (!isValidDateStr(offDate)) return res.status(400).json({ message: "Please select a valid day-off date." });
      if (workDate && !isValidDateStr(workDate)) return res.status(400).json({ message: "Please select a valid swap working date." });
      if (!reason) return res.status(400).json({ message: "Please write a reason for the day-off request." });

      const user = await prisma.user.findFirst({
        where: { id: callerUserId, organizationId },
        select: {
          id: true,
          departmentId: true,
          rosterOffDays: true,
          organization: { select: { hasRosterDuty: true, rosterDepartmentIds: true, weekendDays: true } },
        },
      });
      if (!user) return res.status(404).json({ message: "User not found." });

      const rosterDeptIds = Array.isArray(user.organization?.rosterDepartmentIds) ? user.organization.rosterDepartmentIds : [];
      const isRosterEmp = Boolean(user.organization?.hasRosterDuty && user.departmentId && rosterDeptIds.includes(user.departmentId));
      if (!isRosterEmp) {
        return res.status(403).json({ message: "Day-off requests are only available for roster employees." });
      }

      const today = todayBdStr();
      const maxDate = addDaysStr(today, 90);
      if (offDate < today) return res.status(400).json({ message: "Day-off date cannot be in the past." });
      if (offDate > maxDate) return res.status(400).json({ message: "Day-off can be requested up to 90 days ahead." });
      if (workDate) {
        if (workDate === offDate) return res.status(400).json({ message: "Swap working date must be different from the day-off date." });
        if (workDate < today) return res.status(400).json({ message: "Swap working date cannot be in the past." });
        if (workDate > maxDate) return res.status(400).json({ message: "Swap working date can be up to 90 days ahead." });
      }

      const orgWeekends = orgWeekendList(user.organization?.weekendDays);
      const rangeStart = workDate && workDate < offDate ? workDate : offDate;
      const rangeEnd = workDate && workDate > offDate ? workDate : offDate;
      const ctx = await loadOffDayContext(prisma, [user.id], rangeStart, rangeEnd);

      if (isOffDayOn(ctx, user.id, offDate, user.rosterOffDays, orgWeekends)) {
        return res.status(400).json({ message: "This date is already your day-off." });
      }
      if (workDate) {
        const isWeeklyOff = isOffDayOn(ctx, user.id, workDate, user.rosterOffDays, orgWeekends);
        if (!isWeeklyOff || ctx.dayOff.get(user.id)?.has(workDate)) {
          return res.status(400).json({ message: "Swap working date must be one of your regular weekly off-days." });
        }
      }

      const dateList = [dateOnlyUtc(offDate), ...(workDate ? [dateOnlyUtc(workDate)] : [])];
      const clash = await prisma.dayOffRequest.findFirst({
        where: {
          userId: user.id,
          status: { in: ["PENDING", "APPROVED"] },
          OR: [{ offDate: { in: dateList } }, { workDate: { in: dateList } }],
        },
        select: { id: true, status: true },
      });
      if (clash) {
        return res.status(400).json({ message: `You already have a ${clash.status.toLowerCase()} day-off request for this date.` });
      }

      const created = await prisma.dayOffRequest.create({
        data: {
          organizationId,
          userId: user.id,
          offDate: dateOnlyUtc(offDate),
          workDate: workDate ? dateOnlyUtc(workDate) : null,
          reason,
          status: "PENDING",
        },
        include: dayOffInclude,
      });
      return res.status(201).json(serializeDayOff(created));
    } catch (err) {
      next(err);
    }
  });

  // PATCH /api/departments/dayoff-requests/:id/action  { action: APPROVED | REJECTED | CANCELLED, actionNote? }
  // Dept Head of the employee's department or Admin/HR approve/reject PENDING requests.
  // Employee can cancel own PENDING request. Approved requests can be cancelled by Dept Head/Admin only for future dates.
  router.patch("/dayoff-requests/:id/action", async (req, res, next) => {
    try {
      const organizationId = req.user.organizationId;
      const callerUserId = req.user.userId;
      const raw = String(req.body?.action || "").toUpperCase();
      const action = raw === "ACCEPT" ? "APPROVED" : raw === "REJECT" ? "REJECTED" : raw === "CANCEL" ? "CANCELLED" : raw;
      const actionNote = String(req.body?.actionNote || "").trim() || null;
      if (!["APPROVED", "REJECTED", "CANCELLED"].includes(action)) {
        return res.status(400).json({ message: "Invalid action." });
      }

      const request = await prisma.dayOffRequest.findFirst({
        where: { id: req.params.id, organizationId },
        include: { user: { select: { id: true, departmentId: true, rosterOffDays: true } } },
      });
      if (!request) return res.status(404).json({ message: "Day-off request not found." });

      const scope = await getCallerScope(req);
      const isApprover = scope.isManager || (request.user?.departmentId && scope.headedDeptIds.includes(request.user.departmentId));
      const isOwnRequest = request.userId === callerUserId;
      const today = todayBdStr();
      const offDate = toDateStr(request.offDate);
      const workDate = request.workDate ? toDateStr(request.workDate) : null;

      if (action === "CANCELLED") {
        if (request.status === "PENDING") {
          if (!isOwnRequest && !isApprover) return res.status(403).json({ message: "You cannot cancel this request." });
        } else if (request.status === "APPROVED") {
          if (!isApprover) return res.status(403).json({ message: "Only the Department Head or HR can cancel an approved day-off." });
          if (offDate < today || (workDate && workDate < today)) {
            return res.status(400).json({ message: "Past day-off records cannot be cancelled." });
          }
        } else {
          return res.status(400).json({ message: "This request is already closed." });
        }
      } else {
        if (!isApprover) return res.status(403).json({ message: "Only the Department Head or HR can approve or reject this request." });
        if (isOwnRequest && !scope.isManager) return res.status(403).json({ message: "You cannot approve your own day-off request." });
        if (request.status !== "PENDING") return res.status(400).json({ message: "Only pending requests can be approved or rejected." });

        if (action === "APPROVED") {
          const dateList = [request.offDate, ...(request.workDate ? [request.workDate] : [])];
          const clash = await prisma.dayOffRequest.findFirst({
            where: {
              userId: request.userId,
              status: "APPROVED",
              id: { not: request.id },
              OR: [{ offDate: { in: dateList } }, { workDate: { in: dateList } }],
            },
            select: { id: true },
          });
          if (clash) return res.status(400).json({ message: "Another approved day-off already covers this date." });
        }
      }

      const updated = await prisma.dayOffRequest.update({
        where: { id: request.id },
        data: { status: action, actionedById: callerUserId, actionedAt: new Date(), actionNote },
        include: dayOffInclude,
      });
      const messages = {
        APPROVED: "Day-off approved. It will count as an off-day for that date.",
        REJECTED: "Day-off request rejected.",
        CANCELLED: "Day-off request cancelled.",
      };
      return res.status(200).json({ success: true, message: messages[action], request: serializeDayOff(updated) });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/departments/:id
  router.get("/:id", async (req, res, next) => {
    try {
      const isUUID = (val) =>
        typeof val === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val.trim());

      if (!isUUID(req.params.id)) {
        return res.status(404).json({ message: "Department not found." });
      }

      const activeStatusCodes = await getAttendanceCountStatusCodes(req.user.organizationId);

      const dept = await prisma.department.findFirst({
        where: { id: req.params.id, organizationId: req.user.organizationId },
        include: {
          headUser: {
            select: { id: true, fullName: true, employeeId: true, email: true, avatarUrl: true },
          },
          users: {
            where: { isDeleted: false },
            select: {
              id: true,
              fullName: true,
              employeeId: true,
              email: true,
              avatarUrl: true,
              role: true,
              status: true,
              rosterOffDays: true,
              designation: { select: { id: true, name: true } },
              shift: { select: { id: true, shiftName: true, startTime: true, endTime: true } },
            },
            orderBy: { fullName: "asc" },
          },
          _count: {
            select: {
              users: {
                where: {
                  isDeleted: false,
                  status: { in: activeStatusCodes },
                },
              },
            },
          },
        },
      });
      if (!dept) {
        return res.status(404).json({ message: "Department not found." });
      }
      return res.status(200).json(dept);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/departments
  router.post("/", requireRoles("HR", "ADMIN"), async (req, res, next) => {
    try {
      const dto = req.body || {};
      const organizationId = req.user.organizationId;
      const name = (dto.name || "").trim();
      const code = (dto.code || name.slice(0, 3)).trim().toUpperCase();

      if (!name) {
        return res.status(400).json({ message: "Department name is required." });
      }

      const existingName = await prisma.department.findFirst({
        where: { organizationId, name: { equals: name, mode: "insensitive" } },
      });
      if (existingName) {
        return res.status(409).json({ message: `Department "${name}" already exists.` });
      }

      const existingCode = await prisma.department.findFirst({
        where: { organizationId, code },
      });
      if (existingCode) {
        return res.status(409).json({ message: `Department code "${code}" already exists.` });
      }

      const activeStatusCodes = await getAttendanceCountStatusCodes(organizationId);
      const created = await prisma.department.create({
        data: { name, code, organizationId },
        include: {
          _count: {
            select: {
              users: {
                where: {
                  isDeleted: false,
                  status: { in: activeStatusCodes },
                },
              },
            },
          },
        },
      });

      return res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  // PATCH /api/departments/:id
  router.patch("/:id", requireRoles("HR", "ADMIN"), async (req, res, next) => {
    try {
      const { id } = req.params;
      const dto = req.body || {};
      const organizationId = req.user.organizationId;

      const dept = await prisma.department.findFirst({ where: { id, organizationId } });
      if (!dept) {
        return res.status(404).json({ message: "Department not found." });
      }

      const data = {};
      if (dto.name) {
        const name = dto.name.trim();
        const existing = await prisma.department.findFirst({
          where: { organizationId, name: { equals: name, mode: "insensitive" }, NOT: { id } },
        });
        if (existing) {
          return res.status(409).json({ message: `Department "${name}" already exists.` });
        }
        data.name = name;
      }

      if (dto.code) {
        const code = dto.code.trim().toUpperCase();
        const existing = await prisma.department.findFirst({
          where: { organizationId, code, NOT: { id } },
        });
        if (existing) {
          return res.status(409).json({ message: `Department code "${code}" already exists.` });
        }
        data.code = code;
      }

      if (dto.headUserId !== undefined) {
        data.headUserId = dto.headUserId ? dto.headUserId : null;
      }

      const activeStatusCodes = await getAttendanceCountStatusCodes(organizationId);
      const updated = await prisma.department.update({
        where: { id },
        data,
        include: {
          headUser: { select: { id: true, fullName: true, employeeId: true, email: true, avatarUrl: true } },
          _count: {
            select: {
              users: {
                where: {
                  isDeleted: false,
                  status: { in: activeStatusCodes },
                },
              },
            },
          },
        },
      });

      return res.status(200).json(updated);
    } catch (err) {
      next(err);
    }
  });

  // DELETE /api/departments/:id
  router.delete("/:id", requireRoles("HR", "ADMIN"), async (req, res, next) => {
    try {
      const { id } = req.params;
      const organizationId = req.user.organizationId;

      const dept = await prisma.department.findFirst({ where: { id, organizationId } });
      if (!dept) {
        return res.status(404).json({ message: "Department not found." });
      }

      await prisma.user.updateMany({
        where: { departmentId: id, organizationId },
        data: { departmentId: null },
      });

      const deleted = await prisma.department.delete({ where: { id } });
      return res.status(200).json(deleted);
    } catch (err) {
      next(err);
    }
  });

  // PATCH /api/departments/:id/employee-shift
  // Allows Admin, HR or Department Head to assign/change an employee's shift within permitted roster department
  router.patch("/:id/employee-shift", async (req, res, next) => {
    try {
      const { id } = req.params;
      const { employeeUserId, shiftId } = req.body || {};
      const organizationId = req.user.organizationId;
      const callerUserId = req.user.userId;
      const userRole = req.user.role;

      const dept = await prisma.department.findFirst({ where: { id, organizationId } });
      if (!dept) {
        return res.status(404).json({ message: "Department not found." });
      }

      // Check permission: Must be ADMIN, HR, or Head of this Department
      const isDeptHead = dept.headUserId === callerUserId;
      const isManager = userRole === "OWNER" || userRole === "ADMIN" || userRole === "HR" || userRole === "PLATFORM_ADMIN" || req.user.isOwner;
      if (!isDeptHead && !isManager) {
        return res.status(403).json({ message: "Only Department Head, HR or Admin can assign employee shifts." });
      }

      const emp = await prisma.user.findFirst({
        where: { id: employeeUserId, organizationId, departmentId: id },
      });
      if (!emp) {
        return res.status(404).json({ message: "Employee not found in this department." });
      }

      if (shiftId) {
        const targetShift = await prisma.officeSetting.findFirst({
          where: { id: shiftId, organizationId },
        });
        if (!targetShift) {
          return res.status(400).json({ message: "Selected shift schedule not found." });
        }
      }

      const updated = await prisma.user.update({
        where: { id: employeeUserId },
        data: {
          shiftId: shiftId || null,
        },
        select: {
          id: true,
          fullName: true,
          employeeId: true,
          shiftId: true,
          shift: {
            select: { id: true, shiftName: true, startTime: true, endTime: true },
          },
        },
      });

      // Keep the shift history (reports use the shift of each date)
      if ((shiftId || null) !== (emp.shiftId || null)) {
        await recordShiftChange(prisma, {
          organizationId,
          userId: employeeUserId,
          oldShiftId: emp.shiftId,
          newShiftId: shiftId || null,
          source: "DEPT_ASSIGN",
          createdById: callerUserId,
        });
      }

      return res.status(200).json({ success: true, employee: updated });
    } catch (err) {
      next(err);
    }
  });

  // PATCH /api/departments/:id/employee-roster-offdays
  // Allows Admin, HR or Department Head to configure specific weekly off-days for an employee in this department
  router.patch("/:id/employee-roster-offdays", async (req, res, next) => {
    try {
      const { id } = req.params;
      const { employeeUserId, rosterOffDays } = req.body || {};
      const organizationId = req.user.organizationId;
      const callerUserId = req.user.userId;
      const userRole = req.user.role;

      const dept = await prisma.department.findFirst({ where: { id, organizationId } });
      if (!dept) {
        return res.status(404).json({ message: "Department not found." });
      }

      // Check permission: Must be ADMIN, HR, or Head of this Department
      const isDeptHead = dept.headUserId === callerUserId;
      const isManager = userRole === "OWNER" || userRole === "ADMIN" || userRole === "HR" || userRole === "PLATFORM_ADMIN" || req.user.isOwner;
      if (!isDeptHead && !isManager) {
        return res.status(403).json({ message: "Only Department Head, HR or Admin can assign roster off-days." });
      }

      const emp = await prisma.user.findFirst({
        where: { id: employeeUserId, organizationId, departmentId: id },
      });
      if (!emp) {
        return res.status(404).json({ message: "Employee not found in this department." });
      }

      const newOffDays = Array.isArray(rosterOffDays) ? rosterOffDays.map((d) => String(d)) : [];
      const oldOffDays = Array.isArray(emp.rosterOffDays) ? emp.rosterOffDays : [];
      const sameDays =
        newOffDays.length === oldOffDays.length && newOffDays.every((d) => oldOffDays.includes(d));

      // Date-wise history: new off-days apply from today; earlier dates keep the old off-days
      const today = todayBdStr();
      const updated = await prisma.$transaction(async (tx) => {
        if (!sameDays) {
          const historyCount = await tx.rosterOffDayHistory.count({ where: { userId: emp.id } });
          if (historyCount === 0) {
            await tx.rosterOffDayHistory.create({
              data: {
                organizationId,
                userId: emp.id,
                offDays: oldOffDays,
                effectiveFrom: dateOnlyUtc("2000-01-01"),
                changedById: callerUserId,
                note: "Off-days before first recorded change",
              },
            });
          }
          await tx.rosterOffDayHistory.create({
            data: {
              organizationId,
              userId: emp.id,
              offDays: newOffDays,
              effectiveFrom: dateOnlyUtc(today),
              changedById: callerUserId,
            },
          });
        }
        return tx.user.update({
          where: { id: employeeUserId },
          data: { rosterOffDays: newOffDays },
          select: { id: true, fullName: true, employeeId: true, rosterOffDays: true },
        });
      });

      return res.status(200).json({ success: true, employee: updated });
    } catch (err) {
      next(err);
    }
  });

  // ==========================================
  // ROSTER SHIFT CHANGE REQUESTS (EMPLOYEE & DEPT HEAD)
  // ==========================================

  // POST /api/departments/roster-shift-requests
  // Allows an employee (specifically Roster employees) to submit a shift change request for next day / upcoming date
  router.post("/roster-shift-requests", async (req, res, next) => {
    try {
      const organizationId = req.user.organizationId;
      const callerUserId = req.user.userId;
      const { targetShiftId, effectiveDate, reason } = req.body || {};
      const requestType = req.body?.requestType === "EMERGENCY" ? "EMERGENCY" : "REGULAR";
      if (requestType === "EMERGENCY" && !/^\d{4}-\d{2}-\d{2}$/.test(String(effectiveDate || ""))) {
        return res.status(400).json({ message: "Please select the date for the emergency shift change." });
      }

      if (!targetShiftId) {
        return res.status(400).json({ message: "Please select the target shift you wish to switch to." });
      }

      // Check if user is a roster employee
      const user = await prisma.user.findFirst({
        where: { id: callerUserId, organizationId },
        include: {
          department: true,
          organization: { select: { hasRosterDuty: true, rosterDepartmentIds: true } },
        },
      });

      if (!user) {
        return res.status(404).json({ message: "User not found." });
      }

      const orgHasRoster = Boolean(user.organization?.hasRosterDuty);
      const rosterDeptIds = Array.isArray(user.organization?.rosterDepartmentIds) ? user.organization.rosterDepartmentIds : [];
      const isRosterEmp = orgHasRoster && user.departmentId && rosterDeptIds.includes(user.departmentId);

      if (!isRosterEmp) {
        return res.status(403).json({ message: "Roster shift change applications are only available for designated roster employees." });
      }

      const shiftExists = await prisma.officeSetting.findFirst({
        where: { id: targetShiftId, organizationId },
      });
      if (!shiftExists) {
        return res.status(400).json({ message: "Selected shift not found." });
      }

      // Default to tomorrow's date if not specified
      let effDate = new Date();
      effDate.setDate(effDate.getDate() + 1);
      if (effectiveDate) {
        effDate = new Date(effectiveDate);
      }
      const effUtc = new Date(Date.UTC(effDate.getUTCFullYear(), effDate.getUTCMonth(), effDate.getUTCDate()));

      if (requestType === "EMERGENCY") {
        const existing = await prisma.rosterShiftRequest.findFirst({
          where: { userId: callerUserId, requestType: "EMERGENCY", effectiveDate: effUtc, status: { in: ["PENDING", "APPROVED"] } },
          select: { id: true },
        });
        if (existing) {
          return res.status(400).json({ message: "You already have an emergency shift change request for this date." });
        }
      }

      const created = await prisma.rosterShiftRequest.create({
        data: {
          organizationId,
          userId: callerUserId,
          targetShiftId,
          effectiveDate: effUtc,
          requestType,
          reason: (reason || "").trim() || "Shift change requested by employee",
          status: "PENDING",
        },
        include: {
          targetShift: { select: { id: true, shiftName: true, startTime: true, endTime: true } },
        },
      });

      return res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  // PATCH /api/departments/roster-shift-requests/:id/action
  // Allows Department Head (or Admin/HR) to Accept or Reject
  // If Accepted: Automatically updates user's shiftId to targetShiftId!
  router.patch("/roster-shift-requests/:id/action", async (req, res, next) => {
    try {
      const { id } = req.params;
      const { action, actionNote } = req.body || {}; // action: "APPROVED" | "REJECTED"
      const organizationId = req.user.organizationId;
      const callerUserId = req.user.userId;
      const userRole = req.user.role;

      const callerUser = await prisma.user.findUnique({
        where: { id: callerUserId },
        select: { role: true, permissions: true },
      });
      const perms = Array.isArray(callerUser?.permissions) ? callerUser.permissions : [];
      const isManager =
        userRole === "OWNER" ||
        userRole === "ADMIN" ||
        userRole === "HR" ||
        userRole === "PLATFORM_ADMIN" ||
        req.user.isOwner ||
        callerUser?.role === "ADMIN" ||
        callerUser?.role === "HR" ||
        perms.includes("departments.manage");

      const request = await prisma.rosterShiftRequest.findFirst({
        where: { id, organizationId },
        include: {
          user: { select: { id: true, departmentId: true, fullName: true, employeeId: true } },
          targetShift: true,
        },
      });

      if (!request) {
        return res.status(404).json({ message: "Roster shift change request not found." });
      }

      // Check permission: Must be Department Head of that employee's department or Admin/HR
      if (!isManager) {
        if (!request.user?.departmentId) {
          return res.status(403).json({ message: "Employee has no assigned department." });
        }
        const dept = await prisma.department.findFirst({
          where: { id: request.user.departmentId, organizationId, headUserId: callerUserId },
        });
        if (!dept) {
          return res.status(403).json({ message: "Only the designated Department Head can accept or reject this request." });
        }
      }

      const newStatus = action === "APPROVED" || action === "ACCEPT" ? "APPROVED" : "REJECTED";

      const isEmergency = request.requestType === "EMERGENCY";

      // If approved, automatically update the employee's shift in User table!
      // Emergency change: only that one date uses the new shift (resolved from the request itself),
      // so the employee's regular shift and shift history stay untouched.
      if (newStatus === "APPROVED" && !isEmergency) {
        const before = await prisma.user.findUnique({ where: { id: request.userId }, select: { shiftId: true } });
        await prisma.user.update({
          where: { id: request.userId },
          data: {
            shiftId: request.targetShiftId,
          },
        });
        // Shift history: the new shift applies from the requested effective date
        await recordShiftChange(prisma, {
          organizationId,
          userId: request.userId,
          oldShiftId: before?.shiftId,
          newShiftId: request.targetShiftId,
          effectiveFrom: request.effectiveDate,
          source: "ROSTER_REQUEST",
          sourceRef: request.id,
          createdById: callerUserId,
        });
      }

      const updated = await prisma.rosterShiftRequest.update({
        where: { id },
        data: {
          status: newStatus,
          actionedById: callerUserId,
          actionedAt: new Date(),
          actionNote: actionNote || null,
        },
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              employeeId: true,
              shift: { select: { id: true, shiftName: true, startTime: true, endTime: true } },
            },
          },
          targetShift: {
            select: { id: true, shiftName: true, startTime: true, endTime: true },
          },
        },
      });

      return res.status(200).json({
        success: true,
        message:
          newStatus !== "APPROVED"
            ? "Roster shift request rejected."
            : isEmergency
            ? "Emergency shift change approved for that date only."
            : "Roster shift request approved and employee shift updated successfully.",
        request: updated,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = { createDepartmentsRouter };
