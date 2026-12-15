// Organization holiday calendar.
// A holiday is either a one-time date / date range, or a yearly holiday (isRecurring)
// that repeats on the same month/day every year, starting from the year it was first set.
// Earlier years are never touched, so past reports stay the same.

const MAX_SPAN_DAYS = 366;

const ymd = (d) => d.toISOString().slice(0, 10);
const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

// rows: [{ fromDate, toDate, title, isRecurring }] -> Map("YYYY-MM-DD" -> title), limited to [startStr, endStr]
function expandHolidays(rows, startStr, endStr) {
  const map = new Map();
  const put = (from, spanDays, title) => {
    const d = new Date(from);
    for (let i = 0; i <= spanDays; i++) {
      const s = ymd(d);
      if (s > endStr) break;
      if (s >= startStr && !map.has(s)) map.set(s, title);
      d.setUTCDate(d.getUTCDate() + 1);
    }
  };

  for (const h of rows || []) {
    const from = new Date(h.fromDate);
    const to = new Date(h.toDate);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to < from) continue;
    const span = Math.min(MAX_SPAN_DAYS, Math.round((to.getTime() - from.getTime()) / 86400000));

    if (!h.isRecurring) {
      put(from, span, h.title);
      continue;
    }

    const m = from.getUTCMonth();
    const day = from.getUTCDate();
    const firstYear = from.getUTCFullYear();
    const y0 = Math.max(firstYear, Number(startStr.slice(0, 4)) - 1);
    const y1 = Number(endStr.slice(0, 4));
    for (let y = y0; y <= y1; y++) {
      if (m === 1 && day === 29 && !isLeap(y)) continue;
      put(new Date(Date.UTC(y, m, day)), span, h.title);
    }
  }
  return map;
}

// Holidays of an organization between two dates (inclusive), as Map("YYYY-MM-DD" -> title).
// Never throws: on any error it returns an empty map so reports keep working.
async function loadHolidayMap(prisma, organizationId, startStr, endStr) {
  try {
    const startUtc = new Date(`${startStr}T00:00:00.000Z`);
    const endUtc = new Date(`${endStr}T00:00:00.000Z`);
    const rows = await prisma.holiday.findMany({
      where: {
        organizationId,
        OR: [{ fromDate: { lte: endUtc }, toDate: { gte: startUtc } }, { isRecurring: true }],
      },
      select: { fromDate: true, toDate: true, title: true, isRecurring: true },
      orderBy: { fromDate: "asc" },
    });
    return expandHolidays(rows, startStr, endStr);
  } catch (err) {
    console.error("[holidays] load failed:", err.message);
    return new Map();
  }
}

module.exports = { expandHolidays, loadHolidayMap };
