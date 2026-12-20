// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, open, mkdir, rename, readFile, realpath, link, unlink } from 'node:fs/promises';
import { join, extname, basename, resolve, dirname } from 'node:path';
import { missionLock } from './mission-lock.js';
import { renameRetrying, writeSynced } from './mission-durable-io.js';
import { containsCredentialMarker, isCredentialPath } from './mission-project-memory.js';

export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const chars = text => { let n = 0; for (const _ of text) n++; return n; };
const check = (ok, code) => { if (!ok) throw new Error(code); };
const hash = /^[a-f0-9]{64}$/;
const missing = error => { if (error.code !== 'ENOENT') throw error; return null; };
async function syncDir(path) {
  if (process.platform === 'win32') return;
  const dir = await open(path, 'r');
  try { await dir.sync(); } finally { await dir.close(); }
}
export async function atomic(path, bytes, exclusive = false) {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeSynced(temp, bytes, 'wx');
    if (process.platform !== 'win32') await chmod(temp, 0o600);
    if (exclusive) await link(temp, path);
    else await renameRetrying(temp, path);
    await syncDir(dirname(path));
  } finally { await unlink(temp).catch(missing); }
}
export async function privateDir(path) {
  await mkdir(path, { mode: 0o700, recursive: true });
  const stat = await lstat(path);
  check(stat.isDirectory() && await realpath(path) === resolve(path) &&
    (process.platform === 'win32' || stat.uid === process.getuid() && !(stat.mode & 0o077)), 'EDITOR_PRIVATE_DIRECTORY_REQUIRED');
}
export class PasteBlobStore {
  constructor(directory) { this.directory = directory; }
  async get(id) {
    check(hash.test(id), 'INVALID_BLOB_ID');
    const data = await readFile(join(this.directory, id));
    check(sha256(data) === id, 'EDITOR_BLOB_CORRUPT');
    return data;
  }
  async put(data) {
    const id = sha256(data);
    try { await atomic(join(this.directory, id), data, true); }
    catch (error) { if (error.code !== 'EEXIST') throw error; await this.get(id); }
    return id;
  }
}
const supported = new Set('md markdown txt log json jsonl yaml yml csv tsv js jsx mjs cjs ts tsx py rb php sh bash ps1 sql c cc cpp h hpp rs java go cs kt swift scala lua css scss html xml vue svelte toml ini diff patch'.split(' '));
export function selectableFile(name) {
  return !name.startsWith('.') && !isCredentialPath(name) && supported.has(extname(name).slice(1).toLowerCase()) &&
    !/^(auth|tokens?|secrets?|passwords?|cookies?|private[-_]?key)([._-]|$)/i.test(name);
}
export async function attachmentSource(root, name) {
  check(typeof name === 'string' && !/[\x00-\x1f\x7f-\x9f\\:]/.test(name) &&
    !name.split('/').some(part => !part || part.startsWith('.')) && !isCredentialPath(name) &&
    !/(^|\/)(auth|tokens?|secrets?|passwords?|cookies?|private[-_]?key)([./_-]|$)/i.test(name), 'ATTACHMENT_PATH_DENIED');
  const type = extname(name).slice(1).toLowerCase();
  check(supported.has(type), 'ADAPTER_UNSUPPORTED_FORMAT ' + (type || 'unknown'));
  const path = join(root, name);
  check(await realpath(path) === path, 'ATTACHMENT_LINK_DENIED');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (process.platform === 'linux') check(await realpath('/proc/self/fd/' + handle.fd) === path, 'ATTACHMENT_LINK_DENIED');
    const before = await handle.stat();
    check(before.isFile() && before.nlink === 1 && before.size <= 8 * 1024 ** 2, 'ATTACHMENT_NOT_SINGLE_FILE_OR_OVER_8_MIB');
    const data = Buffer.alloc(before.size);
    let at = 0;
    while (at < data.length) {
      const { bytesRead } = await handle.read(data, at, data.length - at, at);
      check(bytesRead > 0, 'ATTACHMENT_CHANGED');
      at += bytesRead;
    }
    const after = await handle.stat();
    check(after.size === data.length && before.ctimeMs === after.ctimeMs && await realpath(path) === path, 'ATTACHMENT_CHANGED');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    check(!text.includes('\0'), 'ADAPTER_UNSUPPORTED_BINARY');
    check(!containsCredentialMarker(text), 'ATTACHMENT_POSSIBLE_SECRET');
    return { name, type, bytes: data.length, sha256: sha256(data), text };
  } finally { await handle.close(); }
}

