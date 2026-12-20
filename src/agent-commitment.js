// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative as relativePath, sep } from 'node:path';

export const CONTRACT_VERSION = 2;
export const LEGACY_CONTRACT_VERSION = 1;
export const EVIDENCE_VERSION = 2;
export const BUDGET_AUTHORITY = 'mission-budget-ledger';
export const BILLING = Object.freeze(['LOCAL', 'SUBSCRIPTION', 'PAID', 'UNKNOWN']);
export const CAPABILITIES = Object.freeze(['plan', 'read', 'edit', 'test', 'review', 'integrate', 'publish',
  'deploy', 'credentials', 'accept', 'recover']);
export const ROLES = Object.freeze(['OWNER', 'SUPERVISOR', 'WORKER', 'REVIEWER', 'SYSTEM']);
export const ROLE_CAPABILITIES = Object.freeze({
  OWNER: CAPABILITIES,
  SUPERVISOR: Object.freeze(['plan', 'read', 'edit', 'test', 'review', 'accept']),
  WORKER: Object.freeze(['read', 'edit', 'test']),
  REVIEWER: Object.freeze(['read', 'test', 'review']),
  SYSTEM: Object.freeze(['recover'])
});
export const LIFECYCLE = Object.freeze({
  PROPOSED: Object.freeze(['CONTRACTED', 'REJECTED', 'BLOCKED']),
  CONTRACTED: Object.freeze(['AUTHORIZED', 'REJECTED', 'BLOCKED']),
  AUTHORIZED: Object.freeze(['RUNNING', 'BLOCKED', 'INTERRUPTED', 'RECOVERY_REQUIRED']),
  RUNNING: Object.freeze(['EVIDENCE_PENDING', 'FAILED', 'BLOCKED', 'INTERRUPTED', 'RECOVERY_REQUIRED']),
  EVIDENCE_PENDING: Object.freeze(['VERIFIED', 'REJECTED', 'FAILED', 'INTERRUPTED']),
  VERIFIED: Object.freeze(['INTEGRATION_READY', 'REJECTED']),
  INTEGRATION_READY: Object.freeze(['INTEGRATED', 'FAILED', 'BLOCKED']),
  INTEGRATED: Object.freeze(['ACCEPTED', 'REJECTED']),
  RECOVERY_REQUIRED: Object.freeze(['RUNNING', 'REJECTED']),
  FAILED: Object.freeze(['RECOVERY_REQUIRED', 'REJECTED']),
  BLOCKED: Object.freeze(['RECOVERY_REQUIRED', 'REJECTED']),
  INTERRUPTED: Object.freeze(['RECOVERY_REQUIRED', 'REJECTED']),
  ACCEPTED: Object.freeze([]),
  REJECTED: Object.freeze([])
});
export const TRANSITION_CAPABILITY = Object.freeze({
  CONTRACTED: 'plan', AUTHORIZED: 'plan', RUNNING: 'edit', EVIDENCE_PENDING: 'test', VERIFIED: 'review',
  INTEGRATION_READY: 'integrate', INTEGRATED: 'integrate', ACCEPTED: 'accept', FAILED: 'edit', BLOCKED: 'plan',
  INTERRUPTED: 'recover', RECOVERY_REQUIRED: 'recover', REJECTED: 'review'
});
export const PUBLIC_STATUS = Object.freeze({
  PROPOSED: 'PLANNED', CONTRACTED: 'PLANNED', AUTHORIZED: 'PLANNED', RUNNING: 'RUNNING',
  EVIDENCE_PENDING: 'REVIEW', VERIFIED: 'REVIEW', INTEGRATION_READY: 'INTEGRATION', INTEGRATED: 'INTEGRATION',
  ACCEPTED: 'SUCCESS', FAILED: 'FAILED', BLOCKED: 'BLOCKED', INTERRUPTED: 'INTERRUPTED',
  RECOVERY_REQUIRED: 'RECOVERY_REQUIRED', REJECTED: 'FAILED'
});
export const EVIDENCE_STATES = Object.freeze(['WORKER_CLAIMED', 'OBSERVED', 'VERIFIED', 'REJECTED', 'NOT_RUN', 'UNKNOWN']);
const VERIFIABLE_EVIDENCE = Object.freeze(['WORKER_CLAIMED', 'OBSERVED']);
const GLOBAL_ROLES = new Set(['OWNER', 'SYSTEM']);
const LEGACY_STATUS = Object.freeze({ PROPOSED: 'PROPOSED', ACCEPTED: 'CONTRACTED', RUNNING: 'RUNNING',
  EVIDENCE_SUBMITTED: 'EVIDENCE_PENDING', VERIFIED: 'VERIFIED', COMPLETED: 'ACCEPTED', REJECTED: 'REJECTED',
  FAILED: 'FAILED', CANCELLED: 'REJECTED', EXPIRED: 'REJECTED', INTERRUPTED: 'INTERRUPTED' });
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
const COMMIT = /^[a-f0-9]{40}$/iu;

