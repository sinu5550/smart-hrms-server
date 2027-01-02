// Push notifications (Web Push to the installed app / browser).
//
// Tables (created by schema-guard, additive only): push_vapid_keys, push_subscriptions, notification_log,
// plus organizations.notification_settings (JSONB, null = defaults).
// Nothing here edits attendance, users or any existing data: it only reads attendance and
// writes to the three notification tables above.

const webpush = require("web-push");
const { loadShiftHistory, shiftOn } = require("./shift-history");
const { publish } = require("./realtime");

const S = "hrms";

// ---------- Settings ----------

const DEFAULT_SETTINGS = {
  enabled: true,
  language: "en", // "en" | "bn"
  lateWarning: {
    enabled: true,
    threshold: 3, // warn at every 3 late days in the current month (3, 6, 9 ...)
    basis: "LATE", // "LATE" (after grace period) | "EXTREME" (extreme delay)
    notifyAdmins: false, // also tell Owner / Admin / HR
  },
  // Leave applied on the leave day itself (or later), not at least one day before
  sameDayLeave: {
    enabled: true,
  },
};

function mergeSettings(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const lw = r.lateWarning && typeof r.lateWarning === "object" ? r.lateWarning : {};
  const threshold = Number(lw.threshold);
  const sd = r.sameDayLeave && typeof r.sameDayLeave === "object" ? r.sameDayLeave : {};
  return {
    enabled: typeof r.enabled === "boolean" ? r.enabled : DEFAULT_SETTINGS.enabled,
    language: r.language === "bn" ? "bn" : "en",
    lateWarning: {
      enabled: typeof lw.enabled === "boolean" ? lw.enabled : DEFAULT_SETTINGS.lateWarning.enabled,
      threshold: Number.isInteger(threshold) && threshold >= 1 && threshold <= 31 ? threshold : DEFAULT_SETTINGS.lateWarning.threshold,
      basis: lw.basis === "EXTREME" ? "EXTREME" : "LATE",
      notifyAdmins: typeof lw.notifyAdmins === "boolean" ? lw.notifyAdmins : DEFAULT_SETTINGS.lateWarning.notifyAdmins,
    },
    sameDayLeave: {
      enabled: typeof sd.enabled === "boolean" ? sd.enabled : DEFAULT_SETTINGS.sameDayLeave.enabled,
    },
  };
}