const block = (text, kind = 'text', expanded = true) => ({ id: randomUUID(), kind, text, expanded, count: chars(text) });
const initial = () => ({ blocks: [], files: [], cursor: 0, anchor: null });
const span = b => b.expanded ? b.text.length : 1;
export class MissionDocument {
  constructor(threshold = 512) {
    check(Number.isSafeInteger(threshold) && threshold > 0, 'INVALID_PASTE_THRESHOLD');
    this.threshold = threshold;
    this.created = new Date().toISOString();
    this.generation = 0;
    this.persisted = new WeakMap();
    this.state = initial();
    this.undoStack = [];
    this.redoStack = [];
  }
  get blocks() { return this.state.blocks; }
  get files() { return this.state.files; }
  get cursor() { return this.state.cursor; }
  get length() { return this.blocks.reduce((n, b) => n + span(b), 0); }
  get range() { const a = this.state.anchor ?? this.cursor; return [Math.min(a, this.cursor), Math.max(a, this.cursor)]; }
  move(pos, select = false) {
    this.state = { ...this.state, cursor: Math.max(0, Math.min(pos, this.length)),
      anchor: select ? this.state.anchor ?? this.cursor : null };
  }
  change(fields) {
    this.undoStack.push(this.state);
    if (this.undoStack.length > 100) this.undoStack.shift();
    this.redoStack = [];
    this.state = { ...this.state, anchor: null, ...fields };
  }
  undo(reverse = false) {
    const [from, to] = reverse ? [this.redoStack, this.undoStack] : [this.undoStack, this.redoStack];
    if (from.length) { to.push(this.state); this.state = from.pop(); }
  }
  parts() {
    let at = 0;
    return this.blocks.map(b => { const start = at; at += span(b); return { b, start, end: at }; });
  }
  active() {
    const items = this.parts().filter(({ b, start, end }) => b.kind === 'paste' && this.cursor >= start && this.cursor <= end);
    return items[0];
  }
  toggle() {
    const part = this.active();
    check(part, 'PLACE_CURSOR_ON_PASTE');
    const { b, start } = part;
    check(!b.reference, 'REFERENCE_READ_ONLY_USE_PREVIEW');
    this.change({ blocks: this.blocks.map(item => item === b ? { ...b, expanded: !b.expanded } : item),
      cursor: start + (b.expanded ? 1 : 0) });
  }
  slice(start, end) {
    return this.parts().flatMap(({ b, start: a, end: z }) => {
      if (a >= end || z <= start) return [];
      if (start <= a && end >= z) return [b];
      return [block(b.text.slice(Math.max(start - a, 0), end - a), b.kind, b.expanded)];
    });
  }
  text() { return this.blocks.map(b => b.text).join(''); }
  copy() {
    const [a, z] = this.range;
    return a === z ? this.active()?.b.text ?? '' : this.slice(a, z).map(b => b.text).join('');
  }
  insert(text, paste = false, range = this.range) {
    const [a, z] = range;
    if (!text && a === z) return;
    const folded = paste && (chars(text) >= this.threshold || /[\r\n\x1b]/.test(text));
    const part = !folded && this.parts().find(({ b, start, end }) => b.expanded && a >= start && z <= end &&
      (b.kind === 'text' || a < end || a !== z));
    if (part) {
      const { b, start } = part;
      const next = b.text.slice(0, a - start) + text + b.text.slice(z - start);
      this.change({ blocks: this.blocks.flatMap(item => item !== b ? [item] :
        next ? [{ ...b, text: next, count: b.count + chars(text) - chars(b.text.slice(a - start, z - start)) }] : []),
        cursor: a + text.length });
    } else {
      this.change({ blocks: [...this.slice(0, a), ...(text ? [block(text, folded ? 'paste' : 'text', !folded)] : []),
        ...this.slice(z, this.length)], cursor: a + (folded ? 1 : text.length) });
    }
  }
  reference({ text, ...meta }) {
    const [a, z] = this.range;
    const value = '@' + meta.name + '#' + meta.start + '-' + meta.end + '\n' + text;
    this.change({ blocks: [...this.slice(0, a), { ...block(value, 'paste', false), reference: meta },
      ...this.slice(z, this.length)], cursor: a + 1 });
  }
  removePaste() {
    const item = this.active();
    check(item, 'PLACE_CURSOR_ON_PASTE');
    this.insert('', false, [item.start, item.end]);
  }
  async attach(name, replace = this.files.length) {
    const source = await attachmentSource(this.root, name);
    const { text, ...file } = source;
    await this.blobs.put(text);
    const files = this.files.slice();
    files.splice(replace, 1, file);
    this.change({ files });
  }
  detach(index) { this.change({ files: this.files.filter((_, n) => n !== index) }); }
  async validate() {
    for (const file of [...this.files, ...this.blocks.flatMap(b => b.reference ? [b.reference] : [])]) {
      const current = await attachmentSource(this.root, file.name).catch(error => {
        if (error.code === 'ENOENT') throw new Error('ATTACHMENT_MISSING ' + file.name);
        throw error;
      });
      check(current.sha256 === file.sha256, 'ATTACHMENT_CHANGED ' + file.name);
    }
  }
  async save(exclusive = false, commit = null) {
    const state = this.state;
    const blocks = [];
    for (const item of state.blocks) {
      let ref = this.persisted.get(item);
      if (!ref) {
        const { text, ...meta } = item;
        ref = { ...meta, sha256: await this.blobs.put(text) };
        this.persisted.set(item, ref);
      }
      blocks.push(ref);
    }
    const file = join(this.dir, 'draft.json');
    const release = await missionLock(this.dir, '.editor-lock').acquire();
    try {
      if (!exclusive) {
        const disk = JSON.parse(await readFile(file, 'utf8'));
        check(sha256(JSON.stringify(disk.body)) === disk.digest, 'DRAFT_INTEGRITY_FAILURE');
        if (disk.digest !== this.savedDigest) {
          const conflict = { id: this.id, project: this.project, root: this.root, basedOn: this.savedDigest, ...state, blocks };
          const id = sha256(JSON.stringify(conflict));
          await atomic(join(this.dir, 'conflict-' + id + '.json'), JSON.stringify(conflict));
          throw new Error('VAULT_EDIT_CONFLICT ' + id);
        }
      }
      const body = { version: 2, project: this.project, root: this.root, id: this.id, created: this.created,
        updated: new Date().toISOString(), generation: this.generation + 1, ...state, blocks };
      const digest = sha256(JSON.stringify(body));
      await atomic(file, JSON.stringify({ body, digest }), exclusive);
      this.savedDigest = digest;
      this.generation = body.generation;
      if (commit) return await commit(body);
    } finally { await release(); }
  }
  async snapshot() {
    await this.validate();
    const text = this.text();
    const attachments = await Promise.all(this.files.map(async (file, i) => ({ ...file,
      path: 'attachments/' + (i + 1) + '-' + basename(file.name), text: (await this.blobs.get(file.sha256)).toString() })));
    const manifest = { version: 2, id: this.id, project: this.project, missionSHA256: await this.blobs.put(text),
      characters: chars(text), bytes: Buffer.byteLength(text),
      blocks: this.blocks.map(b => ({ kind: b.kind, sha256: sha256(b.text), characters: b.count, reference: b.reference })),
      attachments: attachments.map(({ text, ...item }) => item) };
    return { text, attachments, manifest, digest: sha256(JSON.stringify(manifest)) };
  }
  async export(bundle) {
    const { text, attachments, manifest, digest } = await this.snapshot();
    const path = join(this.dir, 'mission-' + digest.slice(0, 12) + (bundle ? '-' + randomUUID().slice(0, 8) : ''));
    if (!bundle) { await atomic(path + '.md', text); return path + '.md'; }
    const temp = path + '.' + randomUUID();
    await privateDir(join(temp, 'attachments'));
    await atomic(join(temp, 'mission.md'), text);
    for (const file of attachments) await atomic(join(temp, file.path), file.text);
    await atomic(join(temp, 'manifest.json'), JSON.stringify({ ...manifest, digest }, null, 2));
    await rename(temp, path);
    await syncDir(this.dir);
    return path;
  }
  async confirm(snapshot, approval, adapter, seal) {
    check(approval === 'YES', 'SUBMISSION_NOT_CONFIRMED');
    const current = await this.snapshot();
    check(current.digest === snapshot.digest && !containsCredentialMarker(current.text), 'MISSION_CHANGED_OR_SENSITIVE');
    const status = await adapter.status();
    check(status.allowed === true && JSON.stringify(status.route) === JSON.stringify(snapshot.route), 'ADMISSION_HOLD_OR_ROUTE_CHANGED');
    current.route = status.route;
    await adapter.validate?.(current);
    if (seal) {
      const row = await seal(this);
      check(row.TextSHA256 === current.manifest.missionSHA256, 'MISSION_CHANGED');
      current.revision = { MissionID: row.MissionID, Revision: row.Revision, SHA256: row.SHA256 };
    } else await this.save();
    const marker = join(this.dir, 'submitted-' + this.id);
    const submission = { digest: current.digest, manifest: current.manifest, revision: current.revision, route: status.route };
    try { await atomic(marker, JSON.stringify(submission), true); }
    catch (error) { if (error.code === 'EEXIST') throw new Error('SUBMISSION_ALREADY_SENT_OR_UNKNOWN'); throw error; }
    let receipt;
    try { receipt = await adapter.submit(current); }
    catch (error) {
      receipt = await adapter.recover?.(submission).catch(() => null);
      if (!receipt) throw new Error('SUBMISSION_UNKNOWN ' + error.message, { cause: error });
    }
    check(receipt?.MissionID, 'SUBMISSION_UNKNOWN');
    await atomic(marker + '.receipt', JSON.stringify({ MissionID: receipt.MissionID, digest: current.digest }), true);
    return receipt.MissionID;
  }
  async submission(adapter) {
    const marker = join(this.dir, 'submitted-' + this.id);
    const started = await readFile(marker, 'utf8').catch(missing);
    if (started === null) return null;
    const receipt = await readFile(marker + '.receipt', 'utf8').catch(missing);
    if (receipt !== null) return JSON.parse(receipt);
    const submission = JSON.parse(started);
    const recovered = await adapter.recover?.(submission).catch(() => null);
    return recovered ? { ...recovered, digest: submission.digest } : { Unknown: true };
  }
}