const canonical = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort()
    .filter((key) => value[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
    .join(',')}}`;
  return JSON.stringify(value ?? null);
};
export const canonicalJson = (value) => canonical(value);
export const sha256 = (value) => createHash('sha256').update(value).digest('hex');
export const digestOf = (value) => sha256(canonical(value));
const hasControl = (value) => [...value].some((character) => {
  const code = character.codePointAt(0);
  return code < 32 || code === 127;
});
const text = (name, value, { max = 4096 } = {}) => {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max || hasControl(value)) {
    throw new Error(`Invalid ${name}: ${String(value)}`);
  }
  return value;
};
const identifier = (name, value) => {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) throw new Error(`Invalid ${name}: ${String(value)}`);
  return value;
};
const timestamp = (name, value) => {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw new Error(`Invalid ${name}: ${String(value)}`);
  return value;
};
const relative = (name, value) => {
  const path = text(name, value);
  if (path.split(/[\\/]/u).includes('..') || path.startsWith('/') || /^[A-Za-z]:/u.test(path)) {
    throw new Error(`Invalid ${name}: ${path}`);
  }
  return path;
};

export const AMENDMENT_VERSION = 1;
const AMENDABLE_FIELDS = new Set(['Objective', 'Deliverables', 'RequiredEvidence', 'Constraints',
  'Capabilities', 'Authority']);
const amendmentOf = (entry) => {
  if (!entry || typeof entry !== 'object' || entry.Version !== AMENDMENT_VERSION) {
    throw new Error('Unsupported commitment amendment version');
  }
  const amendment = {
    Version: AMENDMENT_VERSION,
    AmendmentID: identifier('AmendmentID', entry.AmendmentID),
    CommitmentID: identifier('CommitmentID', entry.CommitmentID),
    At: timestamp('Amendment.At', entry.At),
    Issuer: identifier('Amendment.Issuer', entry.Issuer),
    Reason: text('Amendment reason', entry.Reason, { max: 1024 }),
    EventID: identifier('Amendment.EventID', entry.EventID),
    PreviousContractSHA256: entry.PreviousContractSHA256,
    Changes: entry.Changes
  };
  if (typeof amendment.PreviousContractSHA256 !== 'string' || !DIGEST.test(amendment.PreviousContractSHA256)) {
    throw new Error('Invalid amendment predecessor digest');
  }
  if (!amendment.Changes || typeof amendment.Changes !== 'object' || Array.isArray(amendment.Changes) ||
    Object.keys(amendment.Changes).length === 0) throw new Error('Amendment changes are required');
  for (const key of Object.keys(amendment.Changes)) {
    if (!AMENDABLE_FIELDS.has(key)) throw new Error(`Immutable commitment field: ${key}`);
  }
  if (entry.AmendmentSHA256 !== undefined && entry.AmendmentSHA256 !== digestOf(amendment)) {
    throw new Error('Commitment amendment digest mismatch');
  }
  return Object.freeze({ ...amendment, AmendmentSHA256: digestOf(amendment) });
};

export const amendCommitment = (commitment, changes, { reason, issuer = 'OWNER', eventID = null,
  at = new Date().toISOString() } = {}) => {
  const current = normalizeCommitment(commitment);
  if (['ACCEPTED', 'REJECTED'].includes(current.Status)) throw new Error('Terminal commitment cannot be amended');
  if (!changes || typeof changes !== 'object' || Array.isArray(changes) || Object.keys(changes).length === 0) {
    throw new Error('Amendment changes are required');
  }
  for (const key of Object.keys(changes)) {
    if (!AMENDABLE_FIELDS.has(key)) throw new Error(`Immutable commitment field: ${key}`);
  }
  const body = { Version: AMENDMENT_VERSION, CommitmentID: current.CommitmentID, At: at, Issuer: issuer,
    Reason: reason, EventID: eventID ?? `amendment-event-${digestOf([current.CommitmentID, current.ContractSHA256,
      changes, at]).slice(0, 32)}`, PreviousContractSHA256: current.ContractSHA256, Changes: changes };
  const amendment = amendmentOf({ ...body, AmendmentID: `amendment-${digestOf(body).slice(0, 32)}` });
  const base = { ...current };
  delete base.ContractSHA256;
  const amended = normalizeCommitment({ ...base, ...changes,
    Amendments: [...(current.Amendments ?? []), amendment] });
  return Object.freeze({ Commitment: amended, Amendment: amendment });
};

const markdownCell = (value) => String(value ?? '—').replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' ');
export const projectCommitmentMarkdown = (commitment) => {
  const c = commitment?.ContractSHA256 ? commitment : normalizeCommitment(commitment);
  const lines = [`# Agent Commitment ${c.CommitmentID}`, '',
    `- Status: **${c.Status}** (${projectStatus(c.Status)})`,
    `- Version: ${c.Version}`, `- Mission: ${c.MissionID}`, `- Task: ${c.TaskID}`,
    `- Attempt: ${c.Attempt}`, `- Agent: ${c.AgentID} (${c.Role})`,
    `- Objective: ${markdownCell(c.Objective)}`, `- Base commit: ${c.BaseCommit}`,
    `- Billing: ${c.Billing}`, `- Budget reservation: ${c.BudgetReservationID ?? 'none'}`,
    `- Project: ${c.Scope.ProjectID}`, `- Worktree: ${c.Scope.Worktree ?? 'none'}`,
    `- Issuer: ${c.Authority.Issuer}`, `- Expires: ${c.Authority.ExpiresAt ?? 'none'}`,
    `- Contract SHA-256: ${c.ContractSHA256}`, '',
    '## Capabilities', '', ...c.Capabilities.map((entry) => `- ${entry}`), '',
    '## Constraints', '', ...(c.Constraints.length ? c.Constraints.map((entry) => `- ${entry}`) : ['- none']), '',
    '## Deliverables', '', ...c.Deliverables.map((entry) => `- ${entry}`), '',
    '## Required evidence', '', `- Policy: ${c.RequiredEvidence.Policy}`,
    `- Independent reviewer: ${c.RequiredEvidence.Reviewer ? 'yes' : 'no'}`, '',
    '| Artifact |', '| --- |', ...c.RequiredEvidence.Artifacts.map((entry) => `| ${markdownCell(entry)} |`), '',
    '| Command | Invocation |', '| --- | --- |',
    ...c.RequiredEvidence.Commands.map((entry) => `| ${markdownCell(entry.Name)} | ${markdownCell(entry.Command)} |`), '',
    '## Completion policy', '',
    `- Require evidence: ${c.CompletionPolicy.RequireEvidence ? 'yes' : 'no'}`,
    `- Require integration: ${c.CompletionPolicy.RequireIntegration ? 'yes' : 'no'}`, ''];
  if ((c.Amendments ?? []).length) {
    lines.push('## Amendments', '', '| At | Issuer | Reason | Event | Previous contract |',
      '| --- | --- | --- | --- | --- |', ...c.Amendments.map((entry) => `| ${markdownCell(entry.At)} | ` +
        `${markdownCell(entry.Issuer)} | ${markdownCell(entry.Reason)} | ${markdownCell(entry.EventID)} | ` +
        `${entry.PreviousContractSHA256.slice(0, 12)}… |`), '');
  }
  if ((c.Transitions ?? []).length) {
    lines.push('## Transitions', '', '| From | To | At | Actor | Reason |', '| --- | --- | --- | --- | --- |',
      ...c.Transitions.map((entry) => `| ${markdownCell(entry.From)} | ${markdownCell(entry.To)} | ` +
        `${markdownCell(entry.At)} | ${markdownCell(entry.Actor)} | ${markdownCell(entry.Reason)} |`), '');
  }
  return `${lines.join('\n').trimEnd()}\n`;
};

