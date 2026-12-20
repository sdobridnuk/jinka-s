// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { recoveredS01 } from './s01-planning-contract.js';
import { missionLock } from './mission-lock.js';
import { profileDisabled } from './model-execution-policy.js';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, appendFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const unknown = 'UNKNOWN';
const sections = ['options', 'agreed_findings', 'disagreements', 'risks', 'arguments', 'recommendations', 'open_questions'];
const synthesisMarkdown = (text) => {
  const raw=text.trim();
  const fenced=raw.match(/^```(?:json)?\s*\n([\s\S]+)\n```$/iu);
  const value = JSON.parse(fenced?.[1] ?? raw);
  if (sections.some((name) => !Array.isArray(value[name]))) throw new Error('Council synthesis is missing required sections');
  if (value.consensus_claimed !== false) throw new Error('Council cannot claim consensus automatically');
  return `# Council synthesis\n\n${sections.map((name) => `## ${name.replaceAll('_', ' ')}\n\n${value[name].map((item) => `- ${item}`).join('\n') || '- None reported'}`).join('\n\n')}\n\nconsensus_claimed=false\n`;
};

export const missionCouncil = (base, profiles, { invoke = null, enabled = false, admitted = false,
  maxConcurrency = 2, unlimitedModel = () => null } = {}) => {
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 4) {
    throw new Error('Council maxConcurrency must be an integer between 1 and 4');
  }
  const limited = (() => { let active = 0; const queue = [];
    return (operation) => async (...args) => {
      if (active < maxConcurrency) active += 1; else await new Promise((done) => queue.push(done));
      try { return await operation(...args); } finally {
        const next = queue.shift(); if (next) next(); else active -= 1;
      }
    };
  })();
  const folder = (id) => join(base, id);
  const put = async (id, name, value) => writeFile(join(folder(id), name), value);
  const get = async (id, name) => readFile(join(folder(id), name), 'utf8');
  const missionScope = (record) => record.MissionID ? { MissionID: record.MissionID, ProjectID: record.ProjectID } : {};
  const approvalHash = (question, participants, record) => hash(JSON.stringify(record.MissionID ?
    [question, participants, missionScope(record)] : [question, participants]));
  const prepare = async (question, participants, { missionID, projectID } = {}) => {
    if (missionID != null && (typeof missionID !== 'string' || !projectID)) throw new Error('COUNCIL_MISSION_SCOPE_INVALID');
    const scope = missionScope({ MissionID: missionID, ProjectID: projectID });
    if (typeof question !== 'string' || !question.trim()) throw new Error('Council question is empty');
    if (!Array.isArray(participants) || participants.length < 3) throw new Error('Council requires at least three participants');
    const ids = new Set();
    for (const participant of participants) {
      if (!participant.ID || ids.has(participant.ID)) throw new Error('Council participant ID must be unique');
      const candidate = profiles.find((profile) => profile.ProfileID === participant.ProfileID);
      if (candidate && profileDisabled(candidate)) throw new Error('ANTHROPIC_EXECUTION_DISABLED');
      if (!candidate) throw new Error(`Unknown profile: ${participant.ProfileID}`);
      if (candidate.Enabled === false || candidate.AuthStatus && candidate.AuthStatus !== 'CONFIRMED' ||
        candidate.Availability && candidate.Availability !== 'AVAILABLE') {
        throw new Error(`Council profile unavailable: ${participant.ProfileID}`);
      }
      ids.add(participant.ID);
    }
    const id = `council-${randomUUID()}`;
    await mkdir(folder(id), { recursive: true });
    await put(id, 'QUESTION.md', question);
    await put(id, 'PARTICIPANTS.json', `${JSON.stringify(participants, null, 2)}\n`);
    await put(id, 'DECISION.md', 'OWNER_PENDING\n');
    await put(id, 'EVIDENCE.json', `${JSON.stringify({ CouncilID: id, ...scope, Status: 'PREPARED', QuestionSHA256: hash(question) }, null, 2)}\n`);
    return { CouncilID: id, ...scope, Status: 'PREPARED' };
  };
  const result = async (id) => {
    const evidence = JSON.parse(await get(id, 'EVIDENCE.json'));
    const decision = await get(id, 'DECISION.md');
    const question = await get(id, 'QUESTION.md');
    const participants = JSON.parse(await get(id, 'PARTICIPANTS.json'));
    const round = async (name) => {
      try { return (await get(id, name)).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)); }
      catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    };
    const first = await round('ROUND_1.jsonl');
    const second = await round('ROUND_2.jsonl');
    let synthesis = null;
    try { synthesis = await get(id, 'SYNTHESIS.md'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const decisionStatus = decision.trim().split(/\r?\n/)[0];
    return { ...evidence, Status: decisionStatus === 'OWNER_PENDING' ? evidence.Status : decisionStatus,
      Question: question, Participants: participants, Round1: first, Round2: second,
      CurrentRound: synthesis === null ? second.length ? 2 : first.length ? 1 : 0 : 3,
      Decision: decision.trim(), Synthesis: synthesis };
  };
  const decide = async (id, decision, rationale = '') => {
    if (!['ACCEPTED', 'REJECTED', 'DEFERRED'].includes(decision)) throw new Error(`Invalid owner decision: ${decision}`);
    const release = await missionLock(folder(id),'.decision-owner').acquire();
    try {
      const current = await result(id);
      if (current.Status === decision && current.Decision.split(/\r?\n/)[0] === decision) return current;
      if (current.Status !== 'OWNER_PENDING' || current.Decision.split(/\r?\n/)[0] !== 'OWNER_PENDING') {
        throw new Error(`Council is not awaiting an owner decision: ${id}`);
      }
      await put(id, 'DECISION.md', `${decision}\n\n${rationale}\n`);
      return result(id);
    } finally { await release(); }
  };
  const allParticipantsUnlimited = participants => participants.every(member =>
    unlimitedModel(profiles.find(profile => profile.ProfileID === member.ProfileID)));

  const approve = async (id, { maxCalls, maxSpendRub } = {}) => {
    const current = await result(id);
    if (current.Status !== 'PREPARED') throw new Error(`Council is not prepared: ${id}`);
    const requiredCalls = current.Participants.length * 2 + 1;
    const unlimited = allParticipantsUnlimited(current.Participants);
    if (!unlimited && (!Number.isInteger(maxCalls) || maxCalls < requiredCalls)) {
      throw new Error(`Council approval requires maxCalls >= ${requiredCalls}`);
    }
    if (!unlimited && (typeof maxSpendRub !== 'number' || !Number.isFinite(maxSpendRub) || maxSpendRub <= 0)) {
      throw new Error('Council approval requires a positive maxSpendRub');
    }
    const binding = approvalHash(current.Question, current.Participants, current);
    const approval = { CouncilID: id, BindingSHA256: binding, ApprovedAt: new Date().toISOString(),
      ...(unlimited ? { SpendAuthorization:'OWNER_MODEL_UNLIMITED' } : { MaxCalls:maxCalls, MaxSpendRub:maxSpendRub, Currency:'RUB' }) };
    await put(id, 'APPROVAL.json', `${JSON.stringify(approval, null, 2)}\n`);
    return approval;
  };
  const hasFinancialApproval = (approval, participants, calls) =>
    allParticipantsUnlimited(participants) ||
    approval.MaxCalls >= calls && approval.Currency === 'RUB' &&
      Number.isFinite(approval.MaxSpendRub) && approval.MaxSpendRub > 0;

  const preflight = async id => {
    if (!enabled || !admitted) throw new Error('Council requires enabled, admitted execution');
    const current = await result(id);
    if (current.Status !== 'PREPARED' || current.CurrentRound !== 0) throw new Error('Council is not awaiting its first run');
    let approval;
    try { approval = JSON.parse(await get(id,'APPROVAL.json')); }
    catch (error) { if (error.code==='ENOENT') throw new Error('Council requires question-bound approval', { cause:error }); throw error; }
    const calls = current.Participants.length*2+1;
    if (approval.BindingSHA256 !== approvalHash(current.Question,current.Participants,current) ||
      approval.CouncilID !== id || !hasFinancialApproval(approval,current.Participants,calls))
      throw new Error('Council approval does not match question, participants and spend');
    return { ...missionScope(current), Participants: current.Participants, Calls:calls };
  };
  const start = async (id, { rehearsal = false, evidence: reviewEvidence = null, signal } = {}) => {
    if (!enabled) throw new Error('Council disabled by configuration');
    const current = await result(id);
    if (current.Status !== 'PREPARED') throw new Error(`Council already started: ${id}`);
    const question = await get(id, 'QUESTION.md');
    const participants = JSON.parse(await get(id, 'PARTICIPANTS.json'));
    if (!rehearsal) {
      let approval;
      try { approval = JSON.parse(await get(id, 'APPROVAL.json')); }
      catch (error) { if (error.code === 'ENOENT') throw new Error('Real Council requires explicit approval for this question and spend', { cause: error }); throw error; }
      if (approval.BindingSHA256 !== approvalHash(question, participants, current) ||
        approval.CouncilID !== id || !hasFinancialApproval(approval,participants,participants.length * 2 + 1)) throw new Error('Council approval does not match question and participants');
      if (!admitted) throw new Error('Real Council cost enforcement is unavailable; approval is recorded but execution is blocked');
    }
    if (typeof invoke !== 'function') throw new Error('Council invocation adapter unavailable');
    if (recoveredS01(current.MissionID) && (rehearsal || reviewEvidence?.Stage!=='PLAN_REVIEW_BEFORE_WORKERS' ||
        !/^[0-9a-f]{64}$/u.test(reviewEvidence.PlanSHA256) || !question.includes(reviewEvidence.PlanSHA256))) {
      throw Error('Council must review the authorized published S01 plan');
    }
    const scopedQuestion = reviewEvidence ? JSON.stringify({question,evidence:reviewEvidence}) : question;
    const records = [];
    const readRound = async (name) => {
      try { return (await get(id, name)).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)); }
      catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    };
    const call = limited(async (participant, round, prompt) => {
      const profile = profiles.find((entry) => entry.ProfileID === participant.ProfileID);
      if (profileDisabled(profile)) throw new Error('ANTHROPIC_EXECUTION_DISABLED');
      if (profile.Enabled === false || profile.AuthStatus && profile.AuthStatus !== 'CONFIRMED' ||
        profile.Availability && profile.Availability !== 'AVAILABLE') {
        throw new Error(`Council profile unavailable: ${participant.ProfileID}`);
      }
      const started = new Date().toISOString();
      const execution = `execution-${randomUUID()}`;
      try {
        signal?.throwIfAborted();
        const answer = await invoke({ signal,participant, profile, round, prompt, textOnly: true,
          councilID: id, participantID: participant.ID, callID: execution, missionID: current.MissionID, projectID: current.ProjectID });
        const empty = typeof answer.text!=='string' || !answer.text.trim();
        const record = { CouncilID: id, Round: round, ParticipantID: participant.ID, Role: participant.Role,
          RequestedModel: profile.ModelID, EffectiveModel: answer.EffectiveModel ?? unknown,
          ModelIdentityConfidence: answer.ModelIdentityConfidence ?? unknown,
          ReasoningEffort: profile.ReasoningEffort ?? unknown, ExecutionID: execution, StartedAt: started,
          FinishedAt: new Date().toISOString(), TokenUsage: answer.TokenUsage ?? unknown,
          QuotaUsage: answer.QuotaUsage ?? unknown, FailureReason: empty?'EMPTY_COUNCIL_RESPONSE':null, FailureClass: empty?'PARSING':null, Content: answer.text ?? '',
          ...(answer.TransportDiagnostics?.length ? { TransportDiagnostics: answer.TransportDiagnostics } : {}),
          SHA256: hash(answer.text ?? ''), Provenance: rehearsal ? 'REHEARSAL' : 'REAL' };
        records.push(record);
        return record;
      } catch (error) {
        const record = { CouncilID: id, Round: round, ParticipantID: participant.ID, Role: participant.Role,
          RequestedModel: profile.ModelID, EffectiveModel: unknown, ModelIdentityConfidence: unknown,
          ReasoningEffort: profile.ReasoningEffort ?? unknown, ExecutionID: execution, StartedAt: started,
          FinishedAt: new Date().toISOString(), TokenUsage: unknown, QuotaUsage: unknown,
          ...(error.TransportDiagnostics?.length ? { TransportDiagnostics: error.TransportDiagnostics } : {}),
          FailureReason: error.message, FailureClass: 'PROVIDER', Content: null, SHA256: null,
          Provenance: rehearsal ? 'REHEARSAL' : 'REAL' };
        records.push(record);
        return record;
      }
    });
    const requiresFullPanel = recoveredS01(current.MissionID);
    const brief = (participant,round) => 'Give a concise final assessment, at most 100 words. Focus on one material issue in '+participant.Role+
      (round===1?' and its remedy.':' and one point of agreement or disagreement.')+
      ' Report observable evidence. The plan is pre-execution; avoid speculation or exhaustive analysis.';
    async function failedRound(rows,round) {
      if (!requiresFullPanel || rows.every(row=>row.Content?.trim() && !row.FailureReason)) return null;
      const saved=round===1?rows:[...await readRound('ROUND_1.jsonl'),...rows];
      await put(id,'EVIDENCE.json',JSON.stringify({CouncilID:id,...missionScope(current),Status:'FAILED',
        Rehearsal:false,ReviewPlanSHA256:reviewEvidence.PlanSHA256,FailedRound:round,Reason:'INCOMPLETE_COUNCIL_ROUND',
        Records:saved.map(row=>Object.fromEntries(Object.entries(row).filter(([key])=>key!=='Content')))},null,2));
      return result(id);
    }
    const existingFirst = await readRound('ROUND_1.jsonl');
    const first = existingFirst.length ? existingFirst :
      await Promise.all(participants.map((participant) => call(participant, 1, requiresFullPanel ? brief(participant,1)+"\n"+scopedQuestion : scopedQuestion)));
    if (!existingFirst.length) await put(id, 'ROUND_1.jsonl', `${first.map((record) => JSON.stringify(record)).join('\n')}\n`);
    const failedFirst=await failedRound(first,1);
    if (failedFirst) return failedFirst;
    const existingSecond = await readRound('ROUND_2.jsonl');
    const critique = existingSecond.length ? existingSecond :
      await Promise.all(participants.map((participant) => call(participant, 2,
        JSON.stringify({ ...(requiresFullPanel?{instructions:brief(participant,2)}:{}),question:scopedQuestion, opinions: first.filter((record) => record.ParticipantID !== participant.ID)
          .map(({ ParticipantID, Content, FailureReason }) => ({ ParticipantID, Content, FailureReason })) }))));
    if (!existingSecond.length) await put(id, 'ROUND_2.jsonl', `${critique.map((record) => JSON.stringify(record)).join('\n')}\n`);
    const failedSecond=await failedRound(critique,2);
    if (failedSecond) return failedSecond;
    let existingSynthesis = null;
    try { existingSynthesis = await get(id, 'SYNTHESIS.md'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const synthesizer = participants.find((participant) => participant.Role === 'SYNTHESIZER') ?? participants[0];
    const synthesisInput = rows => requiresFullPanel ?
      rows.map(({ ParticipantID, Role, Content }) => ({ ParticipantID, Role, Content })) : rows;
    const third = existingSynthesis ? { Content: existingSynthesis, FailureReason: null } :
      await call(synthesizer, 3, JSON.stringify({ question:requiresFullPanel?question:scopedQuestion,
        ...(requiresFullPanel?{PlanSHA256:reviewEvidence.PlanSHA256}:{}),
        opinions: synthesisInput(first), critique: synthesisInput(critique),
        required: sections, output_format:"Return only a concise JSON object. Each required key is an array of short strings, plus consensus_claimed: false. Keep the entire final response under 250 words.", consensus_claimed: false }));
    let synthesis = existingSynthesis ?? 'Synthesis failed. See EVIDENCE.json.';
    if (!existingSynthesis && third.Content) {
      try { synthesis = synthesisMarkdown(third.Content); }
      catch (error) { third.FailureReason = error.message; third.FailureClass = 'PARSING'; }
    }
    if (!existingSynthesis) {
      await put(id,'ROUND_3.jsonl',JSON.stringify(third)+'\n');
      await put(id, 'SYNTHESIS.md', synthesis);
    }
    const allRecords = records.length ? records : [...first, ...critique];
    const usage = allRecords.every((entry) => entry.TokenUsage && typeof entry.TokenUsage.input_tokens === 'number' &&
      typeof entry.TokenUsage.output_tokens === 'number')
      ? { InputTokens: allRecords.reduce((sum, entry) => sum + entry.TokenUsage.input_tokens, 0),
        OutputTokens: allRecords.reduce((sum, entry) => sum + entry.TokenUsage.output_tokens, 0) } : unknown;
    const failed = allRecords.filter((entry) => entry.FailureReason);
    const missingOpinions = first.filter((entry) => entry.FailureReason).length;
    const missingCritiques = critique.filter((entry) => entry.FailureReason).length;
    await put(id, 'METRICS.json', `${JSON.stringify({ Calls: allRecords.length, FailedCalls: failed.length,
      FailureClasses: { PROVIDER: failed.filter((entry) => entry.FailureClass === 'PROVIDER').length,
        PARSING: failed.filter((entry) => entry.FailureClass === 'PARSING').length },
      MissingOpinions: missingOpinions, MissingCritiques: missingCritiques,
      TokenUsage: usage, QuotaUsage: unknown }, null, 2)}\n`);
    const evidence = { CouncilID: id, ...missionScope(current), Status: third.FailureReason ? 'FAILED' : 'OWNER_PENDING',
      ...(reviewEvidence?.PlanSHA256 ? {ReviewPlanSHA256:reviewEvidence.PlanSHA256} : {}),
      Rehearsal: rehearsal, ConsensusClaimed: false, QuestionSHA256: hash(question),
      MissingOpinions: missingOpinions, MissingCritiques: missingCritiques,
      ParticipantCoverage: `${participants.length - missingOpinions}/${participants.length}`,
      SynthesisPolicy: 'SYNTHESIZE_AVAILABLE_OPINIONS_NO_CONSENSUS',
      Resumed: existingFirst.length > 0 || existingSecond.length > 0 || Boolean(existingSynthesis),
      Records: (allRecords.length ? allRecords : [...first, ...critique]).map((entry) =>
        Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'Content'))) };
    await put(id, 'EVIDENCE.json', `${JSON.stringify(evidence, null, 2)}\n`);
    await appendFile(join(folder(id), 'DECISION.md'), 'Synthesis is advice; owner decision is pending.\n');
    return result(id);
  };
  const list = async () => {
    let names;
    try { names = await readdir(base); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    return (await Promise.all(names.filter((name) => name.startsWith('council-')).map(async (name) => {
      try { return { CouncilID: name, ...(JSON.parse(await get(name, 'EVIDENCE.json'))) }; }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    }))).filter(Boolean);
  };
  return Object.freeze({ prepare, approve, preflight, start, result, decide, list });
};