async function getOrgSettings(prisma, organizationId) {
  try {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT notification_settings AS s FROM "${S}"."organizations" WHERE id = $1::uuid`,
      organizationId
    );
    return mergeSettings(rows?.[0]?.s);
  } catch {
    return mergeSettings(null);
  }
}

async function saveOrgSettings(prisma, organizationId, input) {
  const merged = mergeSettings(input);
  await prisma.$executeRawUnsafe(
    `UPDATE "${S}"."organizations" SET notification_settings = $2::jsonb WHERE id = $1::uuid`,
    organizationId,
    JSON.stringify(merged)
  );
  return merged;
}

// ---------- VAPID keys ----------

let vapidCache = null;

async function getVapidKeys(prisma) {
  if (vapidCache) return vapidCache;
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    vapidCache = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  } else {
    let rows = await prisma.$queryRawUnsafe(`SELECT public_key, private_key FROM "${S}"."push_vapid_keys" WHERE id = 1`);
    if (!rows.length) {
      const k = webpush.generateVAPIDKeys();
      await prisma.$executeRawUnsafe(
        `INSERT INTO "${S}"."push_vapid_keys" (id, public_key, private_key) VALUES (1, $1, $2) ON CONFLICT (id) DO NOTHING`,
        k.publicKey,
        k.privateKey
      );
      rows = await prisma.$queryRawUnsafe(`SELECT public_key, private_key FROM "${S}"."push_vapid_keys" WHERE id = 1`);
    }
    vapidCache = { publicKey: rows[0].public_key, privateKey: rows[0].private_key };
  }
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || "mailto:support@creativeboxbd.com", vapidCache.publicKey, vapidCache.privateKey);
  return vapidCache;
}

// ---------- Subscriptions ----------

async function saveSubscription(prisma, { organizationId, userId, subscription, userAgent }) {
  const endpoint = String(subscription?.endpoint || "");
  const p256dh = String(subscription?.keys?.p256dh || "");
  const auth = String(subscription?.keys?.auth || "");
  if (!/^https:\/\//.test(endpoint) || !p256dh || !auth) throw Object.assign(new Error("Invalid push subscription."), { status: 400 });
  await prisma.$executeRawUnsafe(
    `INSERT INTO "${S}"."push_subscriptions" (organization_id, user_id, endpoint, p256dh, auth, user_agent)
     VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)
     ON CONFLICT (endpoint) DO UPDATE SET organization_id = EXCLUDED.organization_id, user_id = EXCLUDED.user_id,
       p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, user_agent = EXCLUDED.user_agent, updated_at = CURRENT_TIMESTAMP`,
    organizationId || null,
    userId,
    endpoint,
    p256dh,
    auth,
    userAgent ? String(userAgent).slice(0, 300) : null
  );
}

async function removeSubscription(prisma, { userId, endpoint }) {
  await prisma.$executeRawUnsafe(
    `DELETE FROM "${S}"."push_subscriptions" WHERE endpoint = $1 AND user_id = $2::uuid`,
    String(endpoint || ""),
    userId
  );
}

async function countDevices(prisma, userId) {
  const rows = await prisma.$queryRawUnsafe(`SELECT COUNT(*)::int AS n FROM "${S}"."push_subscriptions" WHERE user_id = $1::uuid`, userId);
  return rows?.[0]?.n || 0;
}

/** Sends one notification to every device of the user. Returns how many devices received it. */
async function sendToUser(prisma, userId, payload) {
  await getVapidKeys(prisma);
  const subs = await prisma.$queryRawUnsafe(
    `SELECT id, endpoint, p256dh, auth FROM "${S}"."push_subscriptions" WHERE user_id = $1::uuid`,
    userId
  );
  let sent = 0;
  const body = JSON.stringify(payload);
  for (const s of subs) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, body, {
        TTL: 24 * 3600,
        urgency: "high",
      });
      sent += 1;
    } catch (err) {
      // Device unsubscribed / app removed: forget it
      if (err?.statusCode === 404 || err?.statusCode === 410) {
        await prisma.$executeRawUnsafe(`DELETE FROM "${S}"."push_subscriptions" WHERE id = $1::uuid`, s.id).catch(() => {});
      } else {
        console.warn("Push send failed:", err?.statusCode || "", err?.body || err?.message);
      }
    }
  }
  return sent;
}

/** Sends once per (user, kind, refKey): the log row is written first, so a warning is never repeated. */
async function sendOnce(prisma, { organizationId, userId, kind, refKey, payload }) {
  const inserted = await prisma.$executeRawUnsafe(
    `INSERT INTO "${S}"."notification_log" (organization_id, user_id, kind, ref_key, title, body)
     VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6) ON CONFLICT (user_id, kind, ref_key) DO NOTHING`,
    organizationId || null,
    userId,
    kind,
    refKey,
    payload.title,
    payload.body
  );
  if (!inserted) return null;
  try {
    publish(organizationId, "notifications", { users: [userId] });
  } catch {}
  const devices = await sendToUser(prisma, userId, payload);
  await prisma.$executeRawUnsafe(
    `UPDATE "${S}"."notification_log" SET devices = $4 WHERE user_id = $1::uuid AND kind = $2 AND ref_key = $3`,
    userId,
    kind,
    refKey,
    devices
  ).catch(() => {});
  return devices;
}

// ---------- In-app notification list ----------

async function listInbox(prisma, userId, limit = 30) {
  const n = Math.max(1, Math.min(100, Number(limit) || 30));
  const [items, unread] = await Promise.all([
    prisma.$queryRawUnsafe(
      `SELECT id, kind, title, body, read_at AS "readAt", created_at AS "createdAt"
       FROM "${S}"."notification_log" WHERE user_id = $1::uuid ORDER BY created_at DESC LIMIT ${n}`,
      userId
    ),
    prisma.$queryRawUnsafe(
      `SELECT COUNT(*)::int AS n FROM "${S}"."notification_log" WHERE user_id = $1::uuid AND read_at IS NULL`,
      userId
    ),
  ]);
  return { items, unread: unread?.[0]?.n || 0 };
}

async function markInboxRead(prisma, userId, id) {
  if (id) {
    await prisma.$executeRawUnsafe(
      `UPDATE "${S}"."notification_log" SET read_at = CURRENT_TIMESTAMP WHERE id = $1::uuid AND user_id = $2::uuid AND read_at IS NULL`,
      id,
      userId
    );
  } else {
    await prisma.$executeRawUnsafe(
      `UPDATE "${S}"."notification_log" SET read_at = CURRENT_TIMESTAMP WHERE user_id = $1::uuid AND read_at IS NULL`,
      userId
    );
  }
}

// ---------- Messages ----------

const BN_DIGITS = "০১২৩৪৫৬৭৮৯";
const bnNum = (n) => String(n).replace(/\d/g, (d) => BN_DIGITS[d]);
const MONTHS_EN = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MONTHS_BN = ["জানুয়ারি", "ফেব্রুয়ারি", "মার্চ", "এপ্রিল", "মে", "জুন", "জুলাই", "আগস্ট", "সেপ্টেম্বর", "অক্টোবর", "নভেম্বর", "ডিসেম্বর"];

function lateWarningMessage(lang, basis, count, monthIdx) {
  const extreme = basis === "EXTREME";
  if (lang === "bn") {
    return {
      title: extreme ? "অতিরিক্ত দেরির সতর্কবার্তা" : "দেরিতে উপস্থিতির সতর্কবার্তা",
      body: `${MONTHS_BN[monthIdx]} মাসে আপনি ${bnNum(count)} দিন ${extreme ? "অতিরিক্ত দেরিতে" : "দেরিতে"} অফিসে এসেছেন। অনুগ্রহ করে সময়মতো উপস্থিত হোন।`,
    };
  }
  return {
    title: extreme ? "Extreme delay warning" : "Late attendance warning",
    body: `You have been ${extreme ? "extremely late" : "late"} ${count} day${count === 1 ? "" : "s"} in ${MONTHS_EN[monthIdx]}. Please be on time.`,
  };
}

function adminLateMessage(lang, basis, list, monthIdx) {
  const extreme = basis === "EXTREME";
  const shown = list.slice(0, 6);
  const more = list.length - shown.length;
  if (lang === "bn") {
    const names = shown.map((x) => `${x.name} (${bnNum(x.count)} দিন)`).join(", ");
    return {
      title: `${extreme ? "অতিরিক্ত দেরির" : "দেরির"} সতর্কবার্তা পাঠানো হয়েছে: ${bnNum(list.length)} জন`,
      body: `${MONTHS_BN[monthIdx]}: ${names}${more > 0 ? ` এবং আরও ${bnNum(more)} জন` : ""}`,
    };
  }
  const names = shown.map((x) => `${x.name} (${x.count} days)`).join(", ");
  return {
    title: `${extreme ? "Extreme delay" : "Late"} warning sent to ${list.length} employee${list.length === 1 ? "" : "s"}`,
    body: `${MONTHS_EN[monthIdx]}: ${names}${more > 0 ? ` and ${more} more` : ""}`,
  };
}

function sameDayLeaveMessage(lang, dateStr) {
  const [, m, d] = dateStr.split("-").map(Number);
  if (lang === "bn") {
    return {
      title: "ছুটির আবেদন: সতর্কবার্তা",
      body: `আপনি ${bnNum(d)} ${MONTHS_BN[m - 1]} তারিখের ছুটির আবেদন সেই দিনই করেছেন। আগের দিন কেন জানাননি? নিয়ম অনুযায়ী অন্তত এক দিন আগে আবেদন করতে হয়, তাই আপনার আবেদনটি বাতিল হতে পারে।`,
    };
  }
  return {
    title: "Leave application warning",
    body: `You applied for leave on ${d} ${MONTHS_EN[m - 1]} on the same day. Why did you not inform us a day earlier? Leave must be applied for at least one day before, so your application may be rejected.`,
  };
}

function testMessage(lang) {
  return lang === "bn"
    ? { title: "টেস্ট নোটিফিকেশন", body: "নোটিফিকেশন ঠিকমতো কাজ করছে।" }
    : { title: "Test notification", body: "Notifications are working on this device." };
}

const basePayload = (msg, extra = {}) => ({
  ...msg,
  icon: "/icons/icon-192x192.png",
  badge: "/icons/icon-192x192.png",
  url: "/portal/attendance",
  vibrate: [200, 100, 200, 100, 300],
  requireInteraction: true,
  ...extra,
});

// ---------- Late warning job ----------

// Employment statuses that count in attendance (same rule as the reports), e.g. ACTIVE, ON_PROBATION, INTERN
async function attendanceStatuses(prisma, organizationId) {
  let codes = ["ACTIVE", "ON_PROBATION", "INTERN"];
  try {
    const cfg = await prisma.$queryRawUnsafe(
      `SELECT code, count_in_attendance AS "countInAttendance" FROM "${S}"."employment_status_configs" WHERE organization_id = $1::uuid`,
      organizationId
    );
    const eligible = (cfg || []).filter((c) => c.countInAttendance).map((c) => c.code);
    if (eligible.length) codes = eligible;
  } catch {}
  if (!codes.includes("ACTIVE")) codes.push("ACTIVE");
  return codes;
}

const bdToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(new Date());

/** Late (and extreme) day counts this month per user, with the same rules as the attendance monitor. */
async function monthLateCounts(prisma, organizationId, userIds, monthStr) {
  const [y, m] = monthStr.split("-").map(Number);
  const start = new Date(Date.UTC(y, m - 1, 1));
  const end = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));
  const [records, users, defaultShift] = await Promise.all([
    prisma.attendance.findMany({
      where: { userId: { in: userIds }, date: { gte: start, lte: end } },
      select: { userId: true, date: true, checkInTime: true },
    }),
    prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, shift: true } }),
    prisma.officeSetting.findFirst({ where: { organizationId, isDefault: true } }).then(
      (s) => s || prisma.officeSetting.findFirst({ where: { organizationId } })
    ),
  ]);
  const userShift = new Map(users.map((u) => [u.id, u.shift]));
  const hist = await loadShiftHistory(prisma, organizationId, userIds);
  const counts = new Map(); // userId -> { late:Set, extreme:Set }
  for (const r of records) {
    if (!r.checkInTime) continue;
    const dateStr = new Date(r.date).toISOString().slice(0, 10);
    const shift = shiftOn(hist, r.userId, dateStr, userShift.get(r.userId), defaultShift);
    if (!shift?.startTime) continue;
    const [sh, sm] = shift.startTime.split(":").map(Number);
    const grace = shift.gracePeriodMinutes ?? 30;
    const ci = new Date(r.checkInTime);
    const delay = ((ci.getUTCHours() + 6) % 24) * 60 + ci.getUTCMinutes() - (sh * 60 + sm);
    if (delay <= grace) continue;
    if (!counts.has(r.userId)) counts.set(r.userId, { late: new Set(), extreme: new Set() });
    const c = counts.get(r.userId);
    c.late.add(dateStr);
    if (delay >= (shift.extremeDelayMinutes ?? 60)) c.extreme.add(dateStr);
  }
  return counts;
}

async function runLateWarnings(prisma) {
  const today = bdToday();
  const monthStr = today.slice(0, 7);
  const monthIdx = Number(today.slice(5, 7)) - 1;
  const orgs = await prisma.$queryRawUnsafe(`SELECT id, notification_settings AS s FROM "${S}"."organizations"`);
  for (const org of orgs) {
    const settings = mergeSettings(org.s);
    if (!settings.enabled || !settings.lateWarning.enabled) continue;
    try {
      const { threshold, basis, notifyAdmins } = settings.lateWarning;
      const statuses = await attendanceStatuses(prisma, org.id);

      const admins = notifyAdmins
        ? await prisma.user.findMany({
            where: { organizationId: org.id, role: { in: ["OWNER", "ADMIN", "HR"] }, status: { in: statuses } },
            select: { id: true },
          })
        : [];

      const employees = await prisma.user.findMany({
        where: {
          organizationId: org.id,
          status: { in: statuses },
          attendanceExempt: false,
          role: { not: "OWNER" },
        },
        select: { id: true, fullName: true, employeeId: true },
      });
      if (!employees.length) continue;

      const counts = await monthLateCounts(prisma, org.id, employees.map((e) => e.id), monthStr);
      const kind = basis === "EXTREME" ? "LATE_WARNING_EXTREME" : "LATE_WARNING";
      const newlyWarned = [];
      for (const emp of employees) {
        const c = counts.get(emp.id);
        const n = c ? (basis === "EXTREME" ? c.extreme.size : c.late.size) : 0;
        if (n < threshold) continue;
        // A new warning every time another "threshold" late days pile up this month: 3, 6, 9 ...
        const level = Math.floor(n / threshold) * threshold;
        // Saved in the employee's in-app notification list; also pushed to their devices (if any)
        const sent = await sendOnce(prisma, {
          organizationId: org.id,
          userId: emp.id,
          kind,
          refKey: `${monthStr}:${level}`,
          payload: basePayload(lateWarningMessage(settings.language, basis, n, monthIdx), { tag: `${kind}-${monthStr}-${level}` }),
        });
        if (sent !== null) newlyWarned.push({ name: emp.fullName, count: n });
      }
      // Owner / Admin / HR: one summary notification per check (not one per employee)
      if (admins.length && newlyWarned.length) {
        newlyWarned.sort((x, y) => y.count - x.count);
        const stamp = Date.now();
        for (const a of admins) {
          await sendOnce(prisma, {
            organizationId: org.id,
            userId: a.id,
            kind: `${kind}_ADMIN`,
            refKey: `${monthStr}:summary:${stamp}`,
            payload: basePayload(adminLateMessage(settings.language, basis, newlyWarned, monthIdx), {
              tag: `${kind}-ADMIN-${stamp}`,
              url: "/admin/attendance",
            }),
          });
        }
      }
    } catch (err) {
      console.warn("Late warning job failed for org", org.id, err.message);
    }
  }
}

// ---------- Same-day leave warning ----------

const toDateStr = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v || "").slice(0, 10));
const bdDateOf = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(new Date(d));

// Earliest leave day of a request (specific dates if chosen, else the start date)
function firstLeaveDay(row) {
  const list = Array.isArray(row.leave_dates) ? row.leave_dates.filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(String(x))) : [];
  return list.length ? list.map(String).sort()[0] : toDateStr(row.start_date);
}

/**
 * Warns employees whose leave application was submitted on (or after) the first leave day,
 * i.e. not at least one day before. Only sends a notification: the leave itself is not changed,
 * approve / reject stays manual. Each application is warned once (notification_log unique key).
 */
async function runSameDayLeaveWarnings(prisma, onlyLeaveId) {
  const rows = onlyLeaveId
    ? await prisma.$queryRawUnsafe(
        `SELECT id, organization_id, user_id, start_date, leave_dates, created_at, status FROM "${S}"."leave_requests" WHERE id = $1::uuid`,
        onlyLeaveId
      )
    : await prisma.$queryRawUnsafe(
        `SELECT id, organization_id, user_id, start_date, leave_dates, created_at, status FROM "${S}"."leave_requests"
         WHERE created_at >= NOW() - INTERVAL '36 hours'`
      );
  const settingsCache = new Map();
  for (const row of rows) {
    try {
      if (!row.organization_id || row.status === "CANCELLED") continue;
      const first = firstLeaveDay(row);
      if (!first || bdDateOf(row.created_at) < first) continue; // applied at least one day before: fine
      if (!settingsCache.has(row.organization_id)) settingsCache.set(row.organization_id, await getOrgSettings(prisma, row.organization_id));
      const settings = settingsCache.get(row.organization_id);
      if (!settings.enabled || !settings.sameDayLeave.enabled) continue;
      await sendOnce(prisma, {
        organizationId: row.organization_id,
        userId: row.user_id,
        kind: "LEAVE_SAME_DAY",
        refKey: row.id,
        payload: basePayload(sameDayLeaveMessage(settings.language, first), { tag: `LEAVE_SAME_DAY-${row.id}`, url: "/portal/leave" }),
      });
    } catch (err) {
      console.warn("Same-day leave warning failed for", row.id, err.message);
    }
  }
}

/**
 * Admin "Send now" for same-day leave: every PENDING application of the last 30 days that was
 * submitted on (or after) its first leave day. Already warned = pushed again (no duplicate in the
 * list); not yet warned = added to the list and pushed. The leave itself is never changed.
 */
async function sendSameDayLeaveNow(prisma, organizationId) {
  const settings = await getOrgSettings(prisma, organizationId);
  const rows = await prisma.$queryRawUnsafe(
    `SELECT l.id, l.user_id, l.start_date, l.leave_dates, l.created_at, u.full_name, u.employee_id
     FROM "${S}"."leave_requests" l JOIN "${S}"."users" u ON u.id = l.user_id
     WHERE l.organization_id = $1::uuid AND l.status = 'PENDING' AND l.created_at >= NOW() - INTERVAL '30 days'
     ORDER BY l.created_at DESC`,
    organizationId
  );
  const results = [];
  for (const row of rows) {
    const first = firstLeaveDay(row);
    if (!first || bdDateOf(row.created_at) < first) continue;
    const payload = basePayload(sameDayLeaveMessage(settings.language, first), { tag: `LEAVE_SAME_DAY-${row.id}`, url: "/portal/leave" });
    const existing = await prisma.$queryRawUnsafe(
      `SELECT 1 FROM "${S}"."notification_log" WHERE user_id = $1::uuid AND kind = 'LEAVE_SAME_DAY' AND ref_key = $2`,
      row.user_id,
      row.id
    );
    const devices = existing.length
      ? await sendToUser(prisma, row.user_id, payload)
      : await sendOnce(prisma, { organizationId, userId: row.user_id, kind: "LEAVE_SAME_DAY", refKey: row.id, payload });
    results.push({ name: row.full_name, employeeId: row.employee_id, date: first, devices: devices || 0 });
  }
  return { results };
}

/**
 * Admin "Send now": sends the current late warning to every employee who is already over the limit
 * this month. A warning already in the list is pushed again (no duplicate in the list); a new one is added.
 */
async function sendLateWarningsNow(prisma, organizationId) {
  const settings = await getOrgSettings(prisma, organizationId);
  const today = bdToday();
  const monthStr = today.slice(0, 7);
  const monthIdx = Number(today.slice(5, 7)) - 1;
  const { threshold, basis } = settings.lateWarning;
  const kind = basis === "EXTREME" ? "LATE_WARNING_EXTREME" : "LATE_WARNING";
  const employees = await prisma.user.findMany({
    where: { organizationId, status: { in: await attendanceStatuses(prisma, organizationId) }, attendanceExempt: false, role: { not: "OWNER" } },
    select: { id: true, fullName: true, employeeId: true },
  });
  const results = [];
  if (!employees.length) return { results, threshold, basis };
  const counts = await monthLateCounts(prisma, organizationId, employees.map((e) => e.id), monthStr);
  for (const emp of employees) {
    const c = counts.get(emp.id);
    const n = c ? (basis === "EXTREME" ? c.extreme.size : c.late.size) : 0;
    if (n < threshold) continue;
    const level = Math.floor(n / threshold) * threshold;
    const refKey = `${monthStr}:${level}`;
    const payload = basePayload(lateWarningMessage(settings.language, basis, n, monthIdx), { tag: `${kind}-${monthStr}-${level}` });
    const existing = await prisma.$queryRawUnsafe(
      `SELECT 1 FROM "${S}"."notification_log" WHERE user_id = $1::uuid AND kind = $2 AND ref_key = $3`,
      emp.id,
      kind,
      refKey
    );
    const devices = existing.length
      ? await sendToUser(prisma, emp.id, payload)
      : await sendOnce(prisma, { organizationId, userId: emp.id, kind, refKey, payload });
    results.push({ name: emp.fullName, employeeId: emp.employeeId, late: n, devices: devices || 0 });
  }
  results.sort((a, b) => b.late - a.late);
  return { results, threshold, basis };
}

/** When a device turns push on, deliver the user's unread notifications of the last 7 days to it. */
async function deliverPendingToDevice(prisma, userId, subscription) {
  try {
    await getVapidKeys(prisma);
    const rows = await prisma.$queryRawUnsafe(
      `SELECT kind, title, body FROM "${S}"."notification_log"
       WHERE user_id = $1::uuid AND read_at IS NULL AND kind <> 'TEST' AND created_at > NOW() - INTERVAL '7 days'
       ORDER BY created_at DESC LIMIT 3`,
      userId
    );
    for (const r of rows) {
      const payload = basePayload({ title: r.title, body: r.body }, {
        tag: `pending-${r.kind}-${r.title}`,
        url: String(r.kind).endsWith("_ADMIN") ? "/admin/attendance" : "/portal/attendance",
      });
      await webpush
        .sendNotification({ endpoint: subscription.endpoint, keys: subscription.keys }, JSON.stringify(payload), { TTL: 24 * 3600, urgency: "high" })
        .catch(() => {});
    }
  } catch (err) {
    console.warn("Pending notification delivery failed:", err.message);
  }
}

let jobTimer = null;
function startNotificationJobs(prisma, ready) {
  if (jobTimer) return;
  const run = async () => {
    try {
      await ready;
      await runLateWarnings(prisma);
    } catch (err) {
      console.warn("Notification job failed:", err.message);
    }
    try {
      await runSameDayLeaveWarnings(prisma);
    } catch (err) {
      console.warn("Same-day leave job failed:", err.message);
    }
  };
  setTimeout(run, 90 * 1000);
  jobTimer = setInterval(run, 15 * 60 * 1000);
}

module.exports = {
  DEFAULT_SETTINGS,
  mergeSettings,
  getOrgSettings,
  saveOrgSettings,
  getVapidKeys,
  saveSubscription,
  removeSubscription,
  countDevices,
  sendToUser,
  testMessage,
  basePayload,
  runLateWarnings,
  runSameDayLeaveWarnings,
  sendSameDayLeaveNow,
  sendLateWarningsNow,
  deliverPendingToDevice,
  sendOnce,
  listInbox,
  markInboxRead,
  monthLateCounts,
  startNotificationJobs,
};
