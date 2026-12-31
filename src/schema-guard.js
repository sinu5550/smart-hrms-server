// Additive-only schema guard.
//
// Adds the few new nullable / defaulted columns needed by the Work-From-Home
// and Leave Application features. It NEVER drops, renames or rewrites existing
// columns or rows. Each column is checked in information_schema first and only
// created when missing, so running it repeatedly is a cheap no-op.

const SCHEMA = "hrms";

const ADDITIVE_COLUMNS = [
  // organizations.notification_settings: push notification preferences (null = defaults)
  { table: "organizations", column: "notification_settings", ddl: "JSONB" },
  // roster_shift_requests.request_type: REGULAR = permanent shift change, EMERGENCY = shift for that one date only
  { table: "roster_shift_requests", column: "request_type", ddl: "VARCHAR(20) NOT NULL DEFAULT 'REGULAR'" },
  // organizations.round_the_clock: 24/7 duty company (no day cutoff, attendance day = calendar day)
  { table: "organizations", column: "round_the_clock", ddl: "BOOLEAN NOT NULL DEFAULT false" },
  // organizations.remote_location_required: remote (WFH) employees must share GPS location to check in
  { table: "organizations", column: "remote_location_required", ddl: "BOOLEAN NOT NULL DEFAULT false" },
  // holidays.is_recurring: yearly holiday (same month/day every year from the year it was set)
  { table: "holidays", column: "is_recurring", ddl: "BOOLEAN NOT NULL DEFAULT false" },
  // users.work_mode: OFFICE (default for everyone incl. existing employees) | REMOTE
  { table: "users", column: "work_mode", ddl: "VARCHAR(20) NOT NULL DEFAULT 'OFFICE'" },
  // leave_requests: specific non-contiguous dates (e.g. exam routine), handover & contact
  { table: "leave_requests", column: "leave_dates", ddl: "JSONB" },
  { table: "leave_requests", column: "handover_to_id", ddl: "UUID" },
  { table: "leave_requests", column: "handover_note", ddl: "TEXT" },
  { table: "leave_requests", column: "contact_during_leave", ddl: "TEXT" },
  // leave_requests: cancellation audit (full or specific dates cancelled after approval)
  { table: "leave_requests", column: "cancelled_dates", ddl: "JSONB" },
  { table: "leave_requests", column: "cancel_note", ddl: "TEXT" },
  { table: "leave_requests", column: "cancelled_by_id", ddl: "UUID" },
  { table: "leave_requests", column: "cancelled_at", ddl: "TIMESTAMP(3)" },
  // Employee self-registration: joining date (may be earlier than the registration date)
  { table: "employee_registrations", column: "joining_date", ddl: "DATE" },
  // Payroll: organization-level payroll rules (JSON, defaults applied in code)
  { table: "organizations", column: "payroll_settings", ddl: "JSONB" },
  // Payroll: extra salary setup fields
  { table: "salary_structures", column: "other_allowance", ddl: "DECIMAL(12,2) NOT NULL DEFAULT 0" },
  { table: "salary_structures", column: "payment_mode", ddl: "VARCHAR(20) NOT NULL DEFAULT 'CASH'" },
  { table: "salary_structures", column: "bank_name", ddl: "TEXT" },
  { table: "salary_structures", column: "bank_account_no", ddl: "TEXT" },
  { table: "salary_structures", column: "ot_eligible", ddl: "BOOLEAN NOT NULL DEFAULT TRUE" },
  { table: "salary_structures", column: "tax_monthly", ddl: "DECIMAL(12,2) NOT NULL DEFAULT 0" },
  { table: "salary_structures", column: "pf_percent", ddl: "DECIMAL(5,2) NOT NULL DEFAULT 0" },
  // Payroll: payslip calculation snapshot, manual overrides and approval of overtime
  { table: "payroll_slips", column: "run_id", ddl: "UUID" },
  { table: "payroll_slips", column: "breakdown", ddl: "JSONB" },
  { table: "payroll_slips", column: "overrides", ddl: "JSONB" },
  { table: "payroll_slips", column: "ot_amount", ddl: "DECIMAL(12,2) NOT NULL DEFAULT 0" },
  { table: "payroll_slips", column: "ot_approved", ddl: "BOOLEAN NOT NULL DEFAULT FALSE" },
  { table: "payroll_slips", column: "total_earnings", ddl: "DECIMAL(12,2) NOT NULL DEFAULT 0" },
  { table: "payroll_slips", column: "total_deductions", ddl: "DECIMAL(12,2) NOT NULL DEFAULT 0" },
  { table: "payroll_slips", column: "loan_applied", ddl: "BOOLEAN NOT NULL DEFAULT FALSE" },
  // Shifts: extreme delay threshold, counted from shift start (grace not added)
  { table: "office_settings", column: "extreme_delay_minutes", ddl: "INTEGER NOT NULL DEFAULT 60" },
  // Attendance: when an admin manually adjusted the record (rows adjusted from now on are highlighted).
  // Older manual adjustments stay NULL on purpose (not highlighted).
  {
    table: "attendances",
    column: "manual_adjusted_at",
    ddl: "TIMESTAMP(3)",
    // One time, when the column is added: mark manual adjustments made since 15 Dec 2026 11:56 (Dhaka) = 05:56 UTC
    seed: `UPDATE "${SCHEMA}"."attendances" SET "manual_adjusted_at" = "updated_at"
           WHERE "manual_adjusted_at" IS NULL AND "updated_at" >= TIMESTAMP '2026-12-15 05:56:00'
             AND ("punch_in_address" LIKE 'Manual Adjustment:%' OR "punch_in_address" = 'Manual HR Entry' OR "punch_in_device_type" = 'MANUAL_ENTRY')`,
  },
  { table: "attendances", column: "manual_adjusted_by_id", ddl: "UUID" },
];

