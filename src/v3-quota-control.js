// SPDX-License-Identifier: MIT

const valid = new Set(['EXTERNAL', 'INTERNAL']);

export function effectiveQuotaControl(value, { legacy = false } = {}) {
  if (value === undefined && legacy) return Object.freeze({ supervisor:'INTERNAL', workers:'INTERNAL' });
  if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.entries(value).some(([key, mode]) => !['supervisor', 'workers'].includes(key) || !valid.has(mode)))) {
    throw new Error('V3_QUOTA_CONTROL_INVALID');
  }
  return Object.freeze({ supervisor:value?.supervisor ?? 'EXTERNAL', workers:value?.workers ?? 'EXTERNAL' });
}

export function quotaControlForRole(control, role) {
  switch (role) {
    case 'SUPERVISOR':
    case 'REVIEWER': return control.supervisor;
    case 'WORKER':
    case 'TEST_ENGINEER': return control.workers;
    default: throw new Error('V3_QUOTA_ROLE_UNMAPPED');
  }
}
