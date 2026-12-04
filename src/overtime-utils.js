// Overtime helpers shared by portal, admin reports and device punch sync.
//
// Times are handled as "minutes of the local (Asia/Dhaka) day". A checkout after
// midnight (e.g. 12:20 AM = 20) still belongs to the previous day's duty when it
// happens before the organization's attendance day cutoff (Settings > "New
// Attendance Day Start Time", e.g. 06:00 AM), so it is moved to the next day
// (20 -> 1460) before it is compared with the shift end.

async function getOrgCutoffMins(prisma, organizationId) {
  try {
    const org = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { dayCutoffHour: true },
    });
    return (org?.dayCutoffHour ?? 6) * 60;
  } catch {
    return 6 * 60;
  }
}

function adjustCheckoutMins(checkOutMins, shiftEndMins, shiftStartMins, cutoffMins) {
  const DAY = 24 * 60;
  // Overnight shift (e.g. 20:00 - 05:00): unchanged existing behaviour
  if (shiftEndMins >= DAY) {
    return checkOutMins < shiftStartMins ? checkOutMins + DAY : checkOutMins;
  }
  // Day shift: a checkout after midnight but before the day cutoff is a continuation of the same duty
  if (checkOutMins < cutoffMins && checkOutMins < shiftStartMins) {
    return checkOutMins + DAY;
  }
  return checkOutMins;
}

module.exports = { getOrgCutoffMins, adjustCheckoutMins };