export async function openMissionDocument({ directory, root, project, threshold }) {
  const doc = new MissionDocument(threshold);
  doc.dir = resolve(directory);
  await privateDir(doc.dir);
  await privateDir(join(doc.dir, 'blobs'));
  doc.root = await realpath(root);
  doc.project = project;
  doc.blobs = new PasteBlobStore(join(doc.dir, 'blobs'));
  const saved = await readFile(join(doc.dir, 'draft.json'), 'utf8').catch(missing);
  if (saved === null) {
    doc.id = randomUUID();
    try { await doc.save(true); return doc; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      return openMissionDocument({ directory, root, project, threshold });
    }
  }
  const { body, digest } = JSON.parse(saved);
  check(body.version === 2 && body.project === project && body.root === doc.root &&
    /^[a-f0-9-]{36}$/.test(body.id) && sha256(JSON.stringify(body)) === digest, 'DRAFT_INTEGRITY_FAILURE');
  doc.id = body.id;
  doc.savedDigest = digest;
  doc.created = body.created ?? doc.created;
  doc.generation = body.generation ?? 0;
  const blocks = await Promise.all(body.blocks.map(async ({ sha256: id, ...b }) =>
    ({ ...b, text: (await doc.blobs.get(id)).toString() })));
  for (const file of body.files) await doc.blobs.get(file.sha256);
  doc.state = { blocks, files: body.files, cursor: body.cursor, anchor: body.anchor };
  return doc;
}
