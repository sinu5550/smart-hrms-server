// Date-wise roster off-day resolution.
//
// An employee's off-day for a calendar date is decided by:
//   1. Weekly off-days valid ON THAT DATE (roster_offday_history; falls back to users.roster_off_days
//      when no history exists, which keeps every existing report exactly as before), else org weekends.
//      Employees of a ROSTER department never fall back to org weekends: no off-day assigned = no weekly off-day
//      (same rule the dashboard already used).
//   2. Approved day-off requests: the requested date becomes an off-day.
//   3. Approved swaps: the weekly off-day the employee agreed to work becomes a working day.
// Changing off-days later only adds a new history row, so earlier dates are never recalculated.

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function toDateStr(value) {
  if (!value) return null;
  if (typeof value === "string") return value.slice(0, 10);
  return new Date(value).toISOString().slice(0, 10);
}

function todayBdStr() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(new Date());
}

function dayNameOf(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return DAY_NAMES[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

function normalizeDay(val) {
  return String(val || "").trim().toLowerCase();
}

function isDayInList(list, targetDay) {
  if (!Array.isArray(list) || list.length === 0) return false;
  const targetNorm = normalizeDay(targetDay);
  const targetShort = targetNorm.slice(0, 3);
  return list.some((item) => {
    const itemNorm = normalizeDay(item);
    return itemNorm === targetNorm || itemNorm === targetShort || itemNorm.slice(0, 3) === targetShort;
  });
}

function dateOnlyUtc(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

// Loads everything needed to resolve off-days for the given users within [startStr, endStr].
async function loadOffDayContext(prisma, userIds, startStr, endStr) {
  const ctx = { history: new Map(), dayOff: new Map(), workSwap: new Map(), rosterUsers: new Set() };
  if (!Array.isArray(userIds) || userIds.length === 0) return ctx;
  try {
    const users = await prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, departmentId: true, organization: { select: { hasRosterDuty: true, rosterDepartmentIds: true } } },
    });
    for (const u of users) {
      const rosterDeptIds = Array.isArray(u.organization?.rosterDepartmentIds) ? u.organization.rosterDepartmentIds : [];
      if (u.organization?.hasRosterDuty && u.departmentId && rosterDeptIds.includes(u.departmentId)) ctx.rosterUsers.add(u.id);
    }
  } catch (err) {
    console.error("Off-day roster lookup failed:", err.message);
  }
  try {
    const [historyRows, requests] = await Promise.all([
      prisma.rosterOffDayHistory.findMany({
        where: { userId: { in: userIds } },
        orderBy: [{ effectiveFrom: "asc" }, { createdAt: "asc" }],
        select: { userId: true, offDays: true, effectiveFrom: true },
      }),
      prisma.dayOffRequest.findMany({
        where: {
          userId: { in: userIds },
          status: "APPROVED",
          OR: [
            { offDate: { gte: dateOnlyUtc(startStr), lte: dateOnlyUtc(endStr) } },
            { workDate: { gte: dateOnlyUtc(startStr), lte: dateOnlyUtc(endStr) } },
          ],
        },
        select: { userId: true, offDate: true, workDate: true },
      }),
    ]);
    for (const row of historyRows) {
      if (!ctx.history.has(row.userId)) ctx.history.set(row.userId, []);
      ctx.history.get(row.userId).push({ from: toDateStr(row.effectiveFrom), offDays: Array.isArray(row.offDays) ? row.offDays : [] });
    }
    for (const r of requests) {
      if (!ctx.dayOff.has(r.userId)) ctx.dayOff.set(r.userId, new Set());
      ctx.dayOff.get(r.userId).add(toDateStr(r.offDate));
      if (r.workDate) {
        if (!ctx.workSwap.has(r.userId)) ctx.workSwap.set(r.userId, new Set());
        ctx.workSwap.get(r.userId).add(toDateStr(r.workDate));
      }
    }
  } catch (err) {
    // Tables not ready yet: behave exactly like before (current weekly off-days only)
    console.error("Off-day context load failed:", err.message);
  }
  return ctx;
}

// Employee-specific weekly off-days valid on dateStr ([] = none assigned).
function weeklyOffDaysOn(ctx, userId, dateStr, currentOffDays) {
  const list = ctx?.history?.get(userId);
  if (!list || list.length === 0) return Array.isArray(currentOffDays) ? currentOffDays : [];
  let chosen = list[0].offDays; // dates before the first change use the baseline row
  for (const h of list) {
    if (h.from <= dateStr) chosen = h.offDays;
    else break;
  }
  return chosen;
}

// Effective weekly list for dateStr: the employee's own list if any; otherwise organization weekends,
// except roster-department employees, whose off-days come only from the roster (none assigned = none).
function effectiveWeeklyOffDays(ctx, userId, dateStr, currentOffDays, orgWeekends) {
  const custom = weeklyOffDaysOn(ctx, userId, dateStr, currentOffDays);
  if (custom.length > 0) return custom;
  return ctx?.rosterUsers?.has(userId) ? [] : orgWeekends;
}

// Final answer: is dateStr an off-day for this employee?
function isOffDayOn(ctx, userId, dateStr, currentOffDays, orgWeekends) {
  if (ctx?.workSwap?.get(userId)?.has(dateStr)) return false;
  if (ctx?.dayOff?.get(userId)?.has(dateStr)) return true;
  return isDayInList(effectiveWeeklyOffDays(ctx, userId, dateStr, currentOffDays, orgWeekends), dayNameOf(dateStr));
}

// Organization weekly off-days. A saved list is used as-is, even an empty one
// (company with no weekly off-day). Only a missing value falls back to Friday.
function orgWeekendList(value) {
  if (!Array.isArray(value)) return ["Friday"];
  return value.filter((d) => DAY_NAMES.includes(d));
}

module.exports = {
  DAY_NAMES,
  orgWeekendList,
  toDateStr,
  todayBdStr,
  dayNameOf,
  dateOnlyUtc,
  isDayInList,
  loadOffDayContext,
  weeklyOffDaysOn,
  effectiveWeeklyOffDays,
  isOffDayOn,
};