const scopeOf = (scope, { legacy = false } = {}) => {
  if (!scope || typeof scope !== 'object') throw new Error('Commitment scope is required');
  const project = identifier('ProjectID', scope.ProjectID);
  const checked = { ProjectID: project };
  if (scope.Projects !== undefined) {
    if (!Array.isArray(scope.Projects) || !scope.Projects.includes(project)) throw new Error('Contradictory project scope');
    checked.Projects = scope.Projects.map((item) => identifier('Projects entry', item));
  }
  if (scope.Worktree !== undefined && scope.Worktree !== null) checked.Worktree = text('Worktree', scope.Worktree, { max: 1024 });
  if (scope.AllowedPaths !== undefined) {
    if (!Array.isArray(scope.AllowedPaths)) throw new Error('AllowedPaths must be an array');
    checked.AllowedPaths = scope.AllowedPaths.map((path) => relative('AllowedPaths entry', path));
  }
  if (legacy) return checked;
  return checked;
};

const capabilitiesOf = (capabilities) => {
  if (!Array.isArray(capabilities) || capabilities.length === 0) throw new Error('Commitment capabilities are required');
  const unique = [...new Set(capabilities)];
  if (unique.length !== capabilities.length) throw new Error('Duplicate commitment capability');
  for (const capability of unique) if (!CAPABILITIES.includes(capability)) throw new Error(`Unknown capability: ${String(capability)}`);
  return unique;
};

const constraintsOf = (constraints, capabilities) => {
  if (!Array.isArray(constraints)) throw new Error('Commitment constraints must be an array');
  const checked = constraints.map((constraint, index) => text(`Constraint ${index}`, constraint, { max: 512 }));
  for (const constraint of checked) {
    if (constraint.startsWith('FORBID:') && capabilities.includes(constraint.slice(7))) {
      throw new Error(`Contradictory scope: ${constraint.slice(7)} is both granted and forbidden`);
    }
  }
  return checked;
};

const requiredEvidenceOf = (required) => {
  if (!required || typeof required !== 'object') throw new Error('Required evidence policy is missing');
  if (required.Policy !== 'independent') throw new Error('Evidence policy must be independent');
  const artifacts = required.Artifacts ?? [];
  const commands = required.Commands ?? [];
  if (!Array.isArray(artifacts) || !Array.isArray(commands)) throw new Error('Required evidence lists must be arrays');
  return {
    Policy: 'independent',
    Artifacts: artifacts.map((entry) => relative('Required artifact', entry)),
    Commands: commands.map((entry) => ({ Name: identifier('Required command name', entry?.Name),
      Command: text('Required command', entry?.Command, { max: 1024 }) })),
    Reviewer: required.Reviewer === true
  };
};

