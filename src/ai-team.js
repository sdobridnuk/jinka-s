// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { profileDisabled } from './model-execution-policy.js';
import { readFile, rename, writeFile, rm } from 'node:fs/promises';
import { validateJinkaConfig } from './jinka-config.js';
import { aiTeamRating } from './ai-team-evidence.js';
import { aiTeamReadiness } from './ai-team-readiness.js';
import { isProfileEnabled as available } from './mission-profile-operations.js';
import { connectionTeamProfile } from './ai-team-connection-catalog.js';

const known = (config, ids) => {
  const catalog = new Set(config.profiles.map((profile) => profile.ProfileID));
  return ids.filter((id) => catalog.has(id));
};
const unique = (ids) => [...new Set(ids)];
const supervisorIDs = (config) => unique(known(config, config.supervisor.profileIDs?.length ?
  config.supervisor.profileIDs : [config.supervisor.profileID, ...(config.council.participants ?? []).map((item) => item.ProfileID)]));
const workerIDs = (config) => unique(known(config, config.workers.poolConfigured ?
  config.workers.profileIDs : config.profiles.map((profile) => profile.ProfileID)
    .filter((id) => id !== config.supervisor.profileID)));
export const aiTeamSnapshot = (config, { probes, history, now = Date.now(), connections = [] } = {}) => {
  const readiness = aiTeamReadiness(config, probes ?? { env: {}, hasCommand: () => true, codexAuth: 'UNKNOWN' }, now);
  const profiles = config.profiles.map((profile, index) => ({ ...profile,
    ConfiguredAvailability: profile.Availability, ...readiness[index], ...aiTeamRating(profile, history, now),
    BillingClass: profile.BillingClass ?? 'unknown', Eligible: probes ? readiness[index].Availability === 'READY' : available(profile) }));
  const activeProfiles=profiles.filter(profile=>!profileDisabled(profile));
  const byID = new Map(activeProfiles.map((profile) => [profile.ProfileID, profile]));
  const supervisors = supervisorIDs(config).filter(id=>byID.has(id)).map((id, index) => ({ ...byID.get(id), Priority: index + 1,
    Role: index === 0 ? 'PRIMARY SUPERVISOR' : 'SUPERVISOR' }));
  const candidates = unique((config.council.candidateProfileIDs ?? config.council.participants.map((item) => item.ProfileID)))
    .filter((id) => byID.has(id));
  const workers = workerIDs(config).filter(id=>byID.has(id)).map((id, index) => ({ ...byID.get(id), Priority: index + 1, Role: 'WORKER' }));
  const groups = Object.fromEntries(['L1', 'L2', 'L3', 'UNRATED', 'PROVISIONAL'].map((name) =>
    [name, workers.filter((profile) => (profile.ConfirmedTier ?? profile.Rating) === name)]));
  const configured = new Set(profiles.map(item => item.ProfileID));
  if (connections.some(item => configured.has(item.Profile.ProfileID))) throw Error('CONNECTION_CATALOG_PROFILE_ID_COLLISION');
  return { profiles:[...activeProfiles, ...connections.map(item => connectionTeamProfile(item, now))],
    supervisors, councilCandidates: candidates, workers, groups,
    supervisorEnabled: config.supervisor.enabled, councilEnabled: config.council.enabled,
    primary: supervisors[0] ?? null,
    primaryError: supervisors[0] && (probes ? supervisors[0].RoleEligibility.includes('SUPERVISOR') :
      supervisors[0].Eligible) ? null :
      `Primary supervisor unavailable: ${supervisors[0]?.ProfileID ?? 'none'}` };
};

export const updateAiTeam = (config, { action, profileID, section = 'worker' }, readiness = null) => {
  const next = structuredClone(config);
  const profile = next.profiles.find((entry) => entry.ProfileID === profileID);
  if (!profile) throw new Error(`Unknown ProfileID: ${profileID}`);
  if (profile && profileDisabled(profile)) throw new Error('ANTHROPIC_EXECUTION_DISABLED');
  const supervisor = section === 'supervisor';
  let ids = supervisor ? supervisorIDs(next) : workerIDs(next);
  const index = ids.indexOf(profileID);
  const requireRole = (role, id = profileID) => {
    if (!readiness) return;
    const candidate = readiness.get(id);
    if (!candidate?.RoleEligibility.includes(role))
      throw new Error(`${role} unavailable: ${id} (${candidate?.Blockers[0] ?? candidate?.RoleNote ?? 'role unsupported'})`);
  };
  if (action === 'stagePlanning') {
    requireRole('SUPERVISOR');
    if (profileID !== next.supervisor.profileID || profile.Enabled === false || readiness?.get(profileID)?.Eligible !== true)
      throw new Error('Assigned Supervisor unavailable');
    next.supervisor.enabled = true;
  } else if (action === 'moveUp' || action === 'moveDown') {
    if (index < 0) throw new Error(`Profile is not in ${section} pool: ${profileID}`);
    const other = index + (action === 'moveUp' ? -1 : 1);
    if (supervisor && other === 0) requireRole('SUPERVISOR');
    if (supervisor && index === 0 && other === 1 && ids[other]) requireRole('SUPERVISOR', ids[other]);
    if (other >= 0 && other < ids.length) [ids[index], ids[other]] = [ids[other], ids[index]];
    if (supervisor) { next.supervisor.profileIDs = ids; next.supervisor.profileID = ids[0]; }
    else { next.workers.profileIDs = ids; next.workers.poolConfigured = true; }
  } else if (action === 'toggleEnabled') profile.Enabled = profile.Enabled === false;
  else if (action === 'setPrimary') {
    requireRole('SUPERVISOR');
    if (!available(profile)) throw new Error(`Primary supervisor unavailable: ${profileID}`);
    ids = supervisorIDs(next).filter((id) => id !== profileID);
    next.supervisor.profileIDs = [profileID, ...ids]; next.supervisor.profileID = profileID;
  } else if (action === 'toggleCouncil') {
    const candidates = next.council.candidateProfileIDs ?? next.council.participants.map((item) => item.ProfileID);
    if (!candidates.includes(profileID)) requireRole('COUNCIL');
    next.council.candidateProfileIDs = candidates.includes(profileID) ? candidates.filter((id) => id !== profileID) : [...candidates, profileID];
    const participants = next.council.participants.filter((item) => item.ProfileID !== profileID);
    if (next.council.candidateProfileIDs.includes(profileID))
      participants.push({ ID: `candidate-${profileID}`, ProfileID: profileID, Role: 'ADVISOR' });
    next.council.participants = participants;
  } else if (action === 'toggleWorker') {
    const current = workerIDs(next);
    if (!current.includes(profileID)) requireRole('WORKER');
    next.workers.profileIDs = current.includes(profileID) ? current.filter((id) => id !== profileID) : [...current, profileID];
    next.workers.poolConfigured = true;
  } else throw new Error(`Unknown AI Team action: ${action}`);
  return validateJinkaConfig(next);
};

export const saveAiTeam = async (path, change, readiness) => {
  const current = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  const next = updateAiTeam(current, change, readiness);
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  try { await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { flag: 'wx' });
    await rename(temporary, path); }
  finally { await rm(temporary, { force: true }); }
  return next;
};
