// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { agent } from './agent.js';
import { selectJinkaProfile } from './jinka-config.js';

const chatError = (message, category, extra = {}) => Object.assign(new Error(message), { category, ...extra });

const codexReply = async (profile, prompt, cwd, config) => {
  const args = ['exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check',
    '--model', profile.ModelID, ...(profile.ReasoningEffort ? ['--config', `model_reasoning_effort=${profile.ReasoningEffort}`] : []), '-'];
  const child = agent(config.agent.executable || 'codex', { processContainment: config.agent.processContainment }).start(args,
    AbortSignal.timeout(config.mission.taskTimeoutMs), cwd);
  const output = []; const errors = [];
  child.stdout.on('data', (part) => output.push(part));
  child.stderr.on('data', (part) => errors.push(part));
  child.stdin.end(prompt);
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  const events = Buffer.concat(output).toString('utf8').split(/\r?\n/).filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const stderr = Buffer.concat(errors).toString('utf8');
  if (code !== 0) throw chatError(`Chat agent exited ${code}`, 'EXIT_CODE', { exitCode: code, stderr });
  if (!events.some((event) => event.type === 'turn.completed')) throw chatError('Chat agent did not complete its turn', 'INCOMPLETE_TURN', { exitCode: code, stderr });
  const answer = events.filter((event) => event.type === 'item.completed' && event.item?.type === 'agent_message').at(-1)?.item?.text;
  if (!answer) throw chatError('Chat agent returned no answer', 'NO_ANSWER', { exitCode: code, stderr });
  return answer;
};
codexReply.runtimes = ['CodexCLI'];