const normalizeV2 = (input) => {
  if (input.Legacy === true && input.BaseCommit !== '0'.repeat(40)) throw new Error('Legacy commitments must not claim a code base');
  const role = input.Role;
  if (!ROLES.includes(role)) throw new Error(`Unsupported commitment role: ${String(role)}`);
  const status = input.Status ?? 'PROPOSED';
  if (!LIFECYCLE[status]) throw new Error(`Unsupported commitment status: ${String(status)}`);
  const capabilities = capabilitiesOf(input.Capabilities);
  const baseCommit = input.BaseCommit;
  if (input.Legacy === true) {
    if (baseCommit !== '0'.repeat(40)) throw new Error('Legacy commitments must not claim a code base');
  } else if (typeof baseCommit !== 'string' || !COMMIT.test(baseCommit) || baseCommit === '0'.repeat(40)) {
    throw new Error(`Invalid BaseCommit: ${String(baseCommit)}`);
  }
  const budgetReservationID = input.BudgetReservationID ?? null;
  if (budgetReservationID !== null) identifier('BudgetReservationID', budgetReservationID);
  const billing = input.Billing ?? 'PAID';
  if (!BILLING.includes(billing)) throw new Error(`Unsupported billing class: ${String(billing)}`);
  if (input.Legacy !== true && billing !== 'LOCAL' && budgetReservationID === null && capabilities.some((capability) =>
    ['edit', 'credentials'].includes(capability))) throw new Error('Budget reservation is required for paid capabilities');
  const attempt = input.Attempt ?? 1;
  if (!Number.isInteger(attempt) || attempt < 1) throw new Error('Attempt must be a positive integer');
  const authority = input.Authority;
  if (!authority || typeof authority !== 'object') throw new Error('Commitment authority is required');
  if (authority.ExpiresAt !== undefined && authority.ExpiresAt !== null) timestamp('Authority.ExpiresAt', authority.ExpiresAt);
  const completion = input.CompletionPolicy;
  if (!completion || completion.RequireEvidence !== true) throw new Error('Completion policy must require evidence');
  if (input.Amendments !== undefined && !Array.isArray(input.Amendments)) throw new Error('Amendments must be an array');
  const amendments = (input.Amendments ?? []).map(amendmentOf);
  if (input.Transitions !== undefined && !Array.isArray(input.Transitions)) throw new Error('Transitions must be an array');
  const transitions = (input.Transitions ?? []).map((entry, index) => {
    if (!entry || typeof entry !== 'object' || !LIFECYCLE[entry.From] || !LIFECYCLE[entry.To] ||
      !canTransition(entry.From, entry.To)) throw new Error(`Invalid transition history at ${index}`);
    return { From: entry.From, To: entry.To, At: timestamp('Transition.At', entry.At),
      Reason: entry.Reason ?? null, Actor: entry.Actor ?? null, EvidenceSHA256: entry.EvidenceSHA256 ?? null };
  });
  const record = {
    Version: CONTRACT_VERSION,
    CommitmentID: identifier('CommitmentID', input.CommitmentID),
    MissionID: identifier('MissionID', input.MissionID),
    TaskID: identifier('TaskID', input.TaskID),
    Attempt: attempt,
    AgentID: identifier('AgentID', input.AgentID),
    Role: role,
    Objective: text('Objective', input.Objective, { max: 4096 }),
    BaseCommit: baseCommit,
    Scope: scopeOf(input.Scope),
    Capabilities: capabilities,
    Constraints: constraintsOf(input.Constraints ?? [], capabilities),
    Deliverables: (input.Deliverables ?? []).map((entry) => text('Deliverable', entry, { max: 1024 })),
    RequiredEvidence: requiredEvidenceOf(input.RequiredEvidence),
    Authority: { Issuer: identifier('Authority.Issuer', authority.Issuer),
      ExpiresAt: authority.ExpiresAt ?? null },
    BudgetReservationID: budgetReservationID,
    Billing: billing,
    CompletionPolicy: { RequireEvidence: true, RequireIntegration: completion.RequireIntegration === true },
    Status: status,
    ParentCommitmentID: input.ParentCommitmentID === undefined || input.ParentCommitmentID === null ?
      null : identifier('ParentCommitmentID', input.ParentCommitmentID),
    Amendments: amendments,
    UpdatedAt: input.UpdatedAt ? timestamp('UpdatedAt', input.UpdatedAt) : transitions.at(-1)?.At ?? null,
    Transitions: transitions,
    Legacy: input.Legacy === true
  };
  if (record.Deliverables.length === 0) throw new Error('Commitment deliverables are required');
  return Object.freeze({ ...record, ContractSHA256: digestOf(record) });
};

