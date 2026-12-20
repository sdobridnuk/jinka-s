// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { readFile, readdir, mkdir, lstat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { atomic, privateDir, sha256, openMissionDocument, attachmentSource, selectableFile } from './mission-document.js';
import { missionCheckpointStore } from './mission-checkpoint-store.js';
import { containsCredentialMarker, isCredentialPath } from './mission-project-memory.js';

const requireVault = (ok, code = 'VAULT_INTEGRITY_FAILURE') => { if (!ok) throw new Error(code); };
const key = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const digest = value => sha256(JSON.stringify(value));
const revisionName = n => String(n).padStart(10, '0') + '.json';
const revisionDir = doc => join(doc.dir, 'revisions');

export async function history(doc) {
  const dir = revisionDir(doc);
  await privateDir(dir);
  const names = (await readdir(dir)).filter(n => /^\d{10}\.json$/.test(n)).sort();
  const rows = [];
  for (const name of names) {
    const { SHA256, ...row } = JSON.parse(await readFile(join(dir, name), 'utf8'));
    requireVault(name === revisionName(rows.length + 1) && row.Revision === rows.length + 1 &&
      row.MissionID === doc.id && row.ProjectID === doc.project && row.Document.id === doc.id &&
      row.Document.project === doc.project && row.Document.root === doc.root &&
      row.ParentSHA256 === (rows.at(-1)?.SHA256 ?? null) && SHA256 === digest(row));
    rows.push({ ...row, SHA256 });
  }
  return rows;
}

export async function readRevision(doc, number) {
  const rows = await history(doc);
  const row = number == null ? rows.at(-1) : rows.find(item => item.Revision === Number(number));
  requireVault(row, 'REVISION_NOT_FOUND');
  const blocks = [];
  for (const { sha256: id, ...b } of row.Document.blocks) {
    blocks.push({ ...b, text: (await doc.blobs.get(id)).toString() });
  }
  const text = blocks.map(b => b.text).join('');
  requireVault(sha256(text) === row.TextSHA256);
  for (const file of row.Document.files) requireVault((await doc.blobs.get(file.sha256)).length === file.bytes);
  return { row, text, state: { blocks, files: row.Document.files, cursor: row.Document.cursor, anchor: null } };
}

export async function saveRevision(doc, { action = 'SAVE', goalID = null, origin = null } = {}) {
  requireVault(goalID === null || key.test(goalID), 'INVALID_GOAL_ID');
  const text = doc.text();
  requireVault(text.trim(), 'EMPTY_MISSION');
  const state = doc.state;
  const TextSHA256 = await doc.blobs.put(text);
  requireVault(doc.state === state, 'MISSION_CHANGED');
  return doc.save(false, async Document => {
    const rows = await history(doc);
    const previous = rows.at(-1);
    const row = { Version: 1, MissionID: doc.id, ProjectID: doc.project, GoalID: goalID ?? previous?.GoalID ?? null,
      Revision: rows.length + 1, CreatedAt: doc.created, UpdatedAt: Document.updated, Action: action,
      ParentSHA256: previous?.SHA256 ?? null, Origin: origin, TextSHA256, Document, GitHub: null };
    const sealed = { ...row, SHA256: digest(row) };
    await atomic(join(revisionDir(doc), revisionName(row.Revision)), JSON.stringify(sealed), true);
    return sealed;
  });
}

export async function restoreRevision(doc, number) {
  const { row, state } = await readRevision(doc, number);
  doc.change(state);
  return saveRevision(doc, { action: 'RESTORE', origin: { MissionID: row.MissionID, Revision: row.Revision, SHA256: row.SHA256 } });
}

export async function openSibling(doc, name, create = false) {
  requireVault(typeof name === 'string' && key.test(name), 'INVALID_MISSION_NAME');
  const directory = join(dirname(doc.dir), name);
  if (create) await mkdir(directory, { mode: 0o700 });
  else requireVault((await lstat(join(directory, 'draft.json'))).isFile(), 'MISSION_NOT_FOUND');
  return openMissionDocument({ directory, project: doc.project, root: doc.root, threshold: doc.threshold });
}

export async function forkRevision(doc, name, number) {
  const { row, state } = await readRevision(doc, number);
  const fork = await openSibling(doc, name, true);
  for (const file of state.files) await fork.blobs.put(await doc.blobs.get(file.sha256));
  fork.change(state);
  await saveRevision(fork, { action: 'FORK', origin: { MissionID: doc.id, Revision: row.Revision, SHA256: row.SHA256 } });
  return fork;
}

