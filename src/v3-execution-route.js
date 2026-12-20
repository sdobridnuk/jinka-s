// SPDX-License-Identifier: MIT

import { join } from 'node:path';
import { createPublicKey, sign, verify } from 'node:crypto';
import { editorProfilesMatch, missionConnectionPins } from './cli-connection-profiles.js';
import { nextGoalMissionTask } from './engineering-goal-plan.js';
import { digestOf } from './agent-commitment.js';
import { missionBudgetLedger } from './mission-budget-ledger.js';
import { quotaControlForRole } from './v3-quota-control.js';

export const executionRouteKind = 'V3_CODEX_EXECUTION';
export const executionLedgerName = 'model-execution.jsonl';
export const profileExecutionLedgerName = 'profile-execution.jsonl';
const roles = Object.freeze({ PLANNING:'SUPERVISOR', RUNNING:'WORKER', REVIEWING:'REVIEWER' });
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const requireScope = ok => { if (!ok) throw Error('V3_EXECUTION_ROUTE_UNVERIFIED'); };

let legacyExecutionBudgetID;
let legacyExecutionProfiles;

export function registerLegacyExecutionProfiles({ profiles, selection, interfaceName }) {
  requireScope(!legacyExecutionProfiles && typeof interfaceName === 'string' && interfaceName.length > 0 &&
    Object.keys(roles).every(stage => Object.hasOwn(profiles, selection[stage])));
  legacyExecutionProfiles = Object.freeze({ profiles:Object.freeze({...profiles}),
    selection:Object.freeze({...selection}), interfaceName });
}

export function registerLegacyExecutionBudget(id) {
  requireScope(!legacyExecutionBudgetID && /^[a-z][a-z0-9-]{0,80}$/.test(id));
  legacyExecutionBudgetID = id;
}

export function executionLedger(path) {
  requireScope(legacyExecutionProfiles);
  return missionBudgetLedger(path, { BudgetID:legacyExecutionBudgetID ?? 'model-execution', maxRequests:0, maxInputTokens:0, maxOutputTokens:0,
    maxCostUsd:0, ExecutionOnly:true, maxWorkerRuns:null, maxOutputTokensPerRequest:1, inputTokensPerByteCeiling:1,
    ProviderConcurrency:{openai:1}, SubscriptionProfileIDs:Object.keys(roles).map(stage => legacyExecutionProfiles.selection[stage]) });
}

const profileRoles = {SUPERVISOR:'Supervisor', WORKER:'Worker', REVIEWER:'REVIEW', TEST_ENGINEER:'TEST'};

export function profileExecutionLedger(path, pins, version = 1) {
  requireScope(Array.isArray(pins) && pins.length > 0);
  const protocols = new Map();
  for (const pin of pins) {
    requireScope(['native','responses'].includes(pin.Protocol) &&
      (!protocols.has(pin.ProfileID) || protocols.get(pin.ProfileID) === pin.Protocol));
    protocols.set(pin.ProfileID,pin.Protocol);
  }
  return missionBudgetLedger(path, { BudgetID:'profile-execution', PolicyVersion:version, ExecutionOnly:true,
    ExecutionProtocols:Object.fromEntries(protocols), maxRequests:0, maxInputTokens:0,
    maxOutputTokens:0, maxCostUsd:0, maxWorkerRuns:null, maxOutputTokensPerRequest:1, inputTokensPerByteCeiling:1,
    ProviderConcurrency:Object.fromEntries(pins.map(pin => [pin.Protocol === 'native' ? 'openai' : 'profile_gateway',1])),
    SubscriptionProfileIDs:[...protocols.keys()].sort() });
}

// Existing grants carry a deployment-specific network constraint. A signed
// connection profile can instead delegate transport routing to its host OS.
export function executionNetworkAllowed(grant) {
  if (grant?.Bounds?.Network === 'HOST_OS') {
    return grant.Kind === executionRouteKind && !!grant.ConnectionProfile &&
      grant.VPN === undefined && grant.DirectFallback === undefined;
  }
  return !!legacyExecutionProfiles && grant?.VPN === legacyExecutionProfiles.interfaceName && grant.DirectFallback === false;
}