// New tables (created only when missing; never altered or dropped)
const ADDITIVE_TABLES = [
  {
    // Web push (VAPID) key pair, generated once on first start
    table: "push_vapid_keys",
    ddl: `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."push_vapid_keys" (
      "id" INT PRIMARY KEY DEFAULT 1,
      "public_key" TEXT NOT NULL,
      "private_key" TEXT NOT NULL,
      "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
  },
  {
    // Devices (installed app / browser) that accepted push notifications
    table: "push_subscriptions",
    ddl: `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."push_subscriptions" (
      "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      "organization_id" UUID,
      "user_id" UUID NOT NULL REFERENCES "${SCHEMA}"."users"("id") ON DELETE CASCADE,
      "endpoint" TEXT NOT NULL,
      "p256dh" TEXT NOT NULL,
      "auth" TEXT NOT NULL,
      "user_agent" TEXT,
      "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    indexes: [
      `CREATE UNIQUE INDEX IF NOT EXISTS "push_subscriptions_endpoint_key" ON "${SCHEMA}"."push_subscriptions" ("endpoint")`,
      `CREATE INDEX IF NOT EXISTS "push_subscriptions_user_id_idx" ON "${SCHEMA}"."push_subscriptions" ("user_id")`,
    ],
  },
  {
    // Notifications already sent (so the same warning is never sent twice)
    table: "notification_log",
    ddl: `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."notification_log" (
      "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      "organization_id" UUID,
      "user_id" UUID NOT NULL,
      "kind" VARCHAR(40) NOT NULL,
      "ref_key" VARCHAR(120) NOT NULL,
      "title" TEXT,
      "body" TEXT,
      "devices" INT NOT NULL DEFAULT 0,
      "read_at" TIMESTAMP(3),
      "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    indexes: [
      `CREATE UNIQUE INDEX IF NOT EXISTS "notification_log_user_kind_ref_key" ON "${SCHEMA}"."notification_log" ("user_id", "kind", "ref_key")`,
      // In-app notification list: read state (added to tables created before it existed)
      `ALTER TABLE "${SCHEMA}"."notification_log" ADD COLUMN IF NOT EXISTS "read_at" TIMESTAMP(3)`,
      `CREATE INDEX IF NOT EXISTS "notification_log_user_created_idx" ON "${SCHEMA}"."notification_log" ("user_id", "created_at")`,
    ],
  },
  {
    // Employee shift history: which shift applied from which date (reports use the shift of each day)
    table: "employee_shift_history",
    ddl: `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."employee_shift_history" (
      "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      "organization_id" UUID,
      "user_id" UUID NOT NULL,
      "shift_id" UUID,
      "effective_from" DATE NOT NULL,
      "source" VARCHAR(30) NOT NULL DEFAULT 'ADMIN_EDIT',
      "source_ref" VARCHAR(64),
      "note" TEXT,
      "created_by_id" UUID,
      "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    indexes: [
      `CREATE UNIQUE INDEX IF NOT EXISTS "employee_shift_history_user_id_effective_from_key" ON "${SCHEMA}"."employee_shift_history" ("user_id", "effective_from")`,
      `CREATE INDEX IF NOT EXISTS "employee_shift_history_organization_id_idx" ON "${SCHEMA}"."employee_shift_history" ("organization_id")`,
    ],
    // Runs once, right after the table is created. Only INSERTs into the new table (reads users / roster requests).
    seed: [
      // 1) Starting point for every employee: the shift they have today
      `INSERT INTO "${SCHEMA}"."employee_shift_history" ("organization_id", "user_id", "shift_id", "effective_from", "source", "note")
       SELECT u."organization_id", u."id", u."shift_id", DATE '2000-01-01', 'BASELINE', 'Shift at the time history tracking started'
       FROM "${SCHEMA}"."users" u
       ON CONFLICT ("user_id", "effective_from") DO NOTHING`,
      // 2) Approved roster shift changes already in the database
      `INSERT INTO "${SCHEMA}"."employee_shift_history" ("organization_id", "user_id", "shift_id", "effective_from", "source", "source_ref", "created_by_id", "note")
       SELECT r."organization_id", r."user_id", r."target_shift_id", r."effective_date", 'ROSTER_REQUEST', r."id"::text, r."actioned_by_id", 'Approved roster shift request'
       FROM "${SCHEMA}"."roster_shift_requests" r
       WHERE r."status" = 'APPROVED'
       ON CONFLICT ("user_id", "effective_from") DO NOTHING`,
    ],
  },
  {
    // One payroll run per organization per month (DRAFT -> APPROVED -> DISBURSED)
    table: "payroll_runs",
    ddl: `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."payroll_runs" (
      "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      "organization_id" UUID NOT NULL,
      "year" INT NOT NULL,
      "month" INT NOT NULL,
      "status" VARCHAR(20) NOT NULL DEFAULT 'DRAFT',
      "settings_snapshot" JSONB,
      "totals" JSONB,
      "note" TEXT,
      "generated_by_id" UUID,
      "generated_at" TIMESTAMP(3),
      "approved_by_id" UUID,
      "approved_at" TIMESTAMP(3),
      "disbursed_by_id" UUID,
      "disbursed_at" TIMESTAMP(3),
      "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    indexes: [
      `CREATE UNIQUE INDEX IF NOT EXISTS "payroll_runs_org_period_key" ON "${SCHEMA}"."payroll_runs" ("organization_id", "year", "month")`,
    ],
  },
  {
    // One-off earnings / deductions for a month (advance, arrear, tax, tiffin, bonus, ...)
    table: "payroll_adjustments",
    ddl: `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."payroll_adjustments" (
      "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      "organization_id" UUID NOT NULL,
      "user_id" UUID NOT NULL REFERENCES "${SCHEMA}"."users"("id") ON DELETE CASCADE,
      "year" INT NOT NULL,
      "month" INT NOT NULL,
      "kind" VARCHAR(20) NOT NULL,
      "category" VARCHAR(40) NOT NULL,
      "title" TEXT,
      "amount" DECIMAL(12,2) NOT NULL,
      "note" TEXT,
      "created_by_id" UUID,
      "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    indexes: [
      `CREATE INDEX IF NOT EXISTS "payroll_adjustments_org_period_idx" ON "${SCHEMA}"."payroll_adjustments" ("organization_id", "year", "month")`,
    ],
  },
  {
    // Date-wise salary history (initial setup, increments, corrections); past payslips stay unchanged
    table: "salary_history",
    ddl: `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."salary_history" (
      "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      "organization_id" UUID NOT NULL,
      "user_id" UUID NOT NULL REFERENCES "${SCHEMA}"."users"("id") ON DELETE CASCADE,
      "effective_from" DATE NOT NULL,
      "gross_salary" DECIMAL(12,2) NOT NULL,
      "base_salary" DECIMAL(12,2) NOT NULL,
      "house_rent" DECIMAL(12,2) NOT NULL DEFAULT 0,
      "medical_allow" DECIMAL(12,2) NOT NULL DEFAULT 0,
      "conveyance" DECIMAL(12,2) NOT NULL DEFAULT 0,
      "other_allowance" DECIMAL(12,2) NOT NULL DEFAULT 0,
      "change_type" VARCHAR(20) NOT NULL DEFAULT 'SETUP',
      "note" TEXT,
      "changed_by_id" UUID,
      "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    indexes: [
      `CREATE INDEX IF NOT EXISTS "salary_history_user_from_idx" ON "${SCHEMA}"."salary_history" ("user_id", "effective_from")`,
    ],
  },
  {
    // Date-wise history of an employee's weekly roster off-days, so changing off-days
    // never rewrites how earlier dates were counted.
    table: "roster_offday_history",
    ddl: `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."roster_offday_history" (
      "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      "organization_id" UUID,
      "user_id" UUID NOT NULL REFERENCES "${SCHEMA}"."users"("id") ON DELETE CASCADE,
      "off_days" JSONB NOT NULL DEFAULT '[]'::jsonb,
      "effective_from" DATE NOT NULL,
      "changed_by_id" UUID,
      "note" TEXT,
      "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    indexes: [
      `CREATE INDEX IF NOT EXISTS "roster_offday_history_user_from_idx" ON "${SCHEMA}"."roster_offday_history" ("user_id", "effective_from")`,
    ],
  },
  {
    // Employee day-off requests for a specific date (optionally swapping a weekly off-day to work)
    table: "day_off_requests",
    ddl: `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."day_off_requests" (
      "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      "organization_id" UUID,
      "user_id" UUID NOT NULL REFERENCES "${SCHEMA}"."users"("id") ON DELETE CASCADE,
      "off_date" DATE NOT NULL,
      "work_date" DATE,
      "reason" TEXT,
      "status" VARCHAR(20) NOT NULL DEFAULT 'PENDING',
      "actioned_by_id" UUID,
      "actioned_at" TIMESTAMP(3),
      "action_note" TEXT,
      "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    indexes: [
      `CREATE INDEX IF NOT EXISTS "day_off_requests_user_date_idx" ON "${SCHEMA}"."day_off_requests" ("user_id", "off_date")`,
      `CREATE INDEX IF NOT EXISTS "day_off_requests_org_status_idx" ON "${SCHEMA}"."day_off_requests" ("organization_id", "status")`,
    ],
  },
];

async function ensureAdditiveTables(prisma) {
  const rows = await prisma.$queryRawUnsafe(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name = ANY($2::text[])`,
    SCHEMA,
    ADDITIVE_TABLES.map((t) => t.table)
  );
  const existing = new Set(rows.map((r) => r.table_name));
  const added = [];
  for (const t of ADDITIVE_TABLES) {
    const created = !existing.has(t.table);
    if (created) {
      await prisma.$executeRawUnsafe(t.ddl);
      added.push(t.table);
    }
    for (const idx of t.indexes || []) await prisma.$executeRawUnsafe(idx);
    // One-time seed (only INSERTs into the table that was just created)
    if (created) for (const sql of t.seed || []) await prisma.$executeRawUnsafe(sql);
  }
  return added;
}

