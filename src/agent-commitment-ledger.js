// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { appendSynced, renameRetrying } from './mission-durable-io.js';
import { LIFECYCLE, amendCommitment, authorize, authorizeTransition, digestOf, normalizeCommitment,
  transition, verifyEvidenceManifest } from './agent-commitment.js';

const GENESIS = 'GENESIS';
const pendingWrites = new Map();
const verifiedStates = new Set(['VERIFIED', 'INTEGRATION_READY', 'INTEGRATED', 'ACCEPTED']);
const normalizeRegistration = (input) => {
  const canonical = normalizeCommitment(input);
  if (input.ContractSHA256 !== undefined && input.ContractSHA256 !== canonical.ContractSHA256) {
    throw new Error('Commitment digest does not match the normalized contract');
  }
  return canonical;
};
const VERSION = 1;
const EFFECTS = Object.freeze(['PROVIDER_REQUEST', 'TEST_RUN', 'GIT_WRITE', 'DEPLOY']);
const OPERATION_STATES = Object.freeze(['STARTED', 'SUCCEEDED', 'FAILED', 'UNCERTAIN']);
const TERMINAL_OPERATION = Object.freeze(['SUCCEEDED', 'FAILED', 'UNCERTAIN']);
const ACTIVE_STATUSES = Object.freeze(['AUTHORIZED', 'RUNNING']);
const RECOVERABLE = Object.freeze(['AUTHORIZED', 'RUNNING']);

export const parseLedger = (raw) => {
  const lines = raw.split('\n');
  const tail = lines.pop() ?? '';
  const events = [];
  for (const line of lines) {
    if (line.trim() === '') continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      return { events, corrupted: true, torn: tail.trim() !== '' };
    }
  }
  return { events, corrupted: false, torn: tail.trim() !== '' };
};

export const classifyWorker = ({ heartbeat = null, observation = null, identity = null, now = Date.now(),
  silenceMs = 60000, activityMs = 120000 } = {}) => {
  const beat = Number.isFinite(Date.parse(heartbeat?.At)) ? Date.parse(heartbeat.At) : null;
  const fresh = beat !== null && now - beat <= silenceMs;
  const alive = observation?.Alive;
  const identityMatch = Boolean(identity && observation && observation.ProcessID === identity.ProcessID &&
    observation.CreatedAt === identity.CreatedAt);
  const output = Number.isFinite(Date.parse(observation?.LastOutputAt)) ? Date.parse(observation.LastOutputAt) : null;
  const busy = observation?.Busy === true || (output !== null && now - output <= activityMs);
  if (alive === false && (observation?.Exited === true || Number.isInteger(observation?.ExitCode))) {
    return { State: 'LOST', Reason: 'PROCESS_EXITED', ExitCode: observation.ExitCode ?? null, IdentityMatch: identityMatch };
  }
  if (busy && (fresh || (alive === true && identityMatch))) {
    return { State: 'ALIVE_BUSY', Reason: 'RECENT_ACTIVITY', ExitCode: null, IdentityMatch: identityMatch };
  }
  if (fresh) {
    return { State: 'IDLE', Reason: 'PROCESS_ALIVE', ExitCode: null, IdentityMatch: identityMatch };
  }
  if (alive === true && !identityMatch) {
    return { State: 'RECOVERY_REQUIRED', Reason: 'IDENTITY_UNVERIFIED', ExitCode: null, IdentityMatch: false };
  }
  if (alive === true && identityMatch) {
    return { State: 'SUSPECT', Reason: 'HEARTBEAT_SILENT_PROCESS_ALIVE', ExitCode: null, IdentityMatch: true };
  }
  return { State: 'RECOVERY_REQUIRED', Reason: 'NO_PROCESS_EVIDENCE', ExitCode: null, IdentityMatch: false };
};