export function profileFromGrant(grant) {
  if (!grant?.ConnectionProfile) return Object.hasOwn(legacyExecutionProfiles?.profiles ?? {},grant?.ProfileID) ?
    legacyExecutionProfiles.profiles[grant.ProfileID] : null;
  const pin = grant.ConnectionProfile;
  requireScope(grant.Kind === executionRouteKind && pin.Role === profileRoles[grant.Role] &&
    pin.ProfileID === grant.ProfileID && pin.ModelID === grant.ModelID && pin.Effort === grant.ReasoningEffort &&
    pin.Runtime === 'CodexCLI' && hash(pin.Digest) && hash(grant.PolicyDigest));
  const native = pin.Protocol === 'native';
  requireScope(native || pin.Protocol === 'responses');
  return {ProfileID:pin.ProfileID, Runtime:pin.Runtime, ModelID:pin.ModelID, ReasoningEffort:pin.Effort,
    Provider:native ? 'openai' : 'profile_gateway', BillingClass:native ? 'cli_subscription' : 'external_model_execution',
    EndpointProfile:native ? 'codex_chatgpt' : 'profile_responses',
    ProfileBinding:{ProfileRevision:pin.Revision, ProfileDigest:pin.Digest, Role:grant.Role, CLIAdapter:pin.Runtime,
      CLIVersion:pin.CLIVersion, PolicyDigest:grant.PolicyDigest, ExecutionGrantID:digestOf(grant)}};
}

const verifiedProfileRoutes = new WeakMap();

export function executionLedgerForRoute(directory, route) {
  if (route?.Version !== 2) return executionLedger(join(directory, executionLedgerName));
  requireScope(verifiedProfileRoutes.get(route) === digestOf(route));
  return profileExecutionLedger(join(directory, profileExecutionLedgerName), missionConnectionPins(route.ConnectionPolicy),route.BudgetPolicyVersion);
}

function verifyProfilePolicy(route, issuer) {
  const {Signature,...signed} = route;
  requireScope(issuer && typeof Signature === 'string');
  const key = createPublicKey(issuer);
  requireScope(key.asymmetricKeyType === 'ed25519' && verify(null,
    Buffer.from('jinka-profile-route-v1\n'+digestOf(signed)),key,Buffer.from(Signature,'base64')));
  const pins = missionConnectionPins(route.ConnectionPolicy);
  for (const grant of route.Grants) {
    const pin = pins.find(p => p.Role === profileRoles[grant.Role]);
    requireScope(pin && grant.PolicyDigest === digestOf(route.ConnectionPolicy) && digestOf(pin) === digestOf(grant.ConnectionProfile));
    profileFromGrant(grant);
  }
  return profileExecutionLedger('unused-profile-policy',pins,route.BudgetPolicyVersion).policy();
}

export function signProfileRoute(payload, privateKey) {
  const ledger = profileExecutionLedger('unused-profile-policy',missionConnectionPins(payload.ConnectionPolicy),payload.BudgetPolicyVersion);
  const signed = {...payload,BudgetPolicySHA256:digestOf(ledger.policy())};
  return {...signed,Signature:sign(null,Buffer.from('jinka-profile-route-v1\n'+digestOf(signed)),privateKey).toString('base64')};
}

export function verifyExecutionRoute(route, configSHA256, sourceSHA, at, issuer) {
  const bound = route?.Version === 2;
  const limits = bound ? verifyProfilePolicy(route,issuer) : executionLedger(executionLedgerName).policy();
  requireScope(bound || (!route?.ConnectionPolicy && route?.Grants?.every(g => !g.ConnectionProfile && !g.PolicyDigest)));
  requireScope(route?.Kind === executionRouteKind && (bound || route.Version === 1) && route.OwnerApproved === true &&
    route.AdminUID === 0 && hash(route.IssuanceSHA256) && hash(route.OwnerEvidenceSHA256) &&
    hash(route.QualificationSHA256) && hash(configSHA256) && route.ConfigSHA256 === configSHA256 &&
    /^[a-f0-9]{40}$/.test(sourceSHA) && route.CandidateSHA === sourceSHA &&
    route.BudgetPolicySHA256 === digestOf(limits) &&
    Number.isSafeInteger(route.IssuedAt) && route.IssuedAt <= at && Date.parse(route.ExpiresAt) > at &&
    Array.isArray(route.Grants) && (route.Grants.length > 0 || bound && (route.IndependentTest?.Provenance === 'INDEPENDENT_EXECUTOR' ||
      route.StageGrantMode === 'SIGNED_STAGE' && !route.ParentPolicySHA256)) && route.Grants.length <= 64 &&
    !Object.hasOwn(route,'BootstrapApprovalSHA256') && !Object.hasOwn(route,'LiveScope'));
  if (bound) verifiedProfileRoutes.set(route,digestOf(route));
  return route;
}

