// Payroll calculation engine (Bangladesh Labour Act oriented, every rule configurable per organization).
//
// Salary for a month:
//   Earned gross   = gross salary, or for a NEW JOINER (joined after the 1st):
//                    gross / working days * working days from joining (default) or gross / calendar days * days from joining
//   Per-day rate   = (gross or basic) / divisor
//                    divisor: new joiner -> working days of the month (default) / calendar days;
//                             existing employee -> calendar days of the month (default: 28/29/30/31) / working days / 30
//   Absent         = absent days * per-day rate
//   Unpaid leave   = unpaid-leave days * per-day rate
//   Late           = floor(late days / N) * per-day rate (late = punch-in after shift grace + extra payroll grace)
//   Overtime       = OT hours * (basic or gross) / 208 * 2   (BD Labour Act s.108), only when approved if approval is required
//   Off-day duty   = optional allowance for working on weekly off-day / holiday
//   + one-off earnings (bonus, arrear, tiffin...) - one-off deductions (advance, tax...) - loan installment - PF - monthly tax
// Admin can override absent / late-deduction / unpaid-leave days, OT hours and OT approval per payslip.

const { getOrgCutoffMins, adjustCheckoutMins } = require("../overtime-utils");
const { loadOffDayContext, isOffDayOn } = require("../offday-utils");
const { loadShiftHistory, shiftOn } = require("../shift-history");

const DEFAULT_PAYROLL_SETTINGS = {
  lateExtraGraceMins: 15, // extra minutes on top of each shift's grace before a late counts for salary
  lateDaysPerDeduction: 3, // every N payroll-late days = 1 day salary deducted (0 = no late deduction)
  lateDeductionBase: "GROSS", // BASIC | GROSS
  absentDeductionBase: "GROSS", // BASIC | GROSS
  existingEmployeeDivisor: "CALENDAR_DAYS", // CALENDAR_DAYS | WORKING_DAYS | FIXED_30
  newJoinerDivisor: "WORKING_DAYS", // WORKING_DAYS | CALENDAR_DAYS (first month of a new joiner)
  deductUnpaidLeave: true,
  overtimeEnabled: true,
  overtimeRequiresApproval: true,
  overtimeRateBase: "BASIC", // BASIC | GROSS
  overtimeMultiplier: 2,
  overtimeHourDivisor: 208,
  offDayDutyAllowance: "NONE", // NONE | ONE_DAY_GROSS | ONE_DAY_BASIC
  salarySplit: { basic: 60, houseRent: 30, medical: 5, conveyance: 5 },
  roundNetPay: true,
  employeeView: {
    showPayslips: true, // false = employees do not see payslips / salary at all
    showBreakdown: false,
    showAttendance: false,
    showDeductions: false,
    showOvertime: false,
    showAdjustments: false,
  },
};