export const upgradeCommitment = (input) => {
  if (!input || typeof input !== 'object') throw new Error('Commitment must be an object');
  if (input.Version === CONTRACT_VERSION) return normalizeV2(input);
  if (input.Version === LEGACY_CONTRACT_VERSION || (input.Version === undefined && input.CommitmentID !== undefined &&
    input.Capabilities === undefined)) {
    const acceptance = input.Acceptance ?? {};
    const tests = Array.isArray(acceptance.Tests) ? acceptance.Tests : [];
    return normalizeV2({
      CommitmentID: input.CommitmentID, MissionID: input.MissionID, TaskID: input.TaskID, Attempt: 1,
      AgentID: input.AgentID, Role: input.Role, Objective: `Legacy task ${input.TaskID}`, BaseCommit: '0'.repeat(40),
      Scope: input.Scope, Capabilities: ROLE_CAPABILITIES[input.Role] ?? ['read'], Constraints: [],
      Deliverables: acceptance.Artifacts?.length ? acceptance.Artifacts : ['legacy-task'],
      RequiredEvidence: { Policy: 'independent', Artifacts: acceptance.Artifacts ?? [],
        Commands: tests.map((entry) => ({ Name: entry.Name, Command: entry.Command })), Reviewer: acceptance.Reviewer === true },
      Authority: { Issuer: 'LEGACY', ExpiresAt: input.Limits?.DeadlineAt ?? null }, BudgetReservationID: null,
      CompletionPolicy: { RequireEvidence: true, RequireIntegration: true },
      Status: LEGACY_STATUS[input.Status] ?? 'PROPOSED', Legacy: true
    });
  }
  throw new Error(`Unsupported commitment version: ${String(input.Version)}`);
};
export const normalizeCommitment = (input) => {
  if (!input || typeof input !== 'object') throw new Error('Commitment must be an object');
  if (input.Version === CONTRACT_VERSION) return normalizeV2(input);
  if (input.Version === LEGACY_CONTRACT_VERSION) return upgradeCommitment(input);
  throw new Error(`Unsupported commitment version: ${String(input.Version)}`);
};

export const canTransition = (from, to) => Boolean(LIFECYCLE[from]?.includes(to));
export const projectStatus = (status) => PUBLIC_STATUS[status] ?? 'UNKNOWN';

const bindingOf = (commitment) => ({ MissionID: commitment.MissionID, TaskID: commitment.TaskID,
  Attempt: commitment.Attempt, CodeSHA: commitment.BaseCommit });

export const transition = (commitment, to, { at: when = new Date().toISOString(), evidence = null,
  reason = null, actor = null } = {}) => {
  const from = commitment?.Status;
  if (!LIFECYCLE[from]) return { Ok: false, Reason: 'UNKNOWN_STATUS', From: from ?? null, To: to };
  if (!LIFECYCLE[to]) return { Ok: false, Reason: 'UNKNOWN_STATUS', From: from, To: to };
  if (!canTransition(from, to)) return { Ok: false, Reason: 'INVALID_TRANSITION', From: from, To: to };
  if (to === 'VERIFIED') {
    if (!evidence) return { Ok: false, Reason: 'EVIDENCE_REQUIRED', From: from, To: to };
    if (evidence.Verdict !== 'PASS' || (evidence.Findings ?? []).length > 0) {
      return { Ok: false, Reason: 'EVIDENCE_NOT_VERIFIED', From: from, To: to };
    }
    const required = bindingOf(commitment);
    for (const [field, value] of Object.entries(required)) {
      if (evidence.Binding?.[field] !== value) return { Ok: false, Reason: 'EVIDENCE_MISMATCH', Field: field, From: from, To: to };
    }
  }
  if (to === 'ACCEPTED' && from !== 'INTEGRATED') return { Ok: false, Reason: 'INTEGRATION_REQUIRED', From: from, To: to };
  const history = [...(commitment.Transitions ?? []), { From: from, To: to, At: when, Reason: reason,
    Actor: actor?.AgentID ?? null, EvidenceSHA256: evidence?.ManifestSHA256 ?? null }];
  const updated = { ...commitment, Status: to, UpdatedAt: when, Transitions: history };
  if (evidence) updated.Evidence = { ManifestSHA256: evidence.ManifestSHA256, Verdict: evidence.Verdict,
    Binding: evidence.Binding, Findings: evidence.Findings };
  return { Ok: true, Reason: 'TRANSITIONED', From: from, To: to, Commitment: Object.freeze(updated) };
};

export const effectiveCapabilities = (actor, now = new Date()) => {
  if (!actor || typeof actor !== 'object' || !ROLE_CAPABILITIES[actor.Role]) return [];
  if (actor.Revoked === true) return [];
  if (typeof actor.ExpiresAt === 'string' && Date.parse(actor.ExpiresAt) <= now.getTime()) return [];
  const granted = Array.isArray(actor.Capabilities) ? actor.Capabilities : [];
  return ROLE_CAPABILITIES[actor.Role].filter((capability) => granted.includes(capability));
};

