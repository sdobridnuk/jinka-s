// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import { readExecutionJournal } from './mission-evidence.js';
import { appendSynced } from './mission-durable-io.js';

const exec = promisify(execFile);
const writes = new Map();
const categories = new Set(['GOAL', 'CONSTRAINT', 'DECISION', 'ARCHITECTURE', 'DISCOVERY', 'SOURCE_REFERENCE',
  'OPEN_COMMITMENT', 'FAILED_APPROACH', 'CONCLUSION']);
const authoritative = new Set(['OWNER_DIRECTIVE', 'VERIFIED_FACT']);
const types = new Set([...authoritative, 'HYPOTHESIS', 'INTERPRETATION', 'OBSERVED_OUTCOME']);
const projectWide = new Set(['GOAL', 'CONSTRAINT', 'DECISION']);
const constraint = (entry) => entry.Classification === 'OWNER_DIRECTIVE' && entry.Category === 'CONSTRAINT';
const secret = /-----BEGIN [^-]*PRIVATE KEY-----|\b(?:sk|pk|rk|ghp|gho|github_pat|xox[abp])[-_][A-Za-z0-9_-]{8,}|\b(?:authorization|password|credential|secret|api[_ -]?key|access[_ -]?token)\s*["']?\s*[:=]\s*\S|\bbearer\s+[A-Za-z0-9_.-]{8,}|\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|:\/\/[^/\s]*:[^/\s]*@/iu;
const credentialPath = /(?:^|\/)(?:\.env[^/]*|\.git|\.ssh|credentials?[^/]*|id_(?:rsa|ed25519)(?:\.pub)?|[^/]+\.(?:key|pem|pfx|p12))(?:\/|$)/iu;
export const containsCredentialMarker = text => secret.test(text);
export const isCredentialPath = (path) => credentialPath.test(path);
const sha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const checkpointDigest = /^[a-f0-9]{64}$/;
const checkpointSource = async (checkpoint, projectID, missionID, taskID, digest) => {
  const { manifest, snapshot } = await checkpoint(projectID, missionID, digest);
  const task = taskID === null ? null : snapshot.Tasks.find((entry) => entry.TaskID === taskID);
  if (snapshot.ProjectID !== projectID || snapshot.MissionID !== missionID ||
    !checkpointDigest.test(manifest.SHA256) || digest && digest !== manifest.SHA256 || taskID && !task) {
    throw new Error('MEMORY_MISSION_SOURCE_UNAVAILABLE');
  }
  return { Kind: 'MISSION_CHECKPOINT', MissionID: missionID, TaskID: taskID,
    ExecutionID: task?.ExecutionID ?? null, CheckpointSHA256: manifest.SHA256, Status: task?.Status ?? snapshot.Status };
};
const identifier = (value) => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,78}[A-Za-z0-9_-])?$/.test(value)) {
    throw new Error('MEMORY_INVALID_IDENTIFIER');
  }
  return value;
};
const publicText = (value, limit) => {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw new Error('MEMORY_INVALID_TEXT');
  if (secret.test(value)) throw new Error('MEMORY_SENSITIVE_CONTENT');
  return value.trim();
};
const scopedPath = (value) => {
  if (typeof value !== 'string' || value.length > 240 || !value.split('/').every((part) =>
    part !== '.' && part !== '..' && /^[\p{L}\p{N}._ -]+$/u.test(part) && part.trim() === part)) {
    throw new Error('MEMORY_INVALID_PATH');
  }
  if (isCredentialPath(value)) throw new Error('MEMORY_SENSITIVE_PATH');
  return value;
};
const git = async (project, ...args) => (await exec('git', ['--no-optional-locks', ...args], {
  cwd: project.GitRepository, windowsHide: true, timeout: 5000, encoding: 'utf8', maxBuffer: 256 * 1024
})).stdout;
const head = async (project) => {
  const revision = (await git(project, 'rev-parse', '--verify', '--end-of-options',
    `refs/heads/${project.DefaultBranch}^{commit}`)).trim();
  if (!sha.test(revision)) throw new Error('MEMORY_REVISION_UNAVAILABLE');
  return revision;
};
const blobs = async (project, revision, paths) => {
  const raw = await git(project, '--literal-pathspecs', 'ls-tree', '-z', '-r', revision, '--', ...paths);
  const files = new Map();
  for (const row of raw.split('\0')) {
    const match = /^(100644|100755) blob ([a-f\d]+)\t([^\0]+)$/.exec(row);
    if (match && sha.test(match[2])) files.set(match[3], match[2]);
  }
  return files;
};
const excerpt = (raw, from, to) => {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from || to - from > 30) {
    throw new Error('MEMORY_INVALID_LINE_RANGE');
  }
  if (raw.includes('\0')) throw new Error('MEMORY_NON_TEXT_SOURCE');
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  if (to > lines.length) throw new Error('MEMORY_SOURCE_RANGE_UNAVAILABLE');
  return publicText(lines.slice(from - 1, to).join('\n'), 1800);
};
const gitSource = async (project, revision, source) => {
  const path = scopedPath(source.path);
  const from = source.lineStart ?? 1;
  const to = source.lineEnd ?? from;
  const blob = (await blobs(project, revision, [path])).get(path);
  if (!blob) throw new Error('MEMORY_SOURCE_NOT_REGULAR_TRACKED_FILE');
  const raw = await git(project, 'cat-file', 'blob', blob);
  return { Text: excerpt(raw, from, to), Source: { Kind: 'GIT_EXCERPT', Path: path, Blob: blob, LineStart: from, LineEnd: to } };
};
const expiration = (value) => {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw new Error('MEMORY_INVALID_EXPIRATION');
  return new Date(value).toISOString();
};