export const sanitize = (text) => String(text ?? '')
  .replace(/\b(sk|pk|rk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{8,}/g, '[redacted]')
  .replace(/(authorization|api[-_]?key|token|password|secret)(["'\s:=]+)[^\s"']+/gi, '$1$2[redacted]')
  .replace(/\s+/g, ' ').trim().slice(-300);
const categorize = (error) => error?.category ??
  (error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'TIMEOUT' : 'UNKNOWN');

export const foldChat = (lines) => {
  const byID = new Map(); const ordered = [];
  lines.forEach((line, index) => {
    if (line.Update && line.MessageID && byID.has(line.MessageID)) {
      const change = { ...line }; delete change.Update; Object.assign(byID.get(line.MessageID), change); return;
    }
    if (line.Update) return;
    const entry = { ...line, MessageID: line.MessageID ?? `legacy-${index}`, CreatedAt: line.CreatedAt ?? line.At ?? null,
      Status: line.Status ?? 'SUCCESS' };
    byID.set(entry.MessageID, entry); ordered.push(entry);
  });
  const replies = new Map();
  for (const entry of ordered) if (entry.ReplyTo && byID.has(entry.ReplyTo))
    replies.set(entry.ReplyTo, [...replies.get(entry.ReplyTo) ?? [], entry]);
  return ordered.filter((entry) => !(entry.ReplyTo && byID.has(entry.ReplyTo)))
    .flatMap((entry) => [entry, ...replies.get(entry.MessageID) ?? []]);
};

export const missionChat = (config, base, { invoke = codexReply, now = () => new Date().toISOString(),
  newID = randomUUID, admit = null, authorize = null, security = null } = {}) => {
  const file = (id) => join(base, id, 'chat.jsonl');
  const read = async (id) => {
    try { return (await readFile(file(id), 'utf8')).split(/\r?\n/).filter(Boolean).flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; } }); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  const list = async (id) => foldChat(await read(id));
  const append = async (id, ...records) => { await mkdir(join(base, id), { recursive: true });
    await appendFile(file(id), records.map((record) => JSON.stringify(record)).join('\n') + '\n'); };
  const trace = (id, record) => mkdir(join(base, id), { recursive: true }).then(() => appendFile(join(base, id, 'chat-lifecycle.jsonl'),
    JSON.stringify({ At: now(), ProjectID: id, ...record }) + '\n')).catch(() => {});
  const chains = new Map();
  const runtimes = new Set(invoke.runtimes ?? ['CodexCLI']);

  const run = (project, message, profileID, meta) => {
    const id = project.ProjectID;
    const previous = chains.get(id) ?? Promise.resolve();
    const operation = previous.catch(() => {}).then(async () => {
      let profile = null;
      try {
        profile = selectJinkaProfile(config, { profileID: profileID ?? project.DefaultWorkerProfile });
        if (!runtimes.has(profile.Runtime)) throw chatError(
          `Chat runtime ${profile.Runtime} is not supported for profile ${profile.ProfileID}`, 'UNSUPPORTED_RUNTIME');
      } catch (error) {
        error.category ??= 'PROFILE_INVALID';
        return fail(id, message, profile, error, meta);
      }
      const started = now();
      await append(id, { MessageID: message.MessageID, Update: true, Status: 'RUNNING', StartedAt: started,
        ProfileID: profile.ProfileID, ModelID: profile.ModelID, Runtime: profile.Runtime });
      await trace(id, { MessageID: message.MessageID, Event: 'REQUEST_START', ProfileID: profile.ProfileID,
        Runtime: profile.Runtime, ...meta });
      const history = (await list(id)).filter((entry) => entry.MessageID !== message.MessageID &&
        (entry.Role === 'assistant' || entry.Role === 'user' && entry.Status === 'SUCCESS'));
      const context = history.slice(-20).map((entry) => `${entry.Role}: ${entry.Content}`).join('\n');
      const prompt = `Answer the user's question directly. Do not edit files.\n${context}\nUser: ${message.Content}`;
      let answer;
      let admission = null;
      let invoked = false;
      try {
        const attemptID = newID();
        admission = await admit?.({ profile, ProjectID: id, MessageID: message.MessageID,
          AttemptID: attemptID, ExecutionID: `chat:${message.MessageID}:${attemptID}` });
        await admission?.sent?.();
        if (security) {
          security.authorize(admission, { Provider: profile.Provider, Model: profile.ModelID });
        } else if (admission?.Capability) {
          if (!authorize) throw new Error('BUDGET_ADMISSION_VERIFIER_REQUIRED');
          authorize(admission.Capability, { Provider: profile.Provider, Model: profile.ModelID,
            ExecutionID: admission.ExecutionID, AttemptID: admission.AttemptID });
        }
        invoked = true;
        answer = await invoke(profile, prompt, project.RootDirectory, config);
        await admission?.settle?.(null);
      } catch (error) {
        if (!invoked) await admission?.failed?.('ADMISSION_DENIED').catch(() => {});
        else await admission?.unknown?.('CHAT_INVOCATION_FAILED').catch(() => {});
        return fail(id, message, profile, error, meta);
      }
      const finished = now();
      const reply = { MessageID: newID(), ReplyTo: message.MessageID, ProjectID: id, Role: 'assistant',
        Content: String(answer), ProfileID: profile.ProfileID, ModelID: profile.ModelID, Runtime: profile.Runtime,
        CreatedAt: finished, FinishedAt: finished, Status: 'SUCCESS', At: finished };
      await append(id, reply, { MessageID: message.MessageID, Update: true, Status: 'SUCCESS', FinishedAt: finished,
        ErrorCategory: null, FailureReason: null });
      await trace(id, { MessageID: message.MessageID, Event: 'REQUEST_END', Status: 'SUCCESS', ExitCode: 0 });
      return reply;
    });
    chains.set(id, operation);
    return operation;
  };

  const fail = async (id, message, profile, error, meta) => {
    const finished = now(); const category = categorize(error);
    const reason = sanitize(`${error.message}${error.stderr ? `: ${error.stderr}` : ''}`) || 'Chat request failed';
    await append(id, { MessageID: message.MessageID, Update: true, Status: 'FAILED', FinishedAt: finished,
      ErrorCategory: category, FailureReason: reason },
    { MessageID: newID(), ReplyTo: message.MessageID, ProjectID: id, Role: 'error', Content: reason,
      ProfileID: profile?.ProfileID ?? null, ModelID: profile?.ModelID ?? null, Runtime: profile?.Runtime ?? null,
      CreatedAt: finished, FinishedAt: finished, Status: 'FAILED', ErrorCategory: category, FailureReason: reason });
    await trace(id, { MessageID: message.MessageID, Event: 'REQUEST_END', Status: 'FAILED', ErrorCategory: category,
      ExitCode: error.exitCode ?? null, Timeout: category === 'TIMEOUT', Stderr: sanitize(error.stderr), ...meta });
    throw chatError(`Chat ${category}: ${reason}`, category, { messageID: message.MessageID });
  };

  const send = async (project, question, profileID, meta = {}) => {
    if (typeof question !== 'string' || !question.trim()) throw new Error('Chat message is empty');
    const created = now();
    const message = { MessageID: newID(), ProjectID: project.ProjectID, Role: 'user', Content: question,
      ProfileID: profileID ?? project.DefaultWorkerProfile ?? null, ModelID: null, CreatedAt: created,
      FinishedAt: null, Status: 'QUEUED', ErrorCategory: null, FailureReason: null, At: created };
    await append(project.ProjectID, message);
    await trace(project.ProjectID, { MessageID: message.MessageID, Event: 'QUEUED', ...meta });
    return run(project, message, profileID, meta);
  };

  const retry = async (project, messageID, profileID, meta = {}) => {
    const entries = await list(project.ProjectID);
    const message = messageID ? entries.find((entry) => entry.MessageID === messageID) :
      entries.filter((entry) => entry.Role === 'user' && entry.Status === 'FAILED').at(-1);
    if (!message || message.Role !== 'user') throw new Error(`Chat message not found: ${messageID ?? 'last failed'}`);
    if (message.Status !== 'FAILED') throw new Error(`Chat message ${message.MessageID} is ${message.Status}; only FAILED can be retried`);
    await append(project.ProjectID, { MessageID: message.MessageID, Update: true, Status: 'QUEUED',
      Retries: (message.Retries ?? 0) + 1, ErrorCategory: null, FailureReason: null });
    return run(project, message, profileID ?? message.ProfileID, { ...meta, Retry: true });
  };
  return Object.freeze({ list, send, retry });
};
