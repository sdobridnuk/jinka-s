// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const defaultProfileOperationsPath = (configPath) =>
  resolve(dirname(configPath), '..', 'runtime', 'profile-operations.json');

export const readProfileOperations = (configPath, path = defaultProfileOperationsPath(configPath)) => {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    return value && typeof value === 'object' ? value : {};
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
};

export const KIMI_CODE_OWNER_POLICY = 'ENABLED';
const isKimiCode = (profile) => profile.Provider === 'kimi' &&
  (profile.EndpointProfile === 'kimi_code' || profile.BillingClass === 'included_quota' ||
    profile.Runtime === 'OpenCodeCLI' && /kimi[-_]?code/i.test(`${profile.ProfileID} ${profile.ModelID}`));
const defaultOperation = (profile) => isKimiCode(profile) ? Object.freeze({
  ProfileID: profile.ProfileID, Provider: 'Kimi Code', Enabled: false, Availability: 'UNAVAILABLE',
  DisableReason: 'PROFILE_UNAVAILABLE', OwnerDisabled: false, RealInferenceAllowed: false,
  AutomaticFallbackAllowed: false, Source: 'PROFILE_STATE' }) : null;
export const applyProfileOperations = (profiles, operations = {}) => profiles.map((profile) => {
  const disabled = profile.Enabled === false || profile.Availability !== 'AVAILABLE';
  const explicit = operations[profile.ProfileID];
  const operation = explicit ?? defaultOperation(profile);
  if (!operation) return profile;
  return { ...profile, OwnerDisabled: disabled && operation.OwnerDisabled === true,
    DisableReason: disabled ? operation.DisableReason ?? null : null,
    RealInferenceAllowed: disabled ? operation.RealInferenceAllowed === true : true,
    AutomaticFallbackAllowed: Boolean(explicit) && (!disabled || operation.AutomaticFallbackAllowed === true) };
});

export const isProfileEnabled = (profile) => profile?.Enabled !== false &&
  profile?.AuthStatus === 'CONFIRMED' && profile?.Availability === 'AVAILABLE';