// The installed host contract stays pinned by the running Controller/Broker.
export function stageGrantKey(goal) {
  let revision = goal.Revision;
  if (goal.Lease) revision -= goal.Lease.DispatchAuthorizedAt ? 2 : 1;
  requireScope(hash(goal.RegistrationSHA256) && Number.isSafeInteger(revision) && revision >= 1 &&
    ['PLANNING','RUNNING','VERIFYING','REVIEWING'].includes(goal.Stage));
  return digestOf({GoalID:goal.GoalID,ProjectID:goal.ProjectID,RegistrationSHA256:goal.RegistrationSHA256,
    Stage:goal.Stage,Revision:revision,CheckpointSHA256:goal.LastCheckpoint?.SHA256 ?? null});
}

export function signMissionPolicy(host, goal, mission, privateKey) {
  requireScope(verifiedProfileRoutes.get(host) === digestOf(host) && host.StageGrantMode === 'SIGNED_STAGE' &&
    mission.GoalID === goal.GoalID && mission.ProjectID === goal.ProjectID &&
    mission.RegistrationSHA256 === goal.RegistrationSHA256);
  const document = {...mission,Kind:'AUTHORIZED_MISSION',ParentPolicySHA256:digestOf(host)};
  return {...document,Signature:sign(null,Buffer.from('jinka-mission-v1\n'+digestOf(document)),privateKey).toString('base64')};
}

export function verifyMissionPolicy(host, goal, document, issuer, at = Date.now()) {
  verifyExecutionRoute(host,host.ConfigSHA256,host.CandidateSHA,at,issuer);
  const {Signature,...mission} = document;
  const key = createPublicKey(issuer);
  requireScope(key.asymmetricKeyType === 'ed25519' && typeof Signature === 'string' &&
    verify(null,Buffer.from('jinka-mission-v1\n'+digestOf(mission)),key,Buffer.from(Signature,'base64')) &&
    host.StageGrantMode === 'SIGNED_STAGE' && mission.Kind === 'AUTHORIZED_MISSION' &&
    mission.ParentPolicySHA256 === digestOf(host) && mission.RegistrationSHA256 === goal.RegistrationSHA256 &&
    mission.ProjectID === goal.ProjectID && mission.GoalID === goal.GoalID && editorProfilesMatch(goal, host) &&
    typeof mission.MissionID === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(mission.MissionID) &&
    typeof mission.PlanningTaskID === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(mission.PlanningTaskID) &&
    /^[a-f0-9]{40}$/.test(mission.SourceSHA) && Number.isSafeInteger(mission.ExpiresAt) &&
    mission.ExpiresAt > at && mission.ExpiresAt <= Math.min(Date.parse(goal.Deadline),Date.parse(host.ExpiresAt)));
  return mission;
}

export function signStagePolicy(host,goal,entry,privateKey,at = Date.now()) {
  requireScope(verifiedProfileRoutes.get(host) === digestOf(host) && host.StageGrantMode === 'SIGNED_STAGE' &&
    host.Grants.length === 0 && !host.IndependentTest && !goal.Lease && !goal.StopRequested &&
    !goal.PendingObservation && !goal.RecoveryReviewRequired && entry.Revision === goal.Revision &&
    entry.GoalID === goal.GoalID && entry.ProjectID === goal.ProjectID && entry.RegistrationSHA256 === goal.RegistrationSHA256);
  const test = goal.Stage === 'VERIFYING';
  const end = test ? entry.ExpiresAt : entry.CycleExpiresAt;
  requireScope(Number.isSafeInteger(end) && at < entry.ExpiresAt && entry.ExpiresAt <= end &&
    end < Date.parse(goal.Deadline) && end <= Date.parse(host.ExpiresAt));
  const {Signature, StageGrantMode, ...payload} = host;
  return signProfileRoute({...payload, ParentPolicySHA256:digestOf(host), StageGrantKey:stageGrantKey(goal),
    IssuedAt:at, ExpiresAt:new Date(end).toISOString(), Grants:test ? [] : [entry],
    ...(test && {IndependentTest:entry})},privateKey);
}

