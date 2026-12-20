// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

export const known = (value) => Object.freeze({ Kind: 'Known', Value: value });
export const unknown = (reason = 'not measured') => Object.freeze({ Kind: 'Unknown', Reason: reason });
export const notConfigured = () => Object.freeze({ Kind: 'NotConfigured' });
export const notApplicable = () => Object.freeze({ Kind: 'NotApplicable' });

export const Known = known;
export const Unknown = unknown;
export const NotConfigured = Object.freeze({ Kind: 'NotConfigured' });
export const NotApplicable = Object.freeze({ Kind: 'NotApplicable' });

export const typedCount = (value, { configured = true } = {}) => !configured ? notConfigured() :
  Number.isFinite(value) && value >= 0 ? known(value) : unknown('counter unavailable');

export const numberValue = (value, reason = 'DATA_UNAVAILABLE') =>
  typeof value === 'number' && Number.isFinite(value) ? Known(value) : Unknown(reason);

export const formatDisplayValue = (value, { missing = '?' } = {}) => {
  if (!value || value.Kind === 'Unknown') return missing;
  if (value.Kind === 'NotConfigured') return 'no limit';
  if (value.Kind === 'NotApplicable') return 'N/A';
  if (value.Kind === 'Known') return String(value.Value);
  return missing;
};

export const displayValue = (value, { unknown: missing = '?', notConfigured: unconfigured = 'no limit',
  notApplicable = 'N/A' } = {}) => {
  if (value?.Kind === 'Known') return String(value.Value);
  if (value?.Kind === 'NotConfigured') return unconfigured;
  if (value?.Kind === 'NotApplicable') return notApplicable;
  return missing;
};