export const authorize = (actor, capability, scope = {}, now = new Date()) => {
  const effective = effectiveCapabilities(actor, now);
  const deny = (Reason) => ({ Allowed: false, Reason, Capability: capability, EffectiveCapabilities: effective });
  if (!actor || !ROLE_CAPABILITIES[actor.Role]) return deny('UNKNOWN_ROLE');
  if (!CAPABILITIES.includes(capability)) return deny('UNKNOWN_CAPABILITY');
  if (actor.Revoked === true) return deny('REVOKED');
  if (typeof actor.ExpiresAt === 'string' && Date.parse(actor.ExpiresAt) <= now.getTime()) return deny('EXPIRED');
  if (!ROLE_CAPABILITIES[actor.Role].includes(capability)) return deny('ROLE_CEILING');
  if (!effective.includes(capability)) return deny('CAPABILITY_DENIED');
  if (!GLOBAL_ROLES.has(actor.Role)) {
    if (typeof actor.ProjectID !== 'string' || actor.ProjectID.length === 0) return deny('SCOPE_REQUIRED');
    if (scope.ProjectID !== undefined && actor.ProjectID !== scope.ProjectID) return deny('PROJECT_SCOPE_MISMATCH');
    if (scope.TaskID !== undefined && actor.Role !== 'SUPERVISOR' && actor.TaskID !== scope.TaskID) {
      return deny('TASK_SCOPE_MISMATCH');
    }
    if (scope.Worktree !== undefined && actor.Role === 'WORKER' && actor.Worktree !== scope.Worktree) {
      return deny('WORKTREE_SCOPE_MISMATCH');
    }
  }
  if (scope.CostUSD === 'UNKNOWN') return deny('UNKNOWN_COST');
  const budget = actor.Budget ?? {};
  if (Number.isFinite(scope.CostUSD) && scope.CostUSD > 0 && budget.Authority !== BUDGET_AUTHORITY) {
    return deny('UNMANAGED_BUDGET');
  }
  if (Number.isFinite(budget.MaxAttempts) && (budget.Attempts ?? 0) >= budget.MaxAttempts) return deny('ATTEMPTS_EXHAUSTED');
  if (Number.isFinite(budget.MaxUSD)) {
    if (budget.Authority !== BUDGET_AUTHORITY) return deny('UNMANAGED_BUDGET');
    const spent = Number.isFinite(budget.SpentUSD) ? budget.SpentUSD : 0;
    const cost = Number.isFinite(scope.CostUSD) ? scope.CostUSD : 0;
    if (spent + cost > budget.MaxUSD) return deny('BUDGET_EXHAUSTED');
  }
  return { Allowed: true, Reason: 'AUTHORIZED', Capability: capability, EffectiveCapabilities: effective };
};

export const authorizeTransition = (commitment, to, actor, now = new Date()) => {
  const capability = TRANSITION_CAPABILITY[to];
  if (!capability) return { Allowed: false, Reason: 'UNKNOWN_TRANSITION', Capability: null, EffectiveCapabilities: [] };
  return authorize(actor, capability, { ProjectID: commitment?.Scope?.ProjectID, TaskID: commitment?.TaskID,
    Worktree: commitment?.Scope?.Worktree, CostUSD: 0 }, now);
};

export const delegate = (parent, request, now = new Date()) => {
  const parentEffective = effectiveCapabilities(parent, now);
  if (parentEffective.length === 0) return { Ok: false, Reason: 'PARENT_UNAUTHORIZED' };
  if (!request || !Array.isArray(request.Capabilities) || request.Capabilities.length === 0) {
    return { Ok: false, Reason: 'CAPABILITIES_REQUIRED' };
  }
  const ceiling = ROLE_CAPABILITIES[request.Role];
  if (!ceiling) return { Ok: false, Reason: 'UNKNOWN_ROLE' };
  for (const capability of request.Capabilities) {
    if (!parentEffective.includes(capability) || !ceiling.includes(capability)) {
      return { Ok: false, Reason: 'DELEGATION_EXCEEDS_AUTHORITY', Capability: capability };
    }
  }
  if (request.ProjectID !== undefined && request.ProjectID !== parent.ProjectID) {
    return { Ok: false, Reason: 'DELEGATION_SCOPE_MISMATCH' };
  }
  if (typeof request.AgentID !== 'string' || !IDENTIFIER.test(request.AgentID)) return { Ok: false, Reason: 'INVALID_AGENT' };
  const parentExpiry = Number.isFinite(Date.parse(parent.ExpiresAt)) ? Date.parse(parent.ExpiresAt) : Infinity;
  const requestedExpiry = Number.isFinite(Date.parse(request.ExpiresAt)) ? Date.parse(request.ExpiresAt) : Infinity;
  const expiry = Math.min(parentExpiry, requestedExpiry);
  return { Ok: true, Reason: 'DELEGATED', Actor: { AgentID: request.AgentID, Role: request.Role,
    Capabilities: [...request.Capabilities], ProjectID: request.ProjectID ?? parent.ProjectID,
    TaskID: request.TaskID ?? parent.TaskID ?? null,
    Worktree: request.Worktree ?? parent.Worktree ?? null,
    ExpiresAt: Number.isFinite(expiry) ? new Date(expiry).toISOString() : null,
    DelegatedFrom: parent.AgentID } };
};