const buildRecord = async (project, input, { checkpoint, clock }) => {
  const MemoryID = identifier(input?.memoryID);
  const Category = input.category;
  const Classification = input.classification;
  if (!categories.has(Category) || !types.has(Classification)) throw new Error('MEMORY_INVALID_CLASSIFICATION');
  if (input.shareWithAgents !== undefined && typeof input.shareWithAgents !== 'boolean') throw new Error('MEMORY_INVALID_SHARING');
  if (input.shareWithAgents && !authoritative.has(Classification)) throw new Error('MEMORY_UNTRUSTED_SHARING');
  const Topic = publicText(input.topic, 120);
  const expires = expiration(input.expiresAt);
  if (input.paths !== undefined && (!Array.isArray(input.paths) || input.paths.length > 8)) throw new Error('MEMORY_INVALID_PATHS');
  const paths = [...new Set((input.paths ?? []).map(scopedPath))].sort();
  const Revision = await head(project).catch(() => { throw new Error('MEMORY_REVISION_UNAVAILABLE'); });
  let Source = { Kind: 'OWNER' };
  let Text;
  if (Classification === 'VERIFIED_FACT') {
    if (input.source?.kind !== 'git' || input.text !== undefined) throw new Error('MEMORY_VERIFIED_SOURCE_REQUIRED');
    ({ Source, Text } = await gitSource(project, Revision, input.source).catch((error) => {
      if (error.message.startsWith('MEMORY_')) throw error;
      throw new Error('MEMORY_SOURCE_UNAVAILABLE');
    }));
    if (input.paths === undefined) paths.push(Source.Path);
  } else if (input.source?.kind === 'mission') {
    if (!checkpoint || !['INTERPRETATION', 'HYPOTHESIS', 'OBSERVED_OUTCOME'].includes(Classification)) {
      throw new Error('MEMORY_INVALID_MISSION_SOURCE');
    }
    const missionID = identifier(input.source.missionID);
    const taskID = input.source.taskID === undefined ? null : identifier(input.source.taskID);
    Source = await checkpointSource(checkpoint, project.ProjectID, missionID, taskID, null).catch(() => {
      throw new Error('MEMORY_MISSION_SOURCE_UNAVAILABLE');
    });
    if (Classification === 'OBSERVED_OUTCOME') {
      if (input.text !== undefined || !['SUCCESS', 'FAILED', 'STUCK'].includes(Source.Status) ||
        Category === 'FAILED_APPROACH' && !['FAILED', 'STUCK'].includes(Source.Status)) {
        throw new Error('MEMORY_INVALID_OUTCOME');
      }
      Text = `${taskID ? 'Task ' + taskID : 'Mission ' + missionID} ended with status ${Source.Status}.`;
    }
  } else if (Classification === 'OBSERVED_OUTCOME' || input.source !== undefined) {
    throw new Error('MEMORY_INVALID_SOURCE');
  }
  Text ??= publicText(input.text, 1800);
  const RecordedAt = new Date(clock()).toISOString();
  return { MemoryID, Category, Classification, Topic, Text, Source, Revision, RecordedAt,
    VerifiedAt: Classification === 'VERIFIED_FACT' ? RecordedAt : null, ExpiresAt: expires,
    ShareWithAgents: input.shareWithAgents === true, Scope: { ProjectID: project.ProjectID, Paths: paths } };
};

