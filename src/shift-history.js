// Employee shift history (additive table "employee_shift_history").
//
// Every shift change is stored as "from this date, this employee works this shift".
// Reports use the shift that applied on each date instead of today's shift.
// The very first row of an employee (BASELINE, from 2000-01-01) holds the shift
// they had before any recorded change. Nothing here edits users or attendance rows.

const BASELINE_DATE = "2000-01-01";

const todayBd = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(new Date());
const toDateStr = (d) => (typeof d === "string" ? d.slice(0, 10) : new Date(d).toISOString().slice(0, 10));

/**
 * Loads history for the given employees plus all shifts of the organization.
 * If the table is not available for any reason, returns an empty context so every
 * caller falls back to the employee's current shift (the previous behaviour).
 */
async function loadShiftHistory(prisma, organizationId, userIds) {
  const ctx = { rows: new Map(), shifts: new Map(), overrides: new Map() };
  const ids = Array.from(new Set((userIds || []).filter(Boolean)));
  if (!ids.length) return ctx;
  try {
    const [rows, shifts] = await Promise.all([
      prisma.employeeShiftHistory.findMany({
        where: { userId: { in: ids } },
        orderBy: { effectiveFrom: "asc" },
        select: { userId: true, shiftId: true, effectiveFrom: true },
      }),
      prisma.officeSetting.findMany({ where: { organizationId } }),
    ]);
    shifts.forEach((s) => ctx.shifts.set(s.id, s));
    rows.forEach((r) => {
      if (!ctx.rows.has(r.userId)) ctx.rows.set(r.userId, []);
      ctx.rows.get(r.userId).push({ from: toDateStr(r.effectiveFrom), shiftId: r.shiftId });
    });
  } catch (err) {
    console.warn("Shift history unavailable, using current shifts:", err.message);
  }
  // Approved emergency shift changes: that employee works the requested shift on that one date only
  try {
    const emergencies = await prisma.rosterShiftRequest.findMany({
      where: { userId: { in: ids }, status: "APPROVED", requestType: "EMERGENCY" },
      select: { userId: true, targetShiftId: true, effectiveDate: true },
    });
    if (emergencies.length && !ctx.shifts.size) {
      const shifts = await prisma.officeSetting.findMany({ where: { organizationId } });
      shifts.forEach((s) => ctx.shifts.set(s.id, s));
    }
    emergencies.forEach((e) => {
      if (!ctx.overrides.has(e.userId)) ctx.overrides.set(e.userId, new Map());
      ctx.overrides.get(e.userId).set(toDateStr(e.effectiveDate), e.targetShiftId);
    });
  } catch (err) {
    console.warn("Emergency shift overrides unavailable:", err.message);
  }
  return ctx;
}

/** The shift that applied to an employee on dateStr (YYYY-MM-DD). */
function shiftOn(ctx, userId, dateStr, currentShift, defaultShift) {
  const overrideId = ctx?.overrides?.get(userId)?.get(dateStr);
  if (overrideId && ctx.shifts.get(overrideId)) return ctx.shifts.get(overrideId);
  const list = ctx?.rows?.get(userId);
  if (list && list.length) {
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].from <= dateStr) {
        const s = list[i].shiftId ? ctx.shifts.get(list[i].shiftId) : null;
        // No shift on that row means "organization default" (same as an empty user shift)
        return s || defaultShift || currentShift || null;
      }
    }
  }
  return currentShift || defaultShift || null;
}

/** Start / duty / grace / extreme-delay numbers of a shift, with the same defaults the reports used before. */
function shiftParams(shift) {
  const p = { startMins: 9 * 60, endMins: 18 * 60, dutyMins: 8 * 60, grace: 30, extreme: shift?.extremeDelayMinutes ?? 60 };
  if (shift?.startTime && shift?.endTime) {
    const [sh, sm] = shift.startTime.split(":").map(Number);
    const [eh, em] = shift.endTime.split(":").map(Number);
    let diff = eh * 60 + em - (sh * 60 + sm);
    if (diff <= 0) diff += 24 * 60; // overnight shift
    p.dutyMins = Math.max(60, diff);
    p.startMins = sh * 60 + sm;
    p.endMins = eh * 60 + em;
    p.grace = shift.gracePeriodMinutes ?? 30;
  }
  return p;
}

/**
 * Records a shift change. Never throws (the shift change itself must not fail because of history).
 * - Adds the BASELINE row with the old shift if the employee has no history yet.
 * - One row per employee per date: a second change on the same date replaces that day's row.
 */
async function recordShiftChange(prisma, { organizationId, userId, oldShiftId, newShiftId, effectiveFrom, source, sourceRef, createdById, note }) {
  try {
    const from = effectiveFrom ? toDateStr(effectiveFrom) : todayBd();
    const oldId = oldShiftId || null;
    const newId = newShiftId || null;

    const count = await prisma.employeeShiftHistory.count({ where: { userId } });
    if (count === 0) {
      if (oldId === newId) return;
      await prisma.employeeShiftHistory.create({
        data: {
          organizationId: organizationId || null,
          userId,
          shiftId: oldId,
          effectiveFrom: new Date(BASELINE_DATE),
          source: "BASELINE",
          note: "Shift before the first recorded change",
        },
      });
    }

    await prisma.employeeShiftHistory.upsert({
      where: { userId_effectiveFrom: { userId, effectiveFrom: new Date(from) } },
      update: { shiftId: newId, source, sourceRef: sourceRef || null, createdById: createdById || null, note: note || null },
      create: {
        organizationId: organizationId || null,
        userId,
        shiftId: newId,
        effectiveFrom: new Date(from),
        source,
        sourceRef: sourceRef || null,
        createdById: createdById || null,
        note: note || null,
      },
    });
  } catch (err) {
    console.warn("Shift history record failed (shift change kept):", err.message);
  }
}

module.exports = { BASELINE_DATE, loadShiftHistory, shiftOn, shiftParams, recordShiftChange };