export const assertRunnable = (commitment, { head, now = new Date() } = {}) => {
  if (commitment?.Legacy === true) return { Allowed: false, Reason: 'LEGACY_NOT_RUNNABLE' };
  if (commitment?.Billing === 'UNKNOWN') return { Allowed: false, Reason: 'BILLING_UNKNOWN' };
  if (commitment?.Status !== 'AUTHORIZED') return { Allowed: false, Reason: 'NOT_AUTHORIZED' };
  if (typeof head !== 'string' || !COMMIT.test(head) || commitment.BaseCommit !== head) {
    return { Allowed: false, Reason: 'BASE_COMMIT_STALE' };
  }
  if (commitment.Authority?.ExpiresAt && Date.parse(commitment.Authority.ExpiresAt) <= now.getTime()) {
    return { Allowed: false, Reason: 'AUTHORITY_EXPIRED' };
  }
  return { Allowed: true, Reason: 'RUNNABLE' };
};

const defaultReader = (path) => readFile(path);

export const createEvidenceManifest = async ({ commitment, artifacts = [], commands = [], environment = {},
  reviewer = null, provenance = {} }, { readFile: reader = defaultReader, now = new Date().toISOString(),
  worktreeFingerprint = null } = {}) => {
  const record = commitment?.Version === CONTRACT_VERSION ? commitment : normalizeCommitment(commitment);
  if (worktreeFingerprint !== null && !DIGEST.test(worktreeFingerprint)) throw new Error('Invalid worktree fingerprint');
  const entries = [];
  for (const artifact of artifacts) {
    const path = text('Evidence artifact', typeof artifact === 'string' ? artifact : artifact?.Path);
    const bytes = await reader(path);
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes));
    entries.push({ Path: path, Bytes: buffer.length, SHA256: sha256(buffer) });
  }
  const executed = commands.map((entry) => {
    if (!Number.isInteger(entry?.ExitCode)) throw new Error('Evidence exit code must be an integer');
    const State = entry.State ?? 'COMPLETED';
    if (!['COMPLETED', 'FAILED', 'INTERRUPTED', 'UNKNOWN'].includes(State)) throw new Error('Invalid evidence command state');
    return { Name: identifier('Evidence command name', entry?.Name), Command: text('Evidence command', entry?.Command,
      { max: 1024 }), ExitCode: entry.ExitCode, State,
      StartedAt: entry.StartedAt ? timestamp('StartedAt', entry.StartedAt) : null,
      FinishedAt: entry.FinishedAt ? timestamp('FinishedAt', entry.FinishedAt) : null,
      ToolVersion: entry.ToolVersion ? text('ToolVersion', entry.ToolVersion, { max: 256 }) : null,
      ...(entry.DependencyLoad ? { DependencyLoad: entry.DependencyLoad } : {}) };
  });
  const reviewed = reviewer === null ? null : { AgentID: identifier('Reviewer', reviewer?.AgentID),
    Role: reviewer?.Role ?? 'REVIEWER' };
  const body = { Version: EVIDENCE_VERSION, ManifestID: `evidence-${record.CommitmentID}-${record.Attempt}`,
    CommitmentID: record.CommitmentID, MissionID: record.MissionID, TaskID: record.TaskID, Attempt: record.Attempt,
    CodeSHA: record.BaseCommit, WorktreeFingerprint: worktreeFingerprint, CreatedAt: now, Artifacts: entries,
    Commands: executed, Environment: { Node: environment.Node ?? process.version,
      Platform: environment.Platform ?? process.platform, Image: environment.Image ?? null },
    Reviewer: reviewed, Provenance: { WorkerID: provenance.WorkerID ?? record.AgentID,
      ExecutionID: provenance.ExecutionID ?? null }, LogRequired: provenance.LogRequired === true, Status: 'OBSERVED' };
  return Object.freeze({ ...body, ManifestSHA256: digestOf(body) });
};