export const foldCommitmentLedger = (input = [], { torn = false, corrupted = false } = {}) => {
  const commitments = {};
  const heartbeats = {};
  const observations = {};
  const operations = {};
  const findings = [];
  let intact = !corrupted;
  let sequence = 0;
  let lastDigest = GENESIS;
  if (corrupted) findings.push({ Code: 'CORRUPT_RECORD', Sequence: null });
  if (torn) findings.push({ Code: 'TORN_RECORD', Sequence: null });
  for (const event of input) {
    if (!intact) break;
    if (!event || typeof event !== 'object' || event.Version !== VERSION) {
      findings.push({ Code: 'UNSUPPORTED_EVENT', Sequence: event?.Sequence ?? null });
      intact = false;
      break;
    }
    const repeated = event.Sequence === sequence && event.Digest === lastDigest;
    if (!repeated && event.Sequence !== sequence + 1) {
      findings.push({ Code: event.Sequence <= sequence ? 'SEQUENCE_CONFLICT' : 'SEQUENCE_GAP',
        Sequence: event.Sequence ?? null });
      intact = false;
      break;
    }
    const body = { ...event };
    delete body.Digest;
    if (event.Digest !== digestOf(body)) {
      findings.push({ Code: 'DIGEST_MISMATCH', Sequence: event.Sequence });
      intact = false;
      break;
    }
    if (repeated) continue;
    if (event.PrevDigest !== lastDigest) {
      findings.push({ Code: 'CHAIN_BROKEN', Sequence: event.Sequence });
      intact = false;
      break;
    }
    if (event.Type === 'REGISTERED') {
      if (commitments[event.CommitmentID]) {
        findings.push({ Code: 'DUPLICATE_REGISTRATION', CommitmentID: event.CommitmentID });
      } else {
        try {
          const canonical = normalizeRegistration(event.Commitment);
          if (canonical.CommitmentID !== event.CommitmentID || verifiedStates.has(canonical.Status)) {
            throw new Error('Registration cannot establish verified status');
          }
          commitments[event.CommitmentID] = canonical;
        } catch {
          findings.push({ Code: 'INVALID_REGISTRATION', CommitmentID: event.CommitmentID ?? null });
          intact = false;
          break;
        }
      }
    } else if (event.Type === 'AMENDED') {
      const current = commitments[event.CommitmentID];
      if (!current) {
        findings.push({ Code: 'UNKNOWN_COMMITMENT', CommitmentID: event.CommitmentID });
      } else {
        try {
          const canonical = normalizeRegistration(event.Commitment);
          const added = canonical.Amendments?.at(-1);
          if (canonical.CommitmentID !== event.CommitmentID ||
            canonical.Amendments.length !== (current.Amendments?.length ?? 0) + 1 ||
            !added || added.PreviousContractSHA256 !== current.ContractSHA256) {
            throw new Error('Amendment does not extend the current contract');
          }
          commitments[event.CommitmentID] = canonical;
        } catch {
          findings.push({ Code: 'INVALID_AMENDMENT', CommitmentID: event.CommitmentID ?? null });
          intact = false;
          break;
        }
      }
    } else if (event.Type === 'TRANSITION') {
      const current = commitments[event.CommitmentID];
      if (!current) {
        findings.push({ Code: 'UNKNOWN_COMMITMENT', CommitmentID: event.CommitmentID });
      } else {
        const applied = transition(current, event.To, { at: event.At, evidence: event.Evidence ?? null,
          reason: event.Reason ?? null, actor: event.Actor ?? null });
        if (!applied.Ok) findings.push({ Code: 'ILLEGAL_TRANSITION', CommitmentID: event.CommitmentID,
          Reason: applied.Reason, Sequence: event.Sequence });
        else commitments[event.CommitmentID] = applied.Commitment;
      }
    } else if (event.Type === 'HEARTBEAT') {
      if (typeof event.AgentID !== 'string' || !Number.isFinite(Date.parse(event.At))) {
        findings.push({ Code: 'INVALID_HEARTBEAT', Sequence: event.Sequence });
      } else {
        heartbeats[event.AgentID] = { AgentID: event.AgentID, At: event.At, TTL: event.TTL ?? null };
      }
    } else if (event.Type === 'OBSERVATION') {
      if (typeof event.AgentID !== 'string' || !event.Observation || typeof event.Observation !== 'object') {
        findings.push({ Code: 'INVALID_OBSERVATION', Sequence: event.Sequence });
      } else {
        observations[event.AgentID] = { ...event.Observation, Identity: event.Identity ?? null, At: event.At };
      }
    } else if (event.Type === 'OPERATION') {
      if (!event.OperationID || !EFFECTS.includes(event.Effect) || !OPERATION_STATES.includes(event.State)) {
        findings.push({ Code: 'INVALID_OPERATION', Sequence: event.Sequence });
      } else {
        const previous = operations[event.OperationID];
        if (previous && TERMINAL_OPERATION.includes(previous.State) && previous.State !== event.State) {
          findings.push({ Code: 'OPERATION_CONFLICT', OperationID: event.OperationID });
        } else {
          operations[event.OperationID] = { OperationID: event.OperationID, CommitmentID: event.CommitmentID ?? null,
            Attempt: event.Attempt ?? null, Effect: event.Effect, BudgetReservationID: event.BudgetReservationID ?? null,
            ProviderRequestID: event.ProviderRequestID ?? null, State: event.State, At: event.At,
            Reason: event.Reason ?? null };
        }
      }
    } else {
      findings.push({ Code: 'UNKNOWN_EVENT_TYPE', Sequence: event.Sequence });
    }
    sequence = event.Sequence;
    lastDigest = event.Digest;
  }
  return { Intact: intact, Findings: findings, LastSequence: sequence, LastDigest: lastDigest,
    Commitments: commitments, Heartbeats: heartbeats, Observations: observations, Operations: operations };
};