export async function forkCheckpoint(doc, name, checkpointBase, missionID, sha) {
  requireVault(key.test(missionID) && /^[a-f0-9]{64}$/.test(sha), 'INVALID_CHECKPOINT');
  const { snapshot } = await missionCheckpointStore(checkpointBase, doc.project, missionID).load(sha);
  requireVault(typeof snapshot.OriginalPrompt === 'string' && snapshot.OriginalPrompt.trim(), 'CHECKPOINT_PROMPT_MISSING');
  const fork = await openSibling(doc, name, true);
  fork.insert(snapshot.OriginalPrompt, true);
  await saveRevision(fork, { action: 'FORK_CHECKPOINT', origin: { MissionID: missionID, SHA256: sha } });
  return fork;
}

export async function library(doc, query = '') {
  const found = [];
  for (const item of await readdir(dirname(doc.dir), { withFileTypes: true })) {
    if (!item.isDirectory() || !key.test(item.name)) continue;
    const path = join(dirname(doc.dir), item.name, 'draft.json');
    const data = await readFile(path, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (!data) continue;
    const { body, digest: id } = JSON.parse(data);
    requireVault(digest(body) === id);
    if (body.project !== doc.project || body.root !== doc.root) continue;
    if (query && !item.name.includes(query) && !(await openSibling(doc, item.name)).text().includes(query)) continue;
    found.push({ Name: item.name, MissionID: body.id, UpdatedAt: body.updated ?? '' });
  }
  return found.sort((a, b) => b.UpdatedAt.localeCompare(a.UpdatedAt));
}

export async function compareRevisions(doc, before, after) {
  const left = await readRevision(doc, before), right = await readRevision(doc, after);
  const a = left.text.split('\n'), b = right.text.split('\n');
  let i = 0, j = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  while (a.length - j > i && b.length - j > i && a.at(-j - 1) === b.at(-j - 1)) j++;
  const delta = ['@@ line ' + (i + 1) + ' @@', ...a.slice(i, a.length - j).map(v => '- ' + v),
    ...b.slice(i, b.length - j).map(v => '+ ' + v)];
  for (const [prefix, files, others] of [['-', left.state.files, right.state.files], ['+', right.state.files, left.state.files]]) {
    for (const f of files) if (!others.some(o => o.name === f.name && o.sha256 === f.sha256)) delta.push(prefix + ' file ' + f.name + ' ' + f.sha256);
  }
  return delta;
}

// A reference is a frozen excerpt. Recheck the whole source before admission.
export async function fileReference(root, expression) {
  const match = /^@([^#]+)(?:#([1-9]\d*)(?:-([1-9]\d*))?)?$/.exec(expression);
  requireVault(match, 'INVALID_FILE_REFERENCE');
  const file = await attachmentSource(root, match[1]);
  const lines = file.text.split('\n');
  const start = Number(match[2] ?? 1), end = Number(match[3] ?? match[2] ?? lines.length);
  requireVault(start <= end && end <= lines.length, 'INVALID_LINE_RANGE');
  const text = lines.slice(start - 1, end).join('\n');
  return { name: file.name, sha256: file.sha256, start, end, text, bytes: Buffer.byteLength(text), excerptSHA256: sha256(text) };
}
export async function completeReferences(root, prefix) {
  const results = [];
  const queue = [''];
  let scanned = 0;
  while (queue.length && results.length < 60 && scanned < 3000) {
    const dir = queue.shift();
    const entries = await readdir(join(root, dir), { withFileTypes: true });
    for (const e of entries) {
      if (++scanned > 3000 || results.length >= 60) break;
      const path = dir + e.name;
      if (e.name.startsWith('.') || isCredentialPath(path) || e.isSymbolicLink()) continue;
      if (e.isDirectory() && !['node_modules', 'vendor', 'dist', 'build'].includes(e.name)) queue.push(path + '/');
      if (e.isFile() && selectableFile(e.name) && path.includes(prefix.replace(/^@/, ''))) results.push('@' + path);
    }
  }
  return results;
}

export async function goalSpecification(doc, number, specification) {
  const { row } = await readRevision(doc, number);
  const ref = 'vault:' + row.MissionID + '/r' + row.Revision + '@' + row.SHA256;
  return { ...specification, ProjectID: doc.project, Objective: ref, Constraints: [...(specification.Constraints ?? []),
    'Resolve the exact Vault revision before planning. HOLD if unavailable or changed.'] };
}

export async function publicationPlan(doc, number, repository) {
  const { row, text, state } = await readRevision(doc, number);
  requireVault(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(repository ?? '') && !containsCredentialMarker(text) && !state.blocks.some(b => b.reference), 'VAULT_PUBLICATION_DENIED');
  const files = state.files.map(({ type, bytes, sha256 }) => ({ type, bytes, sha256 }));
  const manifest = { MissionID: doc.id, ProjectID: doc.project, Revision: row.Revision, SHA256: row.SHA256,
    TextSHA256: row.TextSHA256, AttachmentManifest: files };
  return { repository, branch: 'jinka/missions/' + doc.id + '/r' + row.Revision,
    files: { 'mission.md': text, 'manifest.json': JSON.stringify(manifest) }, manifest };
}

// Readback simulation only. This module has no GitHub write client.
export async function simulatePublication(doc, number, { repository, branch, revisionSHA, read, publishFixture, approvedRepository }) {
  const plan = await publicationPlan(doc, number, approvedRepository);
  requireVault(plan.repository === repository && plan.branch === branch && plan.manifest.SHA256 === revisionSHA,
    'VAULT_PUBLICATION_SCOPE_DENIED');
  const expected = digest(plan.files);
  const existing = await read(plan);
  if (existing == null) {
    const marker = join(doc.dir, 'simulation-' + revisionSHA);
    try { await atomic(marker, JSON.stringify({ repository, branch, expected }), true); }
    catch (error) {
      if (error.code === 'EEXIST') throw new Error('VAULT_PUBLICATION_UNKNOWN');
      throw error;
    }
    try { await publishFixture(plan); } catch { /* Read back once. Never replay a possibly accepted write. */ }
  }
  const actual = existing ?? await read(plan);
  requireVault(actual && digest(actual.files) === expected && actual.branch === branch && actual.repository === repository &&
    /^[a-f0-9]{40}$/.test(actual.commit), actual ? 'VAULT_REMOTE_CONFLICT' : 'VAULT_PUBLICATION_UNKNOWN');
  const receipt = { ...plan.manifest, repository, branch, commit: actual.commit, simulated: true };
  const path = join(doc.dir, 'simulation-' + revisionSHA + '.receipt');
  try { await atomic(path, JSON.stringify(receipt), true); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    requireVault(await readFile(path, 'utf8') === JSON.stringify(receipt), 'VAULT_REMOTE_CONFLICT');
  }
  return receipt;
}

export async function recoverConflict(doc, name, sha) {
  requireVault(/^[a-f0-9]{64}$/.test(sha), 'INVALID_CONFLICT');
  const raw = await readFile(join(doc.dir, 'conflict-' + sha + '.json'));
  const record = JSON.parse(raw);
  requireVault(sha256(raw) === sha && record.id === doc.id && record.project === doc.project && record.root === doc.root);
  const blocks = [];
  for (const { sha256: id, ...b } of record.blocks) blocks.push({ ...b, text: (await doc.blobs.get(id)).toString() });
  const fork = await openSibling(doc, name, true);
  for (const file of record.files) await fork.blobs.put(await doc.blobs.get(file.sha256));
  fork.change({ blocks, files: record.files, cursor: record.cursor });
  await saveRevision(fork, { action: 'RECOVER_CONFLICT', origin: { MissionID: doc.id, SHA256: sha } });
  return fork;
}

export const palette = ['new NAME    open NAME    recent    search TEXT', 'history    review N    diff N M    restore N',
  'fork NAME N    conflicts    recover NAME SHA', 'plan    execute    context    external', 'publish N  (offline dry run only)',
  '@path#20-45   Ctrl+R reference picker'];

export async function vaultCommand(doc, command, { publicationRepository } = {}) {
  const [action, a, b] = command.trim().split(/\s+/);
  if (['new', 'open'].includes(action)) return { doc: await openSibling(doc, a, action === 'new') };
  if (action === 'fork') return { doc: await forkRevision(doc, a, b) };
  if (action === 'conflicts') return { rows: (await readdir(doc.dir)).filter(n => /^conflict-.*\.json$/.test(n)).map(n => n.slice(9, -5)) };
  if (action === 'recover') return { doc: await recoverConflict(doc, a, b) };
  if (action === 'history') return { rows: (await history(doc)).reverse().map(r =>
    'r' + r.Revision + '  ' + r.UpdatedAt + '  ' + r.Action + '  ' + r.SHA256) };
  if (action === 'review') return { rows: (await readRevision(doc, a)).text.split('\n') };
  if (action === 'restore' && a) return { notice: 'Restored as r' + (await restoreRevision(doc, a)).Revision };
  if (action === 'diff' && a) return { rows: await compareRevisions(doc, a, b) };
  if (action === 'recent' || action === 'search') return { rows: (await library(doc,
    action === 'search' ? command.slice(7) : '')).map(row => row.UpdatedAt + '  ' + row.Name + '  ' + row.MissionID) };
  if (action === 'publish' && a) {
    const plan = await publicationPlan(doc, a, publicationRepository);
    return { rows: ['DRY RUN ONLY · no remote write', plan.repository, plan.branch, plan.manifest.SHA256,
      'Attachments omitted · sanitized metadata only'] };
  }
  throw new Error('UNKNOWN_COMMAND');
}