const num = (v, d = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
const r2 = (n) => Math.round(num(n) * 100) / 100;

function mergeSettings(raw) {
  const s = raw && typeof raw === "object" ? raw : {};
  return {
    ...DEFAULT_PAYROLL_SETTINGS,
    ...s,
    salarySplit: { ...DEFAULT_PAYROLL_SETTINGS.salarySplit, ...(s.salarySplit || {}) },
    employeeView: { ...DEFAULT_PAYROLL_SETTINGS.employeeView, ...(s.employeeView || {}) },
  };
}

function monthBounds(year, month) {
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const pad = (n) => String(n).padStart(2, "0");
  return {
    daysInMonth,
    startStr: `${year}-${pad(month)}-01`,
    endStr: `${year}-${pad(month)}-${pad(daysInMonth)}`,
    startUtc: new Date(Date.UTC(year, month - 1, 1)),
    endUtc: new Date(Date.UTC(year, month - 1, daysInMonth, 23, 59, 59, 999)),
  };
}

async function payrollStatusCodes(prisma, organizationId) {
  let codes = ["ACTIVE", "ON_PROBATION"];
  try {
    const rows = await prisma.$queryRawUnsafe(
      'SELECT code, count_in_attendance as "countInAttendance" FROM hrms.employment_status_configs WHERE organization_id = $1::uuid',
      organizationId
    );
    const eligible = (rows || []).filter((r) => r.countInAttendance).map((r) => r.code);
    if (eligible.length) codes = eligible;
  } catch {
    // default codes
  }
  return codes;
}

// Start / end / grace / OT threshold of a shift (payroll defaults: grace 0, OT threshold 30)
function payrollShiftNums(shift) {
  const n = { start: 9 * 60, end: 18 * 60, grace: 0, ot: 30 };
  if (shift?.startTime && shift?.endTime) {
    const [sh, sm] = shift.startTime.split(":").map(Number);
    const [eh, em] = shift.endTime.split(":").map(Number);
    n.start = sh * 60 + sm;
    n.end = eh * 60 + em;
    if (n.end < n.start) n.end += 24 * 60;
    n.grace = shift.gracePeriodMinutes ?? 0; // 0 grace stays 0
    n.ot = typeof shift.overtimeThresholdMins === "number" ? shift.overtimeThresholdMins : 30;
  }
  return n;
}

// Attendance facts per employee for the month (same day rules as the attendance reports)
async function collectAttendance(prisma, organizationId, employees, year, month, settings) {
  const { daysInMonth, startStr, endStr, startUtc, endUtc } = monthBounds(year, month);
  const ids = employees.map((e) => e.id);
  const todayStr = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(new Date());
  const orgCutoffMins = await getOrgCutoffMins(prisma, organizationId);

  const [org, defaultShift, attendances, leaves, holidays, offCtx] = await Promise.all([
    prisma.organization.findUnique({ where: { id: organizationId }, select: { weekendDays: true } }),
    prisma.officeSetting
      .findFirst({ where: { organizationId, isDefault: true } })
      .then((s) => s || prisma.officeSetting.findFirst({ where: { organizationId } })),
    prisma.attendance.findMany({
      where: { organizationId, userId: { in: ids }, date: { gte: startUtc, lte: endUtc } },
      select: { userId: true, date: true, checkInTime: true, checkOutTime: true, overtimeMinutes: true, lateReasonStatus: true },
    }),
    prisma.leaveRequest.findMany({
      where: { organizationId, userId: { in: ids }, status: "APPROVED", startDate: { lte: endUtc }, endDate: { gte: startUtc } },
      select: { userId: true, startDate: true, endDate: true, leaveDates: true, leaveType: { select: { isPaid: true, name: true } } },
    }),
    prisma.holiday.findMany({
      where: { organizationId, fromDate: { lte: endUtc }, toDate: { gte: startUtc } },
      select: { fromDate: true, toDate: true },
    }),
    loadOffDayContext(prisma, ids, startStr, endStr),
  ]);

  const orgWeekends = Array.isArray(org?.weekendDays) && org.weekendDays.length ? org.weekendDays : ["Friday"];
  const holidaySet = new Set();
  holidays.forEach((h) => {
    for (let d = new Date(h.fromDate); d <= new Date(h.toDate); d.setUTCDate(d.getUTCDate() + 1)) {
      holidaySet.add(d.toISOString().slice(0, 10));
    }
  });

  const attMap = new Map();
  attendances.forEach((a) => {
    if (!attMap.has(a.userId)) attMap.set(a.userId, new Map());
    attMap.get(a.userId).set(new Date(a.date).toISOString().slice(0, 10), a);
  });

  const dates = [];
  for (let d = 1; d <= daysInMonth; d++) dates.push(`${startStr.slice(0, 8)}${String(d).padStart(2, "0")}`);

  // Shift history: each date uses the shift that applied on that date
  const shiftHist = await loadShiftHistory(prisma, organizationId, ids);

  const result = new Map();
  for (const emp of employees) {
    const shift = emp.shift || defaultShift;
    let shiftStartMins = 9 * 60;
    let shiftEndMins = 18 * 60;
    let grace = 0;
    let otThreshold = 30;
    if (shift?.startTime && shift?.endTime) {
      const [sh, sm] = shift.startTime.split(":").map(Number);
      const [eh, em] = shift.endTime.split(":").map(Number);
      shiftStartMins = sh * 60 + sm;
      shiftEndMins = eh * 60 + em;
      if (shiftEndMins < shiftStartMins) shiftEndMins += 24 * 60;
      grace = shift.gracePeriodMinutes ?? 0; // 0 grace stays 0
      otThreshold = typeof shift.overtimeThresholdMins === "number" ? shift.overtimeThresholdMins : 30;
    }
    const joinStr = emp.joiningDate ? new Date(emp.joiningDate).toISOString().slice(0, 10) : null;
    const userAtt = attMap.get(emp.id) || new Map();
    const userLeaves = leaves.filter((l) => l.userId === emp.id);

    const facts = {
      calendarDays: daysInMonth,
      workingDaysInMonth: 0, // full month, for the per-day divisor
      eligibleCalendarDays: 0, // from joining date
      eligibleWorkingDays: 0,
      presentDays: 0,
      absentDays: 0,
      paidLeaveDays: 0,
      unpaidLeaveDays: 0,
      offDays: 0,
      holidays: 0,
      lateDays: 0, // after shift grace (information)
      payrollLateDays: 0, // after shift grace + extra payroll grace
      offDayDutyDays: 0,
      overtimeMinutes: 0,
      futureDays: 0,
      shiftGraceMins: grace,
      payrollGraceMins: grace + num(settings.lateExtraGraceMins, 15),
    };

    for (const ds of dates) {
      const dayShift = shiftOn(shiftHist, emp.id, ds, shift, defaultShift);
      const dn = payrollShiftNums(dayShift);
      const dayPayrollGrace = dn.grace + num(settings.lateExtraGraceMins, 15);
      const isOff = isOffDayOn(offCtx, emp.id, ds, emp.rosterOffDays, orgWeekends);
      const isHoliday = holidaySet.has(ds);
      if (!isOff && !isHoliday) facts.workingDaysInMonth++;
      if (joinStr && ds < joinStr) continue; // before joining: not part of this month's salary
      facts.eligibleCalendarDays++;
      if (!isOff && !isHoliday) facts.eligibleWorkingDays++;
      if (isOff) facts.offDays++;
      else if (isHoliday) facts.holidays++;

      const leave = userLeaves.find((l) => {
        if (Array.isArray(l.leaveDates) && l.leaveDates.length) return l.leaveDates.includes(ds);
        const t = new Date(ds).getTime();
        return t >= new Date(l.startDate).getTime() && t <= new Date(l.endDate).getTime();
      });
      const att = userAtt.get(ds);
      const isFuture = ds > todayStr;

      // Overtime from any day with a checkout (cutoff-aware, same as reports)
      if (att?.checkOutTime && dayShift?.endTime) {
        const out = new Date(att.checkOutTime);
        let outMins = ((out.getUTCHours() + 6) % 24) * 60 + out.getUTCMinutes();
        outMins = adjustCheckoutMins(outMins, dn.end, dn.start, orgCutoffMins);
        if (outMins > dn.end + dn.ot) facts.overtimeMinutes += outMins - dn.end;
      } else if (att?.overtimeMinutes) {
        facts.overtimeMinutes += att.overtimeMinutes;
      }

      if (leave && !isOff && !isHoliday) {
        if (leave.leaveType?.isPaid === false) facts.unpaidLeaveDays++;
        else facts.paidLeaveDays++;
        continue;
      }
      if (isOff || isHoliday) {
        if (att) facts.offDayDutyDays++;
        continue;
      }
      if (att) {
        if (!emp.attendanceExempt && att.lateReasonStatus === "REJECTED") {
          facts.absentDays++;
          continue;
        }
        facts.presentDays++;
        if (!emp.attendanceExempt && att.checkInTime) {
          const inn = new Date(att.checkInTime);
          const inMins = ((inn.getUTCHours() + 6) % 24) * 60 + inn.getUTCMinutes();
          const delay = inMins - dn.start;
          if (delay > dn.grace) facts.lateDays++;
          if (delay > dayPayrollGrace) facts.payrollLateDays++;
        }
        continue;
      }
      if (isFuture) {
        facts.futureDays++;
        continue;
      }
      if (emp.attendanceExempt) facts.presentDays++;
      else facts.absentDays++;
    }
    result.set(emp.id, facts);
  }
  return result;
}

// Salary structure valid for the month: latest history row effective on/before month end, else current structure
function structureForMonth(current, historyRows, endStr) {
  const valid = (historyRows || []).filter((h) => new Date(h.effectiveFrom).toISOString().slice(0, 10) <= endStr);
  const h = valid.length ? valid[valid.length - 1] : null;
  const src = h || current;
  if (!src) return null;
  return {
    gross: num(src.grossSalary),
    basic: num(src.baseSalary),
    houseRent: num(src.houseRent),
    medical: num(src.medicalAllow),
    conveyance: num(src.conveyance),
    other: num(src.otherAllowance),
    otEligible: current ? current.otEligible !== false : true,
    taxMonthly: num(current?.taxMonthly),
    pfPercent: num(current?.pfPercent),
    paymentMode: current?.paymentMode || "CASH",
    bankName: current?.bankName || null,
    bankAccountNo: current?.bankAccountNo || null,
    source: h ? "HISTORY" : "CURRENT",
  };
}

// Pure salary math for one employee
function computeSlip({ emp, structure, facts, settings, overrides = {}, adjustments = [], loans = [], joinedThisMonth }) {
  const o = overrides || {};
  const gross = structure.gross;
  const basic = structure.basic;

  const absentDays = o.absentDays != null ? num(o.absentDays) : facts.absentDays;
  const unpaidLeaveDays = settings.deductUnpaidLeave ? (o.unpaidLeaveDays != null ? num(o.unpaidLeaveDays) : facts.unpaidLeaveDays) : 0;
  const n = num(settings.lateDaysPerDeduction, 0);
  const autoLateDeductionDays = n > 0 ? Math.floor(facts.payrollLateDays / n) : 0;
  const lateDeductionDays = o.lateDeductionDays != null ? num(o.lateDeductionDays) : autoLateDeductionDays;
  const otMinutes = o.otHours != null ? Math.round(num(o.otHours) * 60) : facts.overtimeMinutes;
  const offDayDutyDays = o.offDayDutyDays != null ? num(o.offDayDutyDays) : facts.offDayDutyDays;

  // Divisor for per-day rate
  let divisor;
  let divisorLabel;
  const joinerByWorkingDays = settings.newJoinerDivisor !== "CALENDAR_DAYS";
  if (joinedThisMonth && joinerByWorkingDays) {
    divisor = Math.max(1, facts.workingDaysInMonth);
    divisorLabel = "working days (new joiner)";
  } else if (joinedThisMonth) {
    divisor = facts.calendarDays;
    divisorLabel = "calendar days (new joiner)";
  } else if (settings.existingEmployeeDivisor === "CALENDAR_DAYS") {
    divisor = facts.calendarDays;
    divisorLabel = "calendar days";
  } else if (settings.existingEmployeeDivisor === "FIXED_30") {
    divisor = 30;
    divisorLabel = "30 days";
  } else {
    divisor = Math.max(1, facts.workingDaysInMonth);
    divisorLabel = "working days";
  }

  // New joiner earns only the days from the joining date
  const earnedDays = joinedThisMonth ? (joinerByWorkingDays ? facts.eligibleWorkingDays : facts.eligibleCalendarDays) : null;
  const earnedOf = joinedThisMonth ? (joinerByWorkingDays ? Math.max(1, facts.workingDaysInMonth) : facts.calendarDays) : null;
  const earnedGross = joinedThisMonth ? Math.min(gross, (gross / earnedOf) * earnedDays) : gross;
  const absentRate = (settings.absentDeductionBase === "BASIC" ? basic : gross) / divisor;
  const lateRate = (settings.lateDeductionBase === "GROSS" ? gross : basic) / divisor;

  const absentDeduction = absentDays * absentRate;
  const unpaidLeaveDeduction = unpaidLeaveDays * absentRate;
  const lateDeduction = lateDeductionDays * lateRate;

  const otHourly = ((settings.overtimeRateBase === "GROSS" ? gross : basic) / num(settings.overtimeHourDivisor, 208)) * num(settings.overtimeMultiplier, 2);
  const otEligible = settings.overtimeEnabled && structure.otEligible;
  const otApproved = settings.overtimeRequiresApproval ? Boolean(o.otApproved) : true;
  const otAmountCalculated = otEligible ? (otMinutes / 60) * otHourly : 0;
  const otAmount = otApproved ? otAmountCalculated : 0;

  let offDayRate = 0;
  if (settings.offDayDutyAllowance === "ONE_DAY_GROSS") offDayRate = gross / divisor;
  else if (settings.offDayDutyAllowance === "ONE_DAY_BASIC") offDayRate = basic / divisor;
  const offDayAllowance = offDayDutyDays * offDayRate;

  const earningsAdj = adjustments.filter((a) => a.kind === "EARNING");
  const deductionAdj = adjustments.filter((a) => a.kind === "DEDUCTION");
  const adjEarnings = earningsAdj.reduce((s, a) => s + num(a.amount), 0);
  const adjDeductions = deductionAdj.reduce((s, a) => s + num(a.amount), 0);

  const loanLines = o.skipLoan
    ? []
    : loans.map((l) => ({
        loanId: l.id,
        amount: r2(Math.min(num(l.monthlyInstallment), num(l.outstandingBalance))),
      })).filter((l) => l.amount > 0);
  const loanDeduction = loanLines.reduce((s, l) => s + l.amount, 0);
  const pfDeduction = (basic * num(structure.pfPercent)) / 100;
  const taxDeduction = num(structure.taxMonthly);

  const totalEarnings = earnedGross + otAmount + offDayAllowance + adjEarnings;
  const totalDeductions = absentDeduction + unpaidLeaveDeduction + lateDeduction + loanDeduction + pfDeduction + taxDeduction + adjDeductions;
  let net = Math.max(0, totalEarnings - totalDeductions);
  if (settings.roundNetPay) net = Math.round(net);

  return {
    numbers: {
      gross: r2(gross),
      basic: r2(basic),
      earnedGross: r2(earnedGross),
      absentDeduction: r2(absentDeduction),
      unpaidLeaveDeduction: r2(unpaidLeaveDeduction),
      lateDeduction: r2(lateDeduction),
      otAmount: r2(otAmount),
      otAmountCalculated: r2(otAmountCalculated),
      offDayAllowance: r2(offDayAllowance),
      adjEarnings: r2(adjEarnings),
      adjDeductions: r2(adjDeductions),
      loanDeduction: r2(loanDeduction),
      pfDeduction: r2(pfDeduction),
      taxDeduction: r2(taxDeduction),
      totalEarnings: r2(totalEarnings),
      totalDeductions: r2(totalDeductions),
      netPayable: r2(net),
    },
    breakdown: {
      employee: { id: emp.id, employeeId: emp.employeeId, fullName: emp.fullName, department: emp.department?.name || null, designation: emp.designation?.name || null },
      structure: {
        gross: r2(gross),
        basic: r2(basic),
        houseRent: r2(structure.houseRent),
        medical: r2(structure.medical),
        conveyance: r2(structure.conveyance),
        other: r2(structure.other),
        paymentMode: structure.paymentMode,
        bankName: structure.bankName,
        bankAccountNo: structure.bankAccountNo,
      },
      attendance: { ...facts },
      joinedThisMonth,
      earnedDays,
      earnedOf,
      used: {
        absentDays,
        unpaidLeaveDays,
        payrollLateDays: facts.payrollLateDays,
        autoLateDeductionDays,
        lateDeductionDays,
        otMinutes,
        offDayDutyDays,
      },
      rates: {
        divisor,
        divisorLabel,
        absentPerDay: r2(absentRate),
        latePerDay: r2(lateRate),
        otHourly: r2(otHourly),
        offDayRate: r2(offDayRate),
      },
      overtime: { eligible: otEligible, approved: otApproved, requiresApproval: Boolean(settings.overtimeRequiresApproval) },
      adjustments: adjustments.map((a) => ({ id: a.id, kind: a.kind, category: a.category, title: a.title, amount: r2(a.amount), note: a.note || null })),
      loans: loanLines,
      overrides: o,
    },
  };
}

module.exports = {
  DEFAULT_PAYROLL_SETTINGS,
  mergeSettings,
  monthBounds,
  payrollStatusCodes,
  collectAttendance,
  structureForMonth,
  computeSlip,
  r2,
  num,
};