export const reconcileCommitments = (input, { now = Date.now(), silenceMs = 60000 } = {}) => {
  const folded = foldCommitmentLedger(input);
  const classified = [];
  for (const commitment of Object.values(folded.Commitments)) {
    if (!RECOVERABLE.includes(commitment.Status)) continue;
    const observation = folded.Observations[commitment.AgentID] ?? null;
    const heartbeat = folded.Heartbeats[commitment.AgentID] ?? null;
    const identity = observation?.Identity ?? null;
    classified.push({ CommitmentID: commitment.CommitmentID, Status: commitment.Status,
      Classification: classifyWorker({ heartbeat, observation, identity, now, silenceMs }) });
  }
  return { ...folded, Classified: classified,
    Stale: classified.filter((item) => item.Classification.State === 'SUSPECT'),
    Lost: classified.filter((item) => item.Classification.State === 'LOST'),
    Ambiguous: classified.filter((item) => item.Classification.State === 'RECOVERY_REQUIRED'),
    Alive: classified.filter((item) => ['ALIVE_BUSY', 'IDLE'].includes(item.Classification.State)) };
};

export const reconcileOperations = (operations, { retrySafeEffects = ['TEST_RUN'] } = {}) => {
  const items = Object.values(operations);
  return {
    Ambiguous: items.filter((item) => item.State === 'STARTED' || item.State === 'UNCERTAIN'),
    RetrySafe: items.filter((item) => item.State === 'FAILED' && retrySafeEffects.includes(item.Effect)),
    Completed: items.filter((item) => item.State === 'SUCCEEDED'),
    Conflicted: items.filter((item) => item.State === 'FAILED' && !retrySafeEffects.includes(item.Effect))
  };
};

const readLedger = async (file) => {
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { events: [], corrupted: false, torn: false };
    throw error;
  }
  return parseLedger(raw);
};

