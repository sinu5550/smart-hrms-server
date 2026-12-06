// An employee whose permissions (direct + custom role) cover every permission in the system
// is treated exactly like a workspace ADMIN. The stored role in the database is never changed.

// Keep in sync with hrms-frontend/config/permissions.ts
const ALL_PERMISSION_IDS = [
  "attendance.view",
  "attendance.manage",
  "attendance.exempt",
  "employees.view",
  "employees.create",
  "employees.registration",
  "employees.edit",
  "employees.status",
  "employees.permissions",
  "employees.roles",
  "employees.delete",
  "organization.settings",
  "departments.manage",
  "designations.manage",
  "shift.settings",
  "devices.view",
  "devices.manage",
  "devices.wifi",
  "devices.qr",
  "payroll.view",
  "reports.export",
];

function hasFullAccessPermissions(permissions) {
  if (!Array.isArray(permissions)) return false;
  const set = new Set(permissions);
  return ALL_PERMISSION_IDS.every((p) => set.has(p));
}

function effectiveRole(role, permissions) {
  return role === "EMPLOYEE" && hasFullAccessPermissions(permissions) ? "ADMIN" : role;
}

module.exports = { ALL_PERMISSION_IDS, hasFullAccessPermissions, effectiveRole };