const journalEntries = async (file, projectID) => {
  const events = await readExecutionJournal(file, { strict: true });
  const records = new Map();
  const add = (entry, sequence) => {
    identifier(entry?.MemoryID);
    if (entry.Scope?.ProjectID !== projectID || records.has(entry.MemoryID) || !types.has(entry.Classification) ||
      !categories.has(entry.Category) || !Array.isArray(entry.Scope.Paths) || !sha.test(entry.Revision) ||
      typeof entry.ShareWithAgents !== 'boolean' || entry.ShareWithAgents && !authoritative.has(entry.Classification) ||
      !Number.isFinite(Date.parse(entry.RecordedAt)) || entry.ExpiresAt !== null && !Number.isFinite(Date.parse(entry.ExpiresAt))) {
      throw new Error('MEMORY_JOURNAL_INTEGRITY');
    }
    publicText(entry.Topic, 120);
    publicText(entry.Text, 1800);
    entry.Scope.Paths.forEach(scopedPath);
    if (entry.Classification === 'VERIFIED_FACT' &&
      (entry.Source?.Kind !== 'GIT_EXCERPT' || !sha.test(entry.Source.Blob) || !scopedPath(entry.Source.Path))) {
      throw new Error('MEMORY_JOURNAL_INTEGRITY');
    }
    if (entry.Source?.Kind === 'MISSION_CHECKPOINT') {
      if (authoritative.has(entry.Classification) || !checkpointDigest.test(entry.Source.CheckpointSHA256)) {
        throw new Error('MEMORY_JOURNAL_INTEGRITY');
      }
      identifier(entry.Source.MissionID);
      if (entry.Source.TaskID !== null) identifier(entry.Source.TaskID);
    } else if (entry.Classification === 'OBSERVED_OUTCOME' ||
      entry.Classification !== 'VERIFIED_FACT' && entry.Source?.Kind !== 'OWNER') {
      throw new Error('MEMORY_JOURNAL_INTEGRITY');
    }
    records.set(entry.MemoryID, { ...entry, Sequence: sequence, Status: 'ACTIVE' });
  };
  for (const [index, event] of events.entries()) {
    const payload = event?.Payload;
    if (event?.Version !== 1 || event.Sequence !== index + 1 || event.ProjectID !== projectID ||
      event.Provenance !== 'controller' || event.Actor !== 'LOCAL_AUTHENTICATED_OWNER' || !payload) {
      throw new Error('MEMORY_JOURNAL_INTEGRITY');
    }
    if (event.EventType === 'PROJECT_MEMORY_RECORDED') add(payload.Entry, event.Sequence);
    else if (event.EventType === 'PROJECT_MEMORY_AMENDED') {
      const prior = records.get(payload.MemoryID);
      if (!prior || prior.Status !== 'ACTIVE' || prior.Sequence !== payload.PriorSequence) throw new Error('MEMORY_JOURNAL_INTEGRITY');
      const reason = publicText(payload.Reason, 250);
      if (payload.Entry) add(payload.Entry, event.Sequence);
      records.set(prior.MemoryID, { ...prior, Status: payload.Entry ? 'SUPERSEDED' : 'RETRACTED',
        ReplacementID: payload.Entry?.MemoryID ?? null, Reason: reason, AmendedAt: event.Timestamp });
    } else throw new Error('MEMORY_JOURNAL_INTEGRITY');
  }
  return { records, sequence: events.length };
};