export const commitmentLedger = (path) => {
  const file = resolve(path);
  const key = process.platform === 'win32' ? file.toLowerCase() : file;
  const mutate = (operation) => {
    const running = (pendingWrites.get(key) ?? Promise.resolve()).then(operation);
    const guarded = running.catch(() => {});
    pendingWrites.set(key, guarded);
    guarded.then(() => { if (pendingWrites.get(key) === guarded) pendingWrites.delete(key); });
    return running;
  };
  const repair = async (events) => {
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await appendSynced(temporary, events.map((event) => `${JSON.stringify(event)}\n`).join(''));
      await renameRetrying(temporary, file);
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  };
  const strict = async () => {
    const read = await readLedger(file);
    if (read.corrupted) throw new Error('Commitment ledger is corrupted');
    if (read.torn) await repair(read.events);
    const folded = foldCommitmentLedger(read.events);
    if (!folded.Intact) throw new Error(`Commitment ledger is not intact: ${folded.Findings[0]?.Code ?? 'UNKNOWN'}`);
    return folded;
  };
  const seal = (state, body) => {
    const event = { Version: VERSION, Sequence: state.LastSequence + 1, PrevDigest: state.LastDigest,
      At: body.At ?? new Date().toISOString(), ...body };
    return { ...event, Digest: digestOf(event) };
  };
  const append = async (state, body) => {
    await mkdir(dirname(file), { recursive: true });
    const event = seal(state, body);
    await appendSynced(file, `${JSON.stringify(event)}\n`);
    state.LastSequence = event.Sequence;
    state.LastDigest = event.Digest;
    return event;
  };
  const apply = async (state, commitmentID, to, options = {}) => {
    const current = state.Commitments[commitmentID];
    if (!current) return { Ok: false, Reason: 'UNKNOWN_COMMITMENT', CommitmentID: commitmentID };
    const authority = authorizeTransition(current, to, options.actor, options.now ?? new Date());
    if (!authority.Allowed) return { Ok: false, Reason: authority.Reason, CommitmentID: commitmentID, Authority: authority };
    if (!LIFECYCLE[current.Status]?.includes(to)) {
      return { Ok: false, Reason: 'INVALID_TRANSITION', CommitmentID: commitmentID, From: current.Status, To: to };
    }
    let evidence = options.evidence ?? null;
    if (to === 'VERIFIED') {
      if (current.Legacy === true) return { Ok: false, Reason: 'LEGACY_EVIDENCE_NOT_ACCEPTED', CommitmentID: commitmentID };
      if (!options.manifest) return { Ok: false, Reason: 'EVIDENCE_REQUIRED', CommitmentID: commitmentID };
      const verification = await verifyEvidenceManifest(options.manifest, { worktree: current.Scope?.Worktree, expected: { MissionID: current.MissionID,
        TaskID: current.TaskID, Attempt: current.Attempt, CodeSHA: current.BaseCommit,
        RequiredArtifacts: current.RequiredEvidence.Artifacts,
        RequiredCommands: current.RequiredEvidence.Commands.map((entry) => entry.Name),
        RequireReviewer: current.RequiredEvidence.Reviewer } });
      if (verification.Verdict !== 'PASS') {
        return { Ok: false, Reason: 'EVIDENCE_NOT_VERIFIED', CommitmentID: commitmentID, Findings: verification.Findings };
      }
      evidence = Object.freeze({ Verdict: verification.Verdict, Findings: verification.Findings,
        Binding: verification.Binding, ManifestSHA256: verification.ManifestSHA256, Manifest: options.manifest });
    }
    const applied = transition(current, to, { at: options.at, evidence, reason: options.reason ?? null,
      actor: options.actor ?? null });
    if (!applied.Ok) return { ...applied, CommitmentID: commitmentID };
    await append(state, { Type: 'TRANSITION', CommitmentID: commitmentID, From: applied.From, To: to,
      At: applied.Commitment.UpdatedAt, Actor: options.actor ?? null, Attempt: current.Attempt,
      ContractVersion: current.Version,
      Authority: { Allowed: authority.Allowed, Reason: authority.Reason, Capability: authority.Capability },
      Evidence: evidence ? { Verdict: evidence.Verdict, Findings: evidence.Findings, Binding: evidence.Binding,
        ManifestSHA256: evidence.ManifestSHA256, Manifest: evidence.Manifest ?? null } : null,
      Reason: options.reason ?? null });
    state.Commitments[commitmentID] = applied.Commitment;
    return { ...applied, CommitmentID: commitmentID, Evidence: evidence };
  };
  const register = (input) => mutate(async () => {
    const commitment = normalizeRegistration(input);
    if (verifiedStates.has(commitment.Status)) return { Ok: false, Reason: 'INVALID_REGISTRATION_STATUS' };
    const state = await strict();
    const existing = state.Commitments[commitment.CommitmentID];
    if (existing) {
      return existing.ContractSHA256 === commitment.ContractSHA256 ?
        { Ok: true, Duplicate: true, Commitment: existing } :
        { Ok: false, Reason: 'COMMITMENT_CONFLICT', CommitmentID: commitment.CommitmentID };
    }
    if (commitment.ParentCommitmentID !== null) {
      const parent = state.Commitments[commitment.ParentCommitmentID];
      if (!parent) return { Ok: false, Reason: 'UNKNOWN_PARENT', CommitmentID: commitment.CommitmentID };
      if (parent.MissionID !== commitment.MissionID || parent.Scope.ProjectID !== commitment.Scope.ProjectID) {
        return { Ok: false, Reason: 'CONTRADICTORY_SCOPE', CommitmentID: commitment.CommitmentID };
      }
    }
    const sealed = await append(state, { Type: 'REGISTERED', CommitmentID: commitment.CommitmentID,
      Commitment: commitment, Actor: commitment.AgentID });
    state.Commitments[commitment.CommitmentID] = commitment;
    return { Ok: true, Duplicate: false, Commitment: commitment, Sequence: sealed.Sequence };
  });
  const transiting = (commitmentID, to, options = {}) => mutate(async () => {
    const state = await strict();
    return apply(state, commitmentID, to, options);
  });
  const amend = (commitmentID, changes, { reason, issuer = 'OWNER', eventID = null,
    at: when = new Date().toISOString(), actor = null } = {}) => mutate(async () => {
    const state = await strict();
    const current = state.Commitments[commitmentID];
    if (!current) return { Ok: false, Reason: 'UNKNOWN_COMMITMENT', CommitmentID: commitmentID };
    if (actor) {
      const authority = authorize(actor, 'edit', { ProjectID: current.Scope.ProjectID, TaskID: current.TaskID,
        Worktree: current.Scope.Worktree });
      if (!authority.Allowed) return { Ok: false, Reason: authority.Reason, CommitmentID: commitmentID,
        Authority: authority };
    }
    if (eventID && (current.Amendments ?? []).some((entry) => entry.EventID === eventID)) {
      return { Ok: true, Duplicate: true, Commitment: current, CommitmentID: commitmentID,
        Amendment: current.Amendments.find((entry) => entry.EventID === eventID) };
    }
    let amended;
    try {
      amended = amendCommitment(current, changes, { reason, issuer, eventID, at: when });
    } catch (error) {
      return { Ok: false, Reason: 'AMENDMENT_REJECTED', Detail: error.message, CommitmentID: commitmentID };
    }
    const sealed = await append(state, { Type: 'AMENDED', CommitmentID: commitmentID,
      Commitment: amended.Commitment, Actor: actor });
    state.Commitments[commitmentID] = amended.Commitment;
    return { Ok: true, Duplicate: false, Commitment: amended.Commitment,
      Amendment: amended.Amendment, CommitmentID: commitmentID, Sequence: sealed.Sequence };
  });
  const heartbeat = (agentID, { ttlMs = 60000, at: when = new Date().toISOString() } = {}) => mutate(async () => {
    const state = await strict();
    const sealed = await append(state, { Type: 'HEARTBEAT', AgentID: agentID, TTL: ttlMs, At: when });
    return { Ok: true, AgentID: agentID, At: when, TTL: ttlMs, Sequence: sealed.Sequence };
  });
  const observe = (agentID, { observation, identity = null, at: when = new Date().toISOString() } = {}) => mutate(async () => {
    if (!observation || typeof observation !== 'object') return { Ok: false, Reason: 'OBSERVATION_REQUIRED' };
    const state = await strict();
    const sealed = await append(state, { Type: 'OBSERVATION', AgentID: agentID, Observation: observation,
      Identity: identity, At: when });
    return { Ok: true, AgentID: agentID, Sequence: sealed.Sequence };
  });
  const operation = ({ OperationID, CommitmentID = null, Attempt = null, Effect, BudgetReservationID = null,
    ProviderRequestID = null, State, Reason = null, at: when = new Date().toISOString() } = {}) => mutate(async () => {
    if (!EFFECTS.includes(Effect)) return { Ok: false, Reason: 'UNKNOWN_EFFECT' };
    if (!OPERATION_STATES.includes(State)) return { Ok: false, Reason: 'UNKNOWN_OPERATION_STATE' };
    if (Effect === 'PROVIDER_REQUEST' && State === 'SUCCEEDED' && !ProviderRequestID) {
      return { Ok: false, Reason: 'PROVIDER_IDENTITY_REQUIRED' };
    }
    const state = await strict();
    const previous = state.Operations[OperationID];
    if (previous && TERMINAL_OPERATION.includes(previous.State) && previous.State !== State) {
      return { Ok: false, Reason: 'OPERATION_ALREADY_TERMINAL', OperationID, State: previous.State };
    }
    const sealed = await append(state, { Type: 'OPERATION', OperationID, CommitmentID, Attempt, Effect,
      BudgetReservationID, ProviderRequestID, State, Reason, At: when });
    state.Operations[OperationID] = { OperationID, CommitmentID, Attempt, Effect, BudgetReservationID,
      ProviderRequestID, State, At: when, Reason };
    return { Ok: true, OperationID, State, Sequence: sealed.Sequence };
  });
  const recover = ({ now = new Date(), silenceMs = 60000 } = {}) => mutate(async () => {
    const state = await strict();
    const actor = { AgentID: 'SYSTEM', Role: 'SYSTEM', Capabilities: ['recover'] };
    const actions = [];
    for (const commitment of Object.values(state.Commitments)) {
      if (!ACTIVE_STATUSES.includes(commitment.Status)) continue;
      const observation = state.Observations[commitment.AgentID] ?? null;
      const heartbeat = state.Heartbeats[commitment.AgentID] ?? null;
      const identity = observation?.Identity ?? null;
      const classification = classifyWorker({ heartbeat, observation, identity, now: now.getTime(), silenceMs });
      const deadline = commitment.Authority?.ExpiresAt;
      const overdue = deadline !== null && deadline !== undefined && Date.parse(deadline) <= now.getTime();
      actions.push({ CommitmentID: commitment.CommitmentID, State: classification.State,
        Reason: classification.Reason });
      if (classification.State === 'LOST' || (classification.State === 'RECOVERY_REQUIRED' && overdue)) {
        const applied = await apply(state, commitment.CommitmentID, 'RECOVERY_REQUIRED', { actor,
          at: now.toISOString(), now, reason: classification.State === 'LOST' ? 'PROCESS_LOST' : 'DEADLINE_EXCEEDED' });
        actions.at(-1).Applied = applied.Ok;
        if (!applied.Ok) actions.at(-1).Denied = applied.Reason;
      } else if (overdue) {
        actions.at(-1).Overdue = true;
      }
    }
    return { Ok: true, Actions: actions, State: state };
  });
  return Object.freeze({ path: () => file, load: async () => {
    const read = await readLedger(file);
    return foldCommitmentLedger(read.events, read);
  }, register, amend, transition: transiting, heartbeat, observe, operation, recover,
  flush: () => pendingWrites.get(key) ?? Promise.resolve() });
};
