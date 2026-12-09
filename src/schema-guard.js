// Additive-only schema guard.
//
// Adds the few new nullable / defaulted columns needed by the Work-From-Home
// and Leave Application features. It NEVER drops, renames or rewrites existing
// columns or rows. Each column is checked in information_schema first and only
// created when missing, so running it repeatedly is a cheap no-op.

const SCHEMA = "hrms";

const ADDITIVE_COLUMNS = [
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
];

// New tables (created only when missing; never altered or dropped)
const ADDITIVE_TABLES = [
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
    if (!existing.has(t.table)) {
      await prisma.$executeRawUnsafe(t.ddl);
      added.push(t.table);
    }
    for (const idx of t.indexes || []) await prisma.$executeRawUnsafe(idx);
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
  }
  added.push(...(await ensureAdditiveTables(prisma)));
  return added;
}

module.exports = { ensureAdditiveSchema, ADDITIVE_COLUMNS, ADDITIVE_TABLES };