export const verifyEvidenceManifest = async (manifest, { readFile: reader = defaultReader, expected = {}, worktree = null } = {}) => {
  const findings = [];
  const report = (Code, detail = {}) => findings.push({ Code, ...detail });
  if (!manifest || typeof manifest !== 'object' || manifest.Version !== EVIDENCE_VERSION) {
    return Object.freeze({ Verdict: 'FAIL', Findings: [{ Code: 'UNSUPPORTED_VERSION' }], Binding: null,
      ManifestSHA256: null });
  }
  for (const field of ['ManifestID', 'CommitmentID', 'MissionID', 'TaskID', 'CodeSHA']) {
    if (typeof manifest[field] !== 'string' || manifest[field].length === 0) report('INVALID_MANIFEST', { Field: field });
  }
  if (!Number.isInteger(manifest.Attempt) || manifest.Attempt < 1) report('INVALID_MANIFEST', { Field: 'Attempt' });
  if (!EVIDENCE_STATES.includes(manifest.Status)) report('INVALID_EVIDENCE_STATE');
  else if (!VERIFIABLE_EVIDENCE.includes(manifest.Status)) report('EVIDENCE_NOT_RUN', { Status: manifest.Status });
  for (const [field, value] of Object.entries(expected)) {
    if (value === undefined || value === null) continue;
    if (field === 'RequireReviewer' || field === 'ReviewerID' || field === 'ExecutionID') continue;
    if (field === 'RequiredArtifacts' || field === 'RequiredCommands') continue;
    if (manifest[field] !== value) report(field === 'CodeSHA' ? 'STALE_CODE' : 'BINDING_MISMATCH', { Field: field });
  }
  if (expected.WorktreeFingerprint !== undefined && manifest.WorktreeFingerprint !== expected.WorktreeFingerprint) {
    report('WORKTREE_MISMATCH');
  }
  if (expected.ExecutionID !== undefined && manifest.Provenance?.ExecutionID !== expected.ExecutionID) {
    report('BINDING_MISMATCH', { Field: 'ExecutionID' });
  }
  const artifacts = Array.isArray(manifest.Artifacts) ? manifest.Artifacts : [];
  const commands = Array.isArray(manifest.Commands) ? manifest.Commands : [];
  const seen = new Set();
  for (const entry of artifacts) {
    if (typeof entry?.Path !== 'string' || !DIGEST.test(entry?.SHA256 ?? '') || !Number.isInteger(entry?.Bytes)) {
      report('INVALID_ARTIFACT', { Path: entry?.Path ?? null });
      continue;
    }
    if (seen.has(entry.Path)) report('DUPLICATE_ARTIFACT', { Path: entry.Path });
    seen.add(entry.Path);
    let bytes;
    try {
      bytes = await reader(entry.Path);
    } catch (error) {
      report(error?.code === 'ENOENT' ? 'MISSING_ARTIFACT' : 'UNREADABLE_ARTIFACT', { Path: entry.Path });
      continue;
    }
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes));
    if (buffer.length !== entry.Bytes) report('SIZE_MISMATCH', { Path: entry.Path });
    if (sha256(buffer) !== entry.SHA256) report('DIGEST_MISMATCH', { Path: entry.Path });
  }
  for (const entry of commands) {
    if (typeof entry?.Name !== 'string' || typeof entry?.Command !== 'string' || !Number.isInteger(entry?.ExitCode)) {
      report('INVALID_TEST', { Command: entry?.Command ?? null });
    } else {
      if (entry.State === 'INTERRUPTED') report('INTERRUPTED_TEST', { Command: entry.Command });
      if (entry.State === 'UNKNOWN') report('TEST_STATE_UNKNOWN', { Command: entry.Command });
      if (entry.State === 'FAILED' && entry.ExitCode === 0) report('INVALID_TEST_STATE', { Command: entry.Command });
      if (entry.ExitCode !== 0) report('NEGATIVE_TEST', { Command: entry.Command, ExitCode: entry.ExitCode });
      if (entry.StartedAt && entry.FinishedAt && Date.parse(entry.FinishedAt) < Date.parse(entry.StartedAt)) {
        report('INVALID_TEST_TIMESTAMPS', { Command: entry.Command });
      }
    }
  }
  for (const required of expected.RequiredArtifacts ?? []) {
    const parts = required.split(/[\\/]/u);
    const scoped = worktree && isAbsolute(worktree) && parts.length > 1 &&
      parts.every(part => part && part !== '.' && part !== '..') && !isAbsolute(required);
    const matches = artifacts.some(({ Path }) => {
      if (typeof Path !== 'string') return false;
      if (Path === required || Path.split(/[\\/]/u).at(-1) === required) return true;
      return scoped && isAbsolute(Path) && relativePath(worktree, Path).split(sep).join('/') === parts.join('/');
    });
    if (!matches) report('MISSING_REQUIRED_ARTIFACT', { Path: required });
  }
  for (const required of expected.RequiredCommands ?? []) {
    if (!commands.some((entry) => entry.Name === required)) report('MISSING_REQUIRED_COMMAND', { Name: required });
  }
  if (expected.RequireReviewer === true && !manifest.Reviewer) report('MISSING_REVIEWER');
  if (manifest.Reviewer) {
    if (!['REVIEWER', 'SUPERVISOR', 'OWNER'].includes(manifest.Reviewer.Role)) report('REVIEWER_UNAUTHORIZED');
    if (typeof manifest.Reviewer.AgentID !== 'string' || !manifest.Reviewer.AgentID) report('INVALID_REVIEWER');
    if (manifest.Reviewer.AgentID === manifest.Provenance?.WorkerID) report('REVIEWER_NOT_INDEPENDENT');
    if (expected.ReviewerID !== undefined && manifest.Reviewer.AgentID !== expected.ReviewerID) report('REVIEWER_MISMATCH');
  }
  if (artifacts.length === 0 && commands.length === 0) report('EMPTY_EVIDENCE');
  const source = { ...manifest };
  delete source.ManifestSHA256;
  delete source.Verdict;
  const ManifestSHA256 = digestOf(source);
  if (manifest.ManifestSHA256 !== undefined && manifest.ManifestSHA256 !== ManifestSHA256) {
    report('MANIFEST_TAMPERED');
  }
  return Object.freeze({ Verdict: findings.length === 0 ? 'PASS' : 'FAIL',
    Findings: Object.freeze(findings.map((finding) => Object.freeze(finding))),
    Binding: Object.freeze(bindingOfManifest(manifest)), ManifestSHA256 });
};

const bindingOfManifest = (manifest) => ({ MissionID: manifest.MissionID ?? null, TaskID: manifest.TaskID ?? null,
  Attempt: manifest.Attempt ?? null, CodeSHA: manifest.CodeSHA ?? null });