// New enum values (added only when missing; existing values and rows are untouched)
const ADDITIVE_ENUM_VALUES = [
  // Break options: Dinner break
  { type: "BreakType", value: "DINNER" },
];

async function ensureAdditiveEnumValues(prisma) {
  const added = [];
  for (const e of ADDITIVE_ENUM_VALUES) {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT 1 FROM pg_type t JOIN pg_enum v ON v.enumtypid = t.oid JOIN pg_namespace n ON n.oid = t.typnamespace
       WHERE n.nspname = $1 AND t.typname = $2 AND v.enumlabel = $3`,
      SCHEMA,
      e.type,
      e.value
    );
    if (rows.length > 0) continue;
    await prisma.$executeRawUnsafe(`ALTER TYPE "${SCHEMA}"."${e.type}" ADD VALUE IF NOT EXISTS '${e.value}'`);
    added.push(`${e.type}.${e.value}`);
  }
  return added;
}

async function ensureAdditiveSchema(prisma) {
  const rows = await prisma.$queryRawUnsafe(
    `SELECT table_name, column_name FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = ANY($2::text[])`,
    SCHEMA,
    Array.from(new Set(ADDITIVE_COLUMNS.map((c) => c.table)))
  );
  const existing = new Set(rows.map((r) => `${r.table_name}.${r.column_name}`));

  const added = [];
  for (const c of ADDITIVE_COLUMNS) {
    if (existing.has(`${c.table}.${c.column}`)) continue;
    await prisma.$executeRawUnsafe(
      `ALTER TABLE "${SCHEMA}"."${c.table}" ADD COLUMN IF NOT EXISTS "${c.column}" ${c.ddl}`
    );
    added.push(`${c.table}.${c.column}`);
    if (c.seed) await prisma.$executeRawUnsafe(c.seed);
  }
  added.push(...(await ensureAdditiveTables(prisma)));
  added.push(...(await ensureAdditiveEnumValues(prisma)));
  return added;
}

module.exports = { ensureAdditiveSchema, ADDITIVE_COLUMNS, ADDITIVE_TABLES, ADDITIVE_ENUM_VALUES };
