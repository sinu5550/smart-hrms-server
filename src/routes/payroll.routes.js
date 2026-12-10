const express = require("express");
const { authenticateToken } = require("../middleware");
const { publishOnChange } = require("../realtime");
const {
  mergeSettings,
  monthBounds,
  payrollStatusCodes,
  collectAttendance,
  structureForMonth,
  computeSlip,
  r2,
  num,
} = require("../payroll/engine");

const MANAGER_ROLES = ["PLATFORM_ADMIN", "OWNER", "ADMIN", "HR"];
const ADJ_CATEGORIES = [
  "ADVANCE",
  "ARREAR",
  "INCOME_TAX",
  "TIFFIN",
  "OT_HOLIDAY",
  "ATTENDANCE_BONUS",
  "FESTIVAL_BONUS",
  "TA_DA",
  "OTHER_ALLOWANCE",
  "OTHER_DEDUCTION",
];

function createPayrollRouter(prisma) {
  const router = express.Router();
  router.use(authenticateToken);
  // Every successful change pushes one "payroll" event so open admin / employee screens refresh once
  router.use(publishOnChange("payroll"));

  // ---------- Access ----------
  // Admin / Owner / HR always; other users need the matching permission (payroll.view / payroll.manage / payroll.approve)
  async function callerPerms(req) {
    if (req._payrollPerms) return req._payrollPerms;
    const u = await prisma.user.findUnique({
      where: { id: req.user.userId },
      select: { permissions: true, email: true, customRole: { select: { permissions: true } }, organization: { select: { ownerEmail: true } } },
    });
    const isOwner = Boolean(u?.organization?.ownerEmail && u?.email && u.organization.ownerEmail.toLowerCase() === u.email.toLowerCase());
    const perms = new Set([
      ...(Array.isArray(u?.permissions) ? u.permissions : []),
      ...(Array.isArray(u?.customRole?.permissions) ? u.customRole.permissions : []),
    ]);
    req._payrollPerms = { isManager: MANAGER_ROLES.includes(req.user.role) || isOwner, perms };
    return req._payrollPerms;
  }
  const need = (level) => async (req, res, next) => {
    try {
      const { isManager, perms } = await callerPerms(req);
      const ok =
        isManager ||
        perms.has(`payroll.${level}`) ||
        (level === "view" && (perms.has("payroll.manage") || perms.has("payroll.approve")));
      if (!ok) return res.status(403).json({ message: "You do not have payroll permission for this action." });
      next();
    } catch (err) {
      next(err);
    }
  };

  const loadSettings = async (organizationId) => {
    const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { payrollSettings: true } });
    return mergeSettings(org?.payrollSettings);
  };
  const parsePeriod = (year, month) => {
    const y = Number(year);
    const m = Number(month);
    if (!Number.isInteger(y) || y < 2000 || y > 2100 || !Number.isInteger(m) || m < 1 || m > 12) return null;
    return { year: y, month: m };
  };
  const ownerEmailOf = async (organizationId) =>
    ((await prisma.organization.findUnique({ where: { id: organizationId }, select: { ownerEmail: true } }))?.ownerEmail || "").toLowerCase();

  // ---------- Settings ----------
  router.get("/settings", need("view"), async (req, res, next) => {
    try {
      return res.json(await loadSettings(req.user.organizationId));
    } catch (err) {
      next(err);
    }
  });

  router.put("/settings", need("manage"), async (req, res, next) => {
    try {
      const b = req.body || {};
      const pick = (v, allowed, d) => (allowed.includes(v) ? v : d);
      const current = await loadSettings(req.user.organizationId);
      const clampN = (v, min, max, d) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
      };
      const split = b.salarySplit || current.salarySplit;
      const next = {
        lateExtraGraceMins: clampN(b.lateExtraGraceMins, 0, 240, current.lateExtraGraceMins),
        lateDaysPerDeduction: Math.round(clampN(b.lateDaysPerDeduction, 0, 31, current.lateDaysPerDeduction)),
        lateDeductionBase: pick(b.lateDeductionBase, ["BASIC", "GROSS"], current.lateDeductionBase),
        absentDeductionBase: pick(b.absentDeductionBase, ["BASIC", "GROSS"], current.absentDeductionBase),
        existingEmployeeDivisor: pick(b.existingEmployeeDivisor, ["WORKING_DAYS", "CALENDAR_DAYS", "FIXED_30"], current.existingEmployeeDivisor),
        newJoinerDivisor: pick(b.newJoinerDivisor, ["WORKING_DAYS", "CALENDAR_DAYS"], current.newJoinerDivisor),
        deductUnpaidLeave: b.deductUnpaidLeave != null ? Boolean(b.deductUnpaidLeave) : current.deductUnpaidLeave,
        overtimeEnabled: b.overtimeEnabled != null ? Boolean(b.overtimeEnabled) : current.overtimeEnabled,
        overtimeRequiresApproval: b.overtimeRequiresApproval != null ? Boolean(b.overtimeRequiresApproval) : current.overtimeRequiresApproval,
        overtimeRateBase: pick(b.overtimeRateBase, ["BASIC", "GROSS"], current.overtimeRateBase),
        overtimeMultiplier: clampN(b.overtimeMultiplier, 0, 5, current.overtimeMultiplier),
        overtimeHourDivisor: clampN(b.overtimeHourDivisor, 1, 400, current.overtimeHourDivisor),
        offDayDutyAllowance: pick(b.offDayDutyAllowance, ["NONE", "ONE_DAY_GROSS", "ONE_DAY_BASIC"], current.offDayDutyAllowance),
        salarySplit: {
          basic: clampN(split.basic, 0, 100, 60),
          houseRent: clampN(split.houseRent, 0, 100, 30),
          medical: clampN(split.medical, 0, 100, 5),
          conveyance: clampN(split.conveyance, 0, 100, 5),
        },
        roundNetPay: b.roundNetPay != null ? Boolean(b.roundNetPay) : current.roundNetPay,
        employeeView: { ...current.employeeView, ...(b.employeeView || {}) },
      };
      Object.keys(next.employeeView).forEach((k) => (next.employeeView[k] = Boolean(next.employeeView[k])));
      const splitTotal = next.salarySplit.basic + next.salarySplit.houseRent + next.salarySplit.medical + next.salarySplit.conveyance;
      if (Math.abs(splitTotal - 100) > 0.01) {
        return res.status(400).json({ message: `Salary split must total 100% (currently ${splitTotal}%).` });
      }
      await prisma.organization.update({ where: { id: req.user.organizationId }, data: { payrollSettings: next } });
      return res.json(next);
    } catch (err) {
      next(err);
    }
  });

  // ---------- Salary setup ----------
  router.get("/salaries", need("view"), async (req, res, next) => {
    try {
      const organizationId = req.user.organizationId;
      const ownerEmail = await ownerEmailOf(organizationId);
      const users = await prisma.user.findMany({
        where: { organizationId, isDeleted: false, role: { not: "OWNER" }, ...(ownerEmail ? { email: { not: ownerEmail } } : {}) },
        select: {
          id: true,
          employeeId: true,
          fullName: true,
          status: true,
          joiningDate: true,
          avatarUrl: true,
          department: { select: { id: true, name: true } },
          designation: { select: { name: true } },
        },
      });
      const structures = await prisma.salaryStructure.findMany({ where: { organizationId } });
      const map = new Map(structures.map((s) => [s.userId, s]));
      users.sort((a, b) => (a.employeeId || "").localeCompare(b.employeeId || "", undefined, { numeric: true }));
      return res.json(users.map((u) => ({ ...u, salary: map.get(u.id) || null })));
    } catch (err) {
      next(err);
    }
  });

  router.get("/salaries/:userId/history", need("view"), async (req, res, next) => {
    try {
      const rows = await prisma.salaryHistory.findMany({
        where: { organizationId: req.user.organizationId, userId: req.params.userId },
        orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }],
      });
      return res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  // Create / update salary. Every change is also written to salary_history with its effective month,
  // so payslips of earlier months are never recalculated with the new amount.
  router.put("/salaries/:userId", need("manage"), async (req, res, next) => {
    try {
      const organizationId = req.user.organizationId;
      const b = req.body || {};
      const user = await prisma.user.findFirst({ where: { id: req.params.userId, organizationId, isDeleted: false }, select: { id: true } });
      if (!user) return res.status(404).json({ message: "Employee not found." });

      const gross = num(b.grossSalary);
      if (!(gross > 0)) return res.status(400).json({ message: "Gross salary must be greater than 0." });
      const settings = await loadSettings(organizationId);
      const sp = settings.salarySplit;
      // Components: use given values, otherwise split gross by the organization's percentages
      const auto = !b.baseSalary && !b.houseRent && !b.medicalAllow && !b.conveyance;
      const basic = auto ? (gross * sp.basic) / 100 : num(b.baseSalary);
      const houseRent = auto ? (gross * sp.houseRent) / 100 : num(b.houseRent);
      const medical = auto ? (gross * sp.medical) / 100 : num(b.medicalAllow);
      const conveyance = auto ? (gross * sp.conveyance) / 100 : num(b.conveyance);
      const other = auto ? 0 : num(b.otherAllowance);
      if (!auto && Math.abs(basic + houseRent + medical + conveyance + other - gross) > 1) {
        return res.status(400).json({ message: "Basic + House rent + Medical + Conveyance + Other must equal Gross salary." });
      }
      if (!(basic > 0)) return res.status(400).json({ message: "Basic salary must be greater than 0." });

      const effMonth = String(b.effectiveFrom || "").slice(0, 7);
      const now = new Date();
      const effectiveFrom = /^\d{4}-\d{2}$/.test(effMonth)
        ? new Date(`${effMonth}-01T00:00:00Z`)
        : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const changeType = ["SETUP", "INCREMENT", "CORRECTION"].includes(b.changeType) ? b.changeType : "SETUP";
      const paymentMode = ["CASH", "BANK", "MFS"].includes(b.paymentMode) ? b.paymentMode : "CASH";

      // Salary of a month whose payroll is already approved/disbursed cannot change
      const locked = await prisma.payrollRun.findFirst({
        where: {
          organizationId,
          status: { in: ["APPROVED", "DISBURSED"] },
          OR: [
            { year: { gt: effectiveFrom.getUTCFullYear() } },
            { year: effectiveFrom.getUTCFullYear(), month: { gte: effectiveFrom.getUTCMonth() + 1 } },
          ],
        },
        select: { year: true, month: true },
      });
      if (locked) {
        return res.status(400).json({
          message: `Payroll for ${locked.month}/${locked.year} is already approved. Choose an effective month after it.`,
        });
      }

      const data = {
        baseSalary: r2(basic),
        houseRent: r2(houseRent),
        medicalAllow: r2(medical),
        conveyance: r2(conveyance),
        otherAllowance: r2(other),
        grossSalary: r2(gross),
        paymentMode,
        bankName: b.bankName ? String(b.bankName).trim() : null,
        bankAccountNo: b.bankAccountNo ? String(b.bankAccountNo).trim() : null,
        otEligible: b.otEligible != null ? Boolean(b.otEligible) : true,
        taxMonthly: r2(Math.max(0, num(b.taxMonthly))),
        pfPercent: r2(Math.min(100, Math.max(0, num(b.pfPercent)))),
      };
      const saved = await prisma.$transaction(async (tx) => {
        const s = await tx.salaryStructure.upsert({
          where: { organizationId_userId: { organizationId, userId: user.id } },
          create: { organizationId, userId: user.id, ...data },
          update: data,
        });
        await tx.salaryHistory.create({
          data: {
            organizationId,
            userId: user.id,
            effectiveFrom,
            grossSalary: data.grossSalary,
            baseSalary: data.baseSalary,
            houseRent: data.houseRent,
            medicalAllow: data.medicalAllow,
            conveyance: data.conveyance,
            otherAllowance: data.otherAllowance,
            changeType,
            note: b.note ? String(b.note).slice(0, 500) : null,
            changedById: req.user.userId,
          },
        });
        return s;
      });
      return res.json(saved);
    } catch (err) {
      next(err);
    }
  });

  // ---------- One-off adjustments (advance, arrear, tax, tiffin, bonus...) ----------
  const runIsLocked = async (organizationId, year, month) => {
    const run = await prisma.payrollRun.findUnique({ where: { organizationId_year_month: { organizationId, year, month } }, select: { status: true } });
    return run && run.status !== "DRAFT";
  };

  router.get("/adjustments", need("view"), async (req, res, next) => {
    try {
      const p = parsePeriod(req.query.year, req.query.month);
      if (!p) return res.status(400).json({ message: "Valid year and month are required." });
      const rows = await prisma.payrollAdjustment.findMany({
        where: { organizationId: req.user.organizationId, year: p.year, month: p.month },
        include: { user: { select: { id: true, fullName: true, employeeId: true, department: { select: { name: true } } } } },
        orderBy: { createdAt: "desc" },
      });
      return res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  router.post("/adjustments", need("manage"), async (req, res, next) => {
    try {
      const organizationId = req.user.organizationId;
      const b = req.body || {};
      const p = parsePeriod(b.year, b.month);
      if (!p) return res.status(400).json({ message: "Valid year and month are required." });
      if (await runIsLocked(organizationId, p.year, p.month)) return res.status(400).json({ message: "Payroll for this month is already approved." });
      const kind = b.kind === "DEDUCTION" ? "DEDUCTION" : "EARNING";
      const category = ADJ_CATEGORIES.includes(b.category) ? b.category : kind === "EARNING" ? "OTHER_ALLOWANCE" : "OTHER_DEDUCTION";
      const amount = r2(num(b.amount));
      if (!(amount > 0)) return res.status(400).json({ message: "Amount must be greater than 0." });
      const user = await prisma.user.findFirst({ where: { id: String(b.userId || ""), organizationId, isDeleted: false }, select: { id: true } });
      if (!user) return res.status(404).json({ message: "Employee not found." });
      const created = await prisma.payrollAdjustment.create({
        data: {
          organizationId,
          userId: user.id,
          year: p.year,
          month: p.month,
          kind,
          category,
          title: b.title ? String(b.title).slice(0, 120) : null,
          amount,
          note: b.note ? String(b.note).slice(0, 500) : null,
          createdById: req.user.userId,
        },
      });
      return res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  router.delete("/adjustments/:id", need("manage"), async (req, res, next) => {
    try {
      const organizationId = req.user.organizationId;
      const row = await prisma.payrollAdjustment.findFirst({ where: { id: req.params.id, organizationId } });
      if (!row) return res.status(404).json({ message: "Adjustment not found." });
      if (await runIsLocked(organizationId, row.year, row.month)) return res.status(400).json({ message: "Payroll for this month is already approved." });
      await prisma.payrollAdjustment.delete({ where: { id: row.id } });
      return res.json({ success: true });
    } catch (err) {
      next(err);
    }
  });

  // Festival / other bonus for many employees at once (creates EARNING adjustments)
  // basis: FULL_GROSS | HALF_GROSS | FULL_BASIC | HALF_BASIC | PERCENT_GROSS | PERCENT_BASIC | FIXED
  router.post("/bonus/bulk", need("manage"), async (req, res, next) => {
    try {
      const organizationId = req.user.organizationId;
      const b = req.body || {};
      const p = parsePeriod(b.year, b.month);
      if (!p) return res.status(400).json({ message: "Valid year and month are required." });
      if (await runIsLocked(organizationId, p.year, p.month)) return res.status(400).json({ message: "Payroll for this month is already approved." });
      const title = String(b.title || "").trim().slice(0, 120);
      if (!title) return res.status(400).json({ message: "Bonus title is required (e.g. Eid-ul-Fitr Bonus)." });
      const basis = String(b.basis || "");
      const value = num(b.value);
      const minMonths = Math.max(0, num(b.minServiceMonths));
      const category = ADJ_CATEGORIES.includes(b.category) ? b.category : "FESTIVAL_BONUS";

      const { endStr } = monthBounds(p.year, p.month);
      const codes = await payrollStatusCodes(prisma, organizationId);
      const ownerEmail = await ownerEmailOf(organizationId);
      const users = await prisma.user.findMany({
        where: {
          organizationId,
          isDeleted: false,
          status: { in: codes },
          role: { not: "OWNER" },
          ...(ownerEmail ? { email: { not: ownerEmail } } : {}),
          ...(b.departmentId && b.departmentId !== "ALL" ? { departmentId: String(b.departmentId) } : {}),
        },
        select: { id: true, joiningDate: true },
      });
      const structures = await prisma.salaryStructure.findMany({ where: { organizationId, userId: { in: users.map((u) => u.id) } } });
      const sMap = new Map(structures.map((s) => [s.userId, s]));
      const existing = await prisma.payrollAdjustment.findMany({
        where: { organizationId, year: p.year, month: p.month, title },
        select: { userId: true },
      });
      const already = new Set(existing.map((e) => e.userId));
      const cutoff = new Date(`${endStr}T00:00:00Z`);

      const rows = [];
      let skippedService = 0;
      let skippedNoSalary = 0;
      for (const u of users) {
        if (already.has(u.id)) continue;
        if (minMonths > 0 && u.joiningDate) {
          const j = new Date(u.joiningDate);
          const months = (cutoff.getUTCFullYear() - j.getUTCFullYear()) * 12 + (cutoff.getUTCMonth() - j.getUTCMonth());
          if (months < minMonths) {
            skippedService++;
            continue;
          }
        }
        const s = sMap.get(u.id);
        if (!s && basis !== "FIXED") {
          skippedNoSalary++;
          continue;
        }
        const gross = num(s?.grossSalary);
        const basic = num(s?.baseSalary);
        const amount = {
          FULL_GROSS: gross,
          HALF_GROSS: gross / 2,
          FULL_BASIC: basic,
          HALF_BASIC: basic / 2,
          PERCENT_GROSS: (gross * value) / 100,
          PERCENT_BASIC: (basic * value) / 100,
          FIXED: value,
        }[basis];
        if (!(amount > 0)) continue;
        rows.push({
          organizationId,
          userId: u.id,
          year: p.year,
          month: p.month,
          kind: "EARNING",
          category,
          title,
          amount: r2(amount),
          note: `Bulk ${basis}${["PERCENT_GROSS", "PERCENT_BASIC"].includes(basis) ? ` ${value}%` : ""}`,
          createdById: req.user.userId,
        });
      }
      if (rows.length) await prisma.payrollAdjustment.createMany({ data: rows });
      return res.json({ created: rows.length, skippedService, skippedNoSalary, alreadyHad: already.size });
    } catch (err) {
      next(err);
    }
  });

  // ---------- Payroll runs ----------
  async function buildSlips(organizationId, year, month, settings, onlyUserIds) {
    const { endStr } = monthBounds(year, month);
    const codes = await payrollStatusCodes(prisma, organizationId);
    const ownerEmail = await ownerEmailOf(organizationId);
    const employees = await prisma.user.findMany({
      where: {
        organizationId,
        isDeleted: false,
        role: { not: "OWNER" },
        ...(ownerEmail ? { email: { not: ownerEmail } } : {}),
        ...(onlyUserIds ? { id: { in: onlyUserIds } } : { status: { in: codes } }),
        joiningDate: { lte: new Date(`${endStr}T00:00:00Z`) },
      },
      select: {
        id: true,
        employeeId: true,
        fullName: true,
        joiningDate: true,
        attendanceExempt: true,
        rosterOffDays: true,
        department: { select: { name: true } },
        designation: { select: { name: true } },
        shift: { select: { startTime: true, endTime: true, gracePeriodMinutes: true, overtimeThresholdMins: true } },
      },
    });
    const ids = employees.map((e) => e.id);
    const [structures, history, adjustments, loans] = await Promise.all([
      prisma.salaryStructure.findMany({ where: { organizationId, userId: { in: ids } } }),
      prisma.salaryHistory.findMany({ where: { organizationId, userId: { in: ids } }, orderBy: [{ effectiveFrom: "asc" }, { createdAt: "asc" }] }),
      prisma.payrollAdjustment.findMany({ where: { organizationId, year, month, userId: { in: ids } } }),
      prisma.hrLoan.findMany({ where: { organizationId, userId: { in: ids }, status: "APPROVED", outstandingBalance: { gt: 0 } } }),
    ]);
    const sMap = new Map(structures.map((s) => [s.userId, s]));
    const withSalary = [];
    const missingSalary = [];
    for (const e of employees) {
      const st = structureForMonth(sMap.get(e.id), history.filter((h) => h.userId === e.id), endStr);
      if (st && st.gross > 0) withSalary.push({ emp: e, structure: st });
      else missingSalary.push({ id: e.id, employeeId: e.employeeId, fullName: e.fullName });
    }
    const facts = await collectAttendance(prisma, organizationId, withSalary.map((x) => x.emp), year, month, settings);
    return { withSalary, missingSalary, facts, adjustments, loans };
  }

  const isJoinedThisMonth = (emp, year, month) => {
    if (!emp.joiningDate) return false;
    const j = new Date(emp.joiningDate);
    return j.getUTCFullYear() === year && j.getUTCMonth() + 1 === month && j.getUTCDate() > 1;
  };

  async function writeSlip(organizationId, runId, year, month, item, facts, settings, overrides, adjustments, loans) {
    const { emp, structure } = item;
    const calc = computeSlip({
      emp,
      structure,
      facts,
      settings,
      overrides,
      adjustments,
      loans,
      joinedThisMonth: isJoinedThisMonth(emp, year, month),
    });
    const n = calc.numbers;
    const data = {
      runId,
      grossSalary: n.gross,
      lateDeduction: n.lateDeduction,
      unpaidLeaveDeduction: r2(n.absentDeduction + n.unpaidLeaveDeduction),
      taxDeduction: n.taxDeduction,
      netPayable: n.netPayable,
      otAmount: n.otAmount,
      otApproved: Boolean(calc.breakdown.overtime.approved),
      totalEarnings: n.totalEarnings,
      totalDeductions: n.totalDeductions,
      breakdown: { ...calc.breakdown, numbers: n },
      overrides: overrides || {},
      status: "DRAFT",
    };
    return prisma.payrollSlip.upsert({
      where: { organizationId_userId_month_year: { organizationId, userId: emp.id, month, year } },
      create: { organizationId, userId: emp.id, month, year, ...data },
      update: data,
    });
  }

  async function refreshTotals(runId) {
    const slips = await prisma.payrollSlip.findMany({ where: { runId }, select: { netPayable: true, totalEarnings: true, totalDeductions: true, otAmount: true } });
    const totals = {
      employees: slips.length,
      totalEarnings: r2(slips.reduce((s, x) => s + num(x.totalEarnings), 0)),
      totalDeductions: r2(slips.reduce((s, x) => s + num(x.totalDeductions), 0)),
      totalOvertime: r2(slips.reduce((s, x) => s + num(x.otAmount), 0)),
      netPayable: r2(slips.reduce((s, x) => s + num(x.netPayable), 0)),
    };
    await prisma.payrollRun.update({ where: { id: runId }, data: { totals } });
    return totals;
  }

  router.get("/runs", need("view"), async (req, res, next) => {
    try {
      const runs = await prisma.payrollRun.findMany({
        where: { organizationId: req.user.organizationId },
        orderBy: [{ year: "desc" }, { month: "desc" }],
        take: 36,
      });
      return res.json(runs);
    } catch (err) {
      next(err);
    }
  });

  router.get("/runs/:year/:month", need("view"), async (req, res, next) => {
    try {
      const p = parsePeriod(req.params.year, req.params.month);
      if (!p) return res.status(400).json({ message: "Invalid period." });
      const organizationId = req.user.organizationId;
      const run = await prisma.payrollRun.findUnique({ where: { organizationId_year_month: { organizationId, year: p.year, month: p.month } } });
      if (!run) return res.json({ run: null, slips: [] });
      const slips = await prisma.payrollSlip.findMany({
        where: { organizationId, runId: run.id },
        include: { user: { select: { id: true, fullName: true, employeeId: true, avatarUrl: true, department: { select: { name: true } }, designation: { select: { name: true } } } } },
      });
      slips.sort((a, b) => (a.user?.employeeId || "").localeCompare(b.user?.employeeId || "", undefined, { numeric: true }));
      return res.json({ run, slips });
    } catch (err) {
      next(err);
    }
  });

  // Generate or re-generate a month (DRAFT only). Manual overrides already entered are kept.
  router.post("/runs", need("manage"), async (req, res, next) => {
    try {
      const organizationId = req.user.organizationId;
      const p = parsePeriod(req.body?.year, req.body?.month);
      if (!p) return res.status(400).json({ message: "Valid year and month are required." });
      const { startStr } = monthBounds(p.year, p.month);
      const todayStr = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(new Date());
      if (startStr > todayStr) return res.status(400).json({ message: "Cannot generate payroll for a future month." });

      let run = await prisma.payrollRun.findUnique({ where: { organizationId_year_month: { organizationId, year: p.year, month: p.month } } });
      if (run && run.status !== "DRAFT") return res.status(400).json({ message: "This month is already approved. Revert it to draft first." });

      const settings = await loadSettings(organizationId);
      if (!run) {
        run = await prisma.payrollRun.create({ data: { organizationId, year: p.year, month: p.month, status: "DRAFT" } });
      }
      const { withSalary, missingSalary, facts, adjustments, loans } = await buildSlips(organizationId, p.year, p.month, settings, null);
      const existing = await prisma.payrollSlip.findMany({ where: { organizationId, year: p.year, month: p.month }, select: { userId: true, overrides: true, status: true } });
      const prevOverrides = new Map(existing.map((s) => [s.userId, s.overrides || {}]));

      for (const item of withSalary) {
        await writeSlip(
          organizationId,
          run.id,
          p.year,
          p.month,
          item,
          facts.get(item.emp.id),
          settings,
          prevOverrides.get(item.emp.id) || {},
          adjustments.filter((a) => a.userId === item.emp.id),
          loans.filter((l) => l.userId === item.emp.id)
        );
      }
      // Draft slips of people no longer eligible are removed (only drafts of this draft run)
      const keep = withSalary.map((x) => x.emp.id);
      await prisma.payrollSlip.deleteMany({ where: { organizationId, year: p.year, month: p.month, status: "DRAFT", userId: { notIn: keep } } });

      await prisma.payrollRun.update({
        where: { id: run.id },
        data: { settingsSnapshot: settings, generatedById: req.user.userId, generatedAt: new Date() },
      });
      const totals = await refreshTotals(run.id);
      return res.json({
        success: true,
        message: `Payroll generated for ${withSalary.length} employee(s).`,
        missingSalary,
        monthIncomplete: monthBounds(p.year, p.month).endStr >= todayStr,
        totals,
      });
    } catch (err) {
      next(err);
    }
  });

  // Manual change on one payslip (days of deduction, OT hours / approval, skip loan, note) -> recalculated
  router.patch("/slips/:id", need("manage"), async (req, res, next) => {
    try {
      const organizationId = req.user.organizationId;
      const slip = await prisma.payrollSlip.findFirst({ where: { id: req.params.id, organizationId } });
      if (!slip) return res.status(404).json({ message: "Payslip not found." });
      const run = slip.runId ? await prisma.payrollRun.findUnique({ where: { id: slip.runId } }) : null;
      if (!run || run.status !== "DRAFT") return res.status(400).json({ message: "Only draft payroll can be changed." });

      const b = req.body || {};
      const prev = slip.overrides && typeof slip.overrides === "object" ? slip.overrides : {};
      const next = { ...prev };
      const setNum = (key, max) => {
        if (!(key in b)) return;
        if (b[key] === null || b[key] === "") delete next[key];
        else next[key] = Math.min(max, Math.max(0, r2(num(b[key]))));
      };
      setNum("absentDays", 31);
      setNum("lateDeductionDays", 31);
      setNum("unpaidLeaveDays", 31);
      setNum("otHours", 400);
      setNum("offDayDutyDays", 31);
      if ("otApproved" in b) next.otApproved = Boolean(b.otApproved);
      if ("skipLoan" in b) next.skipLoan = Boolean(b.skipLoan);
      if ("note" in b) next.note = b.note ? String(b.note).slice(0, 500) : undefined;
      next.updatedById = req.user.userId;
      next.updatedAt = new Date().toISOString();

      const settings = run.settingsSnapshot ? mergeSettings(run.settingsSnapshot) : await loadSettings(organizationId);
      const { withSalary, facts, adjustments, loans } = await buildSlips(organizationId, run.year, run.month, settings, [slip.userId]);
      const item = withSalary[0];
      if (!item) return res.status(400).json({ message: "Salary is not set for this employee." });
      const saved = await writeSlip(organizationId, run.id, run.year, run.month, item, facts.get(item.emp.id), settings, next, adjustments, loans);
      await refreshTotals(run.id);
      return res.json(saved);
    } catch (err) {
      next(err);
    }
  });

  // Approve all overtime of a draft month at once
  router.post("/runs/:id/approve-overtime", need("approve"), async (req, res, next) => {
    try {
      const organizationId = req.user.organizationId;
      const run = await prisma.payrollRun.findFirst({ where: { id: req.params.id, organizationId } });
      if (!run || run.status !== "DRAFT") return res.status(400).json({ message: "Only draft payroll can be changed." });
      const approve = req.body?.approved !== false;
      const settings = run.settingsSnapshot ? mergeSettings(run.settingsSnapshot) : await loadSettings(organizationId);
      const slips = await prisma.payrollSlip.findMany({ where: { runId: run.id }, select: { userId: true, overrides: true } });
      const { withSalary, facts, adjustments, loans } = await buildSlips(organizationId, run.year, run.month, settings, slips.map((s) => s.userId));
      const oMap = new Map(slips.map((s) => [s.userId, s.overrides || {}]));
      for (const item of withSalary) {
        const o = { ...(oMap.get(item.emp.id) || {}), otApproved: approve };
        await writeSlip(organizationId, run.id, run.year, run.month, item, facts.get(item.emp.id), settings, o,
          adjustments.filter((a) => a.userId === item.emp.id), loans.filter((l) => l.userId === item.emp.id));
      }
      const totals = await refreshTotals(run.id);
      return res.json({ success: true, totals });
    } catch (err) {
      next(err);
    }
  });

  router.post("/runs/:id/approve", need("approve"), async (req, res, next) => {
    try {
      const run = await prisma.payrollRun.findFirst({ where: { id: req.params.id, organizationId: req.user.organizationId } });
      if (!run) return res.status(404).json({ message: "Payroll not found." });
      if (run.status !== "DRAFT") return res.status(400).json({ message: "Only draft payroll can be approved." });
      await prisma.$transaction([
        prisma.payrollSlip.updateMany({ where: { runId: run.id }, data: { status: "APPROVED" } }),
        prisma.payrollRun.update({ where: { id: run.id }, data: { status: "APPROVED", approvedById: req.user.userId, approvedAt: new Date() } }),
      ]);
      return res.json({ success: true, message: "Payroll approved. Employees can now see their payslips." });
    } catch (err) {
      next(err);
    }
  });

  router.post("/runs/:id/revert", need("approve"), async (req, res, next) => {
    try {
      const run = await prisma.payrollRun.findFirst({ where: { id: req.params.id, organizationId: req.user.organizationId } });
      if (!run) return res.status(404).json({ message: "Payroll not found." });
      if (run.status !== "APPROVED") return res.status(400).json({ message: "Only approved (not yet disbursed) payroll can be reverted." });
      await prisma.$transaction([
        prisma.payrollSlip.updateMany({ where: { runId: run.id }, data: { status: "DRAFT" } }),
        prisma.payrollRun.update({ where: { id: run.id }, data: { status: "DRAFT", approvedById: null, approvedAt: null } }),
      ]);
      return res.json({ success: true, message: "Payroll moved back to draft." });
    } catch (err) {
      next(err);
    }
  });

  // Mark disbursed: final. Loan installments in the payslips are posted to the loans exactly once.
  router.post("/runs/:id/disburse", need("approve"), async (req, res, next) => {
    try {
      const organizationId = req.user.organizationId;
      const run = await prisma.payrollRun.findFirst({ where: { id: req.params.id, organizationId } });
      if (!run) return res.status(404).json({ message: "Payroll not found." });
      if (run.status !== "APPROVED") return res.status(400).json({ message: "Approve the payroll before marking it disbursed." });
      const now = new Date();
      await prisma.$transaction(async (tx) => {
        const slips = await tx.payrollSlip.findMany({ where: { runId: run.id, loanApplied: false } });
        for (const s of slips) {
          const lines = Array.isArray(s.breakdown?.loans) ? s.breakdown.loans : [];
          for (const l of lines) {
            const loan = await tx.hrLoan.findFirst({ where: { id: l.loanId, organizationId } });
            if (!loan) continue;
            const pay = Math.min(num(l.amount), num(loan.outstandingBalance));
            if (!(pay > 0)) continue;
            const outstanding = r2(num(loan.outstandingBalance) - pay);
            await tx.hrLoan.update({
              where: { id: loan.id },
              data: {
                totalRepaid: r2(num(loan.totalRepaid) + pay),
                outstandingBalance: outstanding,
                ...(outstanding <= 0 ? { status: "COMPLETED" } : {}),
              },
            });
          }
          await tx.payrollSlip.update({ where: { id: s.id }, data: { loanApplied: true } });
        }
        await tx.payrollSlip.updateMany({ where: { runId: run.id }, data: { status: "DISBURSED", disbursedAt: now } });
        await tx.payrollRun.update({ where: { id: run.id }, data: { status: "DISBURSED", disbursedById: req.user.userId, disbursedAt: now } });
      });
      return res.json({ success: true, message: "Payroll marked as disbursed." });
    } catch (err) {
      next(err);
    }
  });

  // ---------- Employee self-service ----------
  // Only approved / disbursed payslips. By default the employee sees only the net salary;
  // each extra part is shown only when the organization enables it in Payroll Settings.
  router.get("/my-slips", async (req, res, next) => {
    try {
      const organizationId = req.user.organizationId;
      const settings = await loadSettings(organizationId);
      const v = settings.employeeView;
      // Company can hide payslips from the employee portal completely
      if (v.showPayslips === false) return res.json({ hidden: true, slips: [] });
      const slips = await prisma.payrollSlip.findMany({
        where: { organizationId, userId: req.user.userId, status: { in: ["APPROVED", "DISBURSED"] } },
        orderBy: [{ year: "desc" }, { month: "desc" }],
        take: 24,
      });
      const me = await prisma.user.findFirst({
        where: { id: req.user.userId, organizationId },
        select: {
          fullName: true,
          employeeId: true,
          department: { select: { name: true } },
          designation: { select: { name: true } },
          organization: { select: { name: true, address: true } },
        },
      });
      const employee = me
        ? { fullName: me.fullName, employeeId: me.employeeId, department: me.department?.name || null, designation: me.designation?.name || null }
        : null;
      const organization = me?.organization ? { name: me.organization.name, address: me.organization.address || null } : null;
      const out = slips.map((s) => {
        const b = s.breakdown || {};
        const n = b.numbers || {};
        const item = {
          id: s.id,
          year: s.year,
          month: s.month,
          status: s.status,
          disbursedAt: s.disbursedAt,
          netPayable: num(s.netPayable),
          view: v,
          employee,
          organization,
        };
        if (v.showBreakdown) {
          item.structure = b.structure || null;
          item.earnings = { earnedGross: n.earnedGross, totalEarnings: n.totalEarnings };
        }
        if (v.showAttendance) item.attendance = b.attendance ? { ...b.attendance, used: b.used } : null;
        if (v.showDeductions) {
          item.deductions = {
            absent: n.absentDeduction,
            unpaidLeave: n.unpaidLeaveDeduction,
            late: n.lateDeduction,
            loan: n.loanDeduction,
            pf: n.pfDeduction,
            tax: n.taxDeduction,
            other: n.adjDeductions,
            total: n.totalDeductions,
          };
        }
        if (v.showOvertime) item.overtime = { minutes: b.used?.otMinutes || 0, amount: n.otAmount, offDayAllowance: n.offDayAllowance };
        if (v.showAdjustments) item.adjustments = b.adjustments || [];
        return item;
      });
      return res.json(out);
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = { createPayrollRouter };
