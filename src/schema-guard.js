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
];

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
  return added;
}

module.exports = { ensureAdditiveSchema, ADDITIVE_COLUMNS };