const overlaps = (a, b) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
const tokens = (value) => new Set(String(value ?? '').toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? []);
const applyConflict = (entries) => entries.map((entry) => {
  if (entry.Status !== 'ACTIVE' || !authoritative.has(entry.Classification)) return entry;
  const topic = entry.Topic.toLowerCase();
  const conflicting = entries.some((other) => other.MemoryID !== entry.MemoryID && other.Status === 'ACTIVE' &&
    other.Classification === entry.Classification && other.Topic.toLowerCase() === topic && other.Text !== entry.Text &&
    (!entry.Scope.Paths.length || !other.Scope.Paths.length || entry.Scope.Paths.some((path) =>
      other.Scope.Paths.some((otherPath) => overlaps(path, otherPath)))));
  return conflicting ? { ...entry, Status: 'CONFLICTED' } : entry;
});
const currentEntries = async (project, entries, now, checkpoint) => {
  const checkpoints = new Map();
  const gitEntries = entries.filter((entry) => entry.Status === 'ACTIVE' && entry.Source.Kind === 'GIT_EXCERPT');
  const revision = gitEntries.length ? await head(project).catch(() => null) : null;
  const paths = [...new Set(gitEntries.map((entry) => entry.Source.Path))];
  const chunks = Array.from({ length: Math.ceil(paths.length / 16) }, (_, index) => paths.slice(index * 16, (index + 1) * 16));
  const matches = new Map();
  if (revision) for (const chunk of chunks) {
    const current = await blobs(project, revision, chunk).catch(() => new Map());
    for (const [path, blob] of current) matches.set(path, blob);
  }
  const texts = new Map();
  for (const entry of gitEntries) {
    const { Path, Blob } = entry.Source;
    if (matches.get(Path) === Blob && !texts.has(Blob)) {
      texts.set(Blob, await git(project, 'cat-file', 'blob', Blob).catch(() => null));
    }
  }
  return applyConflict(await Promise.all(entries.map(async (entry) => {
    if (entry.Status !== 'ACTIVE') return entry;
    if (entry.ExpiresAt && Date.parse(entry.ExpiresAt) <= now) return { ...entry, Status: 'EXPIRED' };
    if (entry.Source.Kind === 'GIT_EXCERPT') {
      const { Path, Blob, LineStart, LineEnd } = entry.Source;
      const text = texts.get(Blob);
      if (matches.get(Path) !== Blob || text === null) return { ...entry, Status: 'STALE' };
      try {
        if (excerpt(text, LineStart, LineEnd) !== entry.Text) return { ...entry, Status: 'UNVERIFIED' };
      } catch { return { ...entry, Status: 'UNVERIFIED' }; }
    }
    if (entry.Source.Kind === 'MISSION_CHECKPOINT') {
      const source = entry.Source;
      const key = JSON.stringify([source.MissionID, source.TaskID, source.CheckpointSHA256]);
      if (!checkpoints.has(key)) {
        checkpoints.set(key, checkpointSource(checkpoint, project.ProjectID, source.MissionID, source.TaskID,
          source.CheckpointSHA256).catch(() => null));
      }
      const current = await checkpoints.get(key);
      if (!current) return { ...entry, Status: 'STALE' };
      if (current.Status !== source.Status || current.ExecutionID !== source.ExecutionID) {
        return { ...entry, Status: 'UNVERIFIED' };
      }
    }
    return entry;
  })));
};