export function verifyStagePolicy(host, stage, goal, at, issuer) {
  requireScope(host.Version === 2 && host.StageGrantMode === 'SIGNED_STAGE' && host.Grants.length === 0 &&
    !host.IndependentTest && !host.ParentPolicySHA256 && stage.Version === 2 && !stage.StageGrantMode);
  verifyExecutionRoute(host,host.ConfigSHA256,host.CandidateSHA,at,issuer);
  verifyExecutionRoute(stage,host.ConfigSHA256,host.CandidateSHA,at,issuer);
  requireScope(stage.ParentPolicySHA256 === digestOf(host) && stage.StageGrantKey === stageGrantKey(goal) &&
    stage.OwnerEvidenceSHA256 === host.OwnerEvidenceSHA256 && stage.QualificationSHA256 === host.QualificationSHA256 &&
    stage.BudgetPolicySHA256 === host.BudgetPolicySHA256 && digestOf(stage.ConnectionPolicy) === digestOf(host.ConnectionPolicy) &&
    stage.IssuedAt >= host.IssuedAt && Date.parse(stage.ExpiresAt) <= Date.parse(host.ExpiresAt) &&
    Date.parse(stage.ExpiresAt) <= Date.parse(goal.Deadline));
  const test = goal.Stage === 'VERIFYING';
  requireScope(test ? stage.Grants.length === 0 && stage.IndependentTest?.Provenance === 'INDEPENDENT_EXECUTOR' :
    stage.Grants.length === 1 && !stage.IndependentTest && stage.Grants[0].Stage === goal.Stage);
  const entry = test ? stage.IndependentTest : stage.Grants[0];
  requireScope(entry.GoalID === goal.GoalID && entry.ProjectID === goal.ProjectID &&
    entry.RegistrationSHA256 === goal.RegistrationSHA256 && Number.isSafeInteger(entry.ExpiresAt) &&
    at < entry.ExpiresAt && entry.ExpiresAt <= Date.parse(stage.ExpiresAt));
  return stage;
}

export function pickExecutionGrant(policy, goal, control, at) {
  if (verifiedProfileRoutes.has(policy) || policy.Version === 2) {
    requireScope(verifiedProfileRoutes.get(policy) === digestOf(policy));
  }
  const role = roles[goal.Stage];
  requireScope(role && editorProfilesMatch(goal, policy) && quotaControlForRole(control,role) === 'EXTERNAL' && !goal.StopRequested &&
    !goal.RecoveryReviewRequired && !goal.PendingObservation && Date.parse(goal.Deadline) > at);
  const event = goal.History?.at(-1);
  const revision = goal.Lease ? goal.Revision - 2 : goal.Revision;
  requireScope(goal.Lease ? goal.CurrentStatus === goal.Stage && goal.Lease.DispatchAuthorizedAt &&
    event?.Type === 'DISPATCH_AUTHORIZED' && event.ExecutionID === goal.Lease.ExecutionID :
    ['READY','WAITING_QUOTA','WAITING_PROVIDER','WAITING_OWNER'].includes(goal.CurrentStatus));
  const task = nextGoalMissionTask(goal.MissionPlan,goal.MissionTaskReceipts);
  if (goal.Stage !== 'PLANNING') requireScope(task?.Stage === goal.Stage &&
    task.TaskID === (goal.Lease?.TaskID ?? goal.NextTaskID) &&
    hash(goal.LastCheckpoint?.SHA256) && goal.ContextCheckpoint?.SHA256 === goal.LastCheckpoint.SHA256);
  const grants = policy.Grants.filter(grant => grant.GoalID === goal.GoalID &&
    grant.ProjectID === goal.ProjectID && grant.RegistrationSHA256 === goal.RegistrationSHA256 &&
    grant.Stage === goal.Stage && grant.Revision === revision &&
    (goal.Stage === 'PLANNING' || grant.TaskID === task.TaskID &&
      grant.PlanSHA256 === goal.MissionPlan.PlanSHA256 && grant.BaseSHA === goal.ContextCheckpoint.State?.GitHead &&
      grant.CheckpointSHA256 === goal.LastCheckpoint.SHA256));
  const [grant] = grants;
  requireScope(grants.length === 1 && grant.Kind === executionRouteKind && grant.OwnerApproved === true &&
    grant.ControllerAuthenticated === true && grant.AdapterID === 'codex-subscription' &&
    grant.Role === role && (policy.Version === 2 ? grant.ConnectionProfile && profileFromGrant(grant) :
      !grant.ConnectionProfile && legacyExecutionProfiles && grant.ProfileID === legacyExecutionProfiles.selection[goal.Stage] &&
      grant.ModelID === legacyExecutionProfiles.profiles[grant.ProfileID].ModelID) &&
    (policy.Version === 2 || grant.ReasoningEffort === 'medium') && grant.Isolated === true && executionNetworkAllowed(grant) && !grant.Bootstrap && hash(grant.ExecutorSlotSHA256) &&
    Number.isSafeInteger(grant.ExpiresAt) && at < grant.ExpiresAt && grant.ExpiresAt <= grant.CycleExpiresAt &&
    Number.isSafeInteger(grant.CycleExpiresAt) && grant.CycleExpiresAt <= Date.parse(policy.ExpiresAt) &&
    grant.CycleExpiresAt < Date.parse(goal.Deadline) &&
    (!goal.Lease || goal.Lease.AdmissionSHA256 === digestOf(grant)));
  return grant;
}