export const projectMemoryStore = (base, { checkpoint = null, clock = Date.now } = {}) => {
  const location = (project) => resolve(base, identifier(project.ProjectID), 'context', 'memory-events.jsonl');
  const serialized = (file, operation) => {
    const key = process.platform === 'win32' ? file.toLowerCase() : file;
    const pending = (writes.get(key) ?? Promise.resolve()).then(operation);
    const guard = pending.catch(() => {});
    writes.set(key, guard);
    guard.then(() => { if (writes.get(key) === guard) writes.delete(key); });
    return pending;
  };
  const append = (project, eventType, change) => {
    const file = location(project);
    return serialized(file, async () => {
      const { records, sequence } = await journalEntries(file, project.ProjectID);
      const payload = await change(records);
      const event = { Version: 1, ProjectID: project.ProjectID, EventType: eventType,
        Provenance: 'controller', Actor: 'LOCAL_AUTHENTICATED_OWNER', Payload: payload,
        Sequence: sequence + 1, Timestamp: new Date(clock()).toISOString() };
      await mkdir(dirname(file), { recursive: true });
      await appendSynced(file, JSON.stringify(event) + '\n');
      return event;
    });
  };
  const read = (project) => {
    const file = location(project);
    return serialized(file, async () => [...(await journalEntries(file, project.ProjectID)).records.values()]);
  };
  return Object.freeze({
    inspect: async (project) => currentEntries(project, await read(project), clock(), checkpoint),
    retrieve: async (project, { query = '', paths = [], limit = 8, strictConstraints = false, strictPaths = false } = {}) => {
      const words = tokens(typeof query === 'string' ? query.slice(0, 8000) : '');
      const requested = Array.isArray(paths) ? paths.filter((path) => typeof path === 'string').slice(0, 40) : [];
      const candidates = (await read(project)).filter((entry) => entry.Status === 'ACTIVE' && authoritative.has(entry.Classification));
      const ranked = candidates.filter((entry) => entry.ShareWithAgents).map((entry) => {
        const scoped = requested.some((path) => entry.Scope.Paths.some((scope) => overlaps(path, scope)));
        const relevant = [...tokens(entry.Topic + ' ' + entry.Text)].filter((token) => words.has(token)).length;
        const general = !entry.Scope.Paths.length && entry.Classification === 'OWNER_DIRECTIVE' && projectWide.has(entry.Category);
        return { entry, rank: scoped ? 100 + relevant : (strictPaths || requested.length) && entry.Scope.Paths.length ? 0 : relevant + Number(general) };
      }).filter(({ rank }) => rank > 0).sort((a, b) =>
        Number(constraint(b.entry)) - Number(constraint(a.entry)) || b.rank - a.rank || b.entry.Sequence - a.entry.Sequence);
      if (!ranked.length) return [];
      const topics = new Set(ranked.map(({ entry }) => entry.Topic.toLowerCase()));
      const verified = new Map((await currentEntries(project,
        candidates.filter((entry) => topics.has(entry.Topic.toLowerCase())), clock()))
        .map((entry) => [entry.MemoryID, entry]));
      const entries = ranked.map(({ entry }) => verified.get(entry.MemoryID));
      const active = entries.filter((entry) => entry.Status === 'ACTIVE');
      const cap = Number.isInteger(limit) ? Math.max(0, Math.min(limit, 24)) : 8;
      if (strictConstraints && entries.some((entry) => constraint(entry) && entry.Status === 'CONFLICTED')) {
        throw new Error('MEMORY_CONSTRAINT_CONFLICT');
      }
      if (strictConstraints && active.filter(constraint).length > cap) throw new Error('MEMORY_CONSTRAINT_CONTEXT_LIMIT');
      return active.slice(0, cap)
        .map(({ MemoryID, Category, Classification, Topic, Text, Source, Revision, RecordedAt, Scope }) =>
          ({ MemoryID, Category, Classification, Topic, Text, Source, Revision, RecordedAt, Scope }));
    },
    record: (project, input) => append(project, 'PROJECT_MEMORY_RECORDED', async (records) => {
      if (records.has(input?.memoryID)) throw new Error('MEMORY_ID_EXISTS');
      return { Entry: await buildRecord(project, input, { checkpoint, clock }) };
    }),
    amend: (project, input) => append(project, 'PROJECT_MEMORY_AMENDED', async (records) => {
      const id = identifier(input?.memoryID);
      const prior = records.get(id);
      if (!prior || prior.Status !== 'ACTIVE' || prior.Sequence !== input.expectedSequence) {
        throw new Error('MEMORY_REVISION_CONFLICT');
      }
      const Reason = publicText(input.reason, 250);
      let Entry = null;
      if (input.replacement !== undefined) {
        if (records.has(input.replacement?.memoryID)) throw new Error('MEMORY_ID_EXISTS');
        Entry = await buildRecord(project, input.replacement, { checkpoint, clock });
      }
      return { MemoryID: id, PriorSequence: prior.Sequence, Reason, Entry };
    })
  });
};
