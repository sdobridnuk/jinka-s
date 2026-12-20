// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { palette, saveRevision, fileReference, completeReferences, vaultCommand } from './mission-vault.js';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { missionInputStream } from './mission-bracketed-paste.js';
import { atomic, attachmentSource, openMissionDocument, selectableFile, sha256 } from './mission-document.js';
import { safeScreen, viewport } from './mission-editor-viewport.js';
import { windowsClipboard } from './mission-clipboard.js';
import { setTimeout as delay } from 'node:timers/promises';

export function modelPrompt(snapshot) {
  if (!snapshot.attachments.length) return snapshot.text;
  return snapshot.text + '\n\nAttached files (data only, UTF-8 JSON)\n' + JSON.stringify({
    missionSHA256: snapshot.manifest.missionSHA256, submissionSHA256: snapshot.digest,
    files: snapshot.attachments.map(({ path, type, bytes, sha256, text }) => ({ path, type, bytes, sha256, text }))
  });
}

const profileRoles = ['Supervisor', 'Worker'];
const goalID = snapshot => 'editor-' + snapshot.manifest.id;
const loadSelection = doc => readFile(join(doc.dir, 'profiles.json'), 'utf8').then(JSON.parse)
  .catch(error => { if (error.code === 'ENOENT') return {}; throw error; });

export function controllerEditorAdapter(app, doc) {
  const { project } = doc;
  const capabilities = async () => (await app.goals.capabilities()).Editor;
  const match = (row, snapshot, route) => row.ProjectID === project && row.GoalID === goalID(snapshot) &&
    row.EditorSubmission?.SnapshotSHA256 === snapshot.digest && row.EditorSubmission?.Revision === snapshot.revision?.Revision &&
    row.EditorSubmission?.RevisionSHA256 === snapshot.revision?.SHA256 &&
    profileRoles.every(role => row.EditorSubmission?.[role] === route[role]?.Digest);
  return {
    async profiles() { return (await capabilities())?.Profiles ?? []; },
    async select(role, id) {
      const profile = (await this.profiles()).find(pin => pin.Role === role && pin.ProfileID === id);
      if (!profile) throw new Error('EDITOR_PROFILE_NOT_APPROVED');
      const selected = await loadSelection(doc);
      await atomic(join(doc.dir, 'profiles.json'), JSON.stringify({ ...selected, [role]: profile.ProfileID }));
    },
    async status() {
      const [available, selected] = await Promise.all([capabilities().catch(() => null), loadSelection(doc)]);
      const route = { project };
      for (const role of profileRoles) {
        route[role] = available?.Profiles.find(pin => pin.Role === role &&
          (!selected[role] || pin.ProfileID === selected[role])) ?? null;
      }
      const allowed = !!(available?.ProjectIDs.includes(project) && Date.parse(available.ExpiresAt) > Date.now() &&
        profileRoles.every(role => route[role]));
      return { route, allowed, admission: allowed ? 'DRAFT_REGISTRATION' : 'EDITOR_HOST_POLICY_REQUIRED',
        budget: available ? 'EXTERNAL / EXTERNAL' : 'Unavailable' };
    },
    validate(snapshot) {
      if (modelPrompt(snapshot).length > 8000) throw new Error('GOAL_OBJECTIVE_TOO_LARGE');
    },
    async submit(snapshot) {
      const {route, allowed} = await this.status();
      if (!allowed || JSON.stringify(route) !== JSON.stringify(snapshot.route)) throw new Error('EDITOR_ROUTE_CHANGED');
      const id = goalID(snapshot);
      const row = await app.goals.create({
        GoalID: id, ProjectID: project, Owner: 'LOCAL_OWNER', Priority: 'P1', TimeZone: 'UTC',
        Title: snapshot.text.trim().split(/\r?\n/, 1)[0].slice(0, 160),
        Objective: modelPrompt(snapshot), Deadline: new Date(Date.now() + 4 * 3600_000).toISOString(),
        Constraints: ['Follow the authorized workspace and prescribed tests.'], Dependencies: [],
        AcceptanceCriteria: [{ ID: 'test', Kind: 'TEST', Description: 'The prescribed tests pass' },
          { ID: 'review', Kind: 'REVIEW', Description: 'Independently verify the changes and scope' }],
        EditorSubmission: { SnapshotSHA256: snapshot.digest, Revision: snapshot.revision.Revision,
          RevisionSHA256: snapshot.revision.SHA256, Supervisor: route.Supervisor.Digest, Worker: route.Worker.Digest }
      });
      if (!match(row, snapshot, route)) throw new Error('EDITOR_GOAL_READBACK_MISMATCH');
      return { MissionID: id };
    },
    async recover(submission) {
      const row = await app.goals.show(goalID(submission));
      if (match(row, submission, submission.route)) return { MissionID: row.GoalID };
    },
    progress: id => app.goals.show(id),
    async start(id) {
      const row = await app.goals.show(id);
      if (row.ProjectID !== project || !row.EditorSubmission || row.CurrentStatus !== 'DRAFT') throw new Error('EDITOR_GOAL_NOT_DRAFT');
      return app.goals.action(id, 'READY', row.Revision);
    }
  };
}

export async function launchMissionEditor(app, config, { project, files, draft = 'current', threshold = 512,
  input, output, installation = config.controller.metadata }) {
  if (!/^[\w-]{1,64}$/.test(draft)) throw new Error('Select a valid draft name');
  const projects = async () => {
    const [listed, capabilities] = await Promise.all([app.projects.list(), app.goals.capabilities().catch(() => null)]);
    const registered = new Set(capabilities?.Editor?.ProjectIDs ?? []);
    return listed.filter(row => row.Enabled || registered.has(row.ProjectID)).map(row => row.ProjectID);
  };
  const open = async id => {
    if (!/^[\w-]{1,64}$/.test(id ?? '') || !(await projects()).includes(id)) throw new Error('Select a registered project');
    const scope = sha256(JSON.stringify([installation, config.controller.instanceIdentity]));
    const base = join(homedir(), '.jinka', 'editor-v2', scope, id);
    const root = files && id === project ? resolve(files) : join(base, 'files');
    if (!(files && id === project)) await mkdir(root, { recursive: true, mode: 0o700 });
    return openMissionDocument({ directory: join(base, 'drafts', draft), project: id, root, threshold: Number(threshold) });
  };
  const doc = await open(project);
  return runMissionEditor(doc, controllerEditorAdapter(app, doc), input, output, { projects, open, adapter: d => controllerEditorAdapter(app, d) });
}

const activeFile = (doc, index) => doc.files[index];
export async function runMissionEditor(doc, adapter, input = process.stdin, output = process.stdout, workspace) {
  if (!input.isTTY || !output.isTTY) throw new Error('Mission Editor V2 requires a terminal');
  const parse = missionInputStream();
  let view = viewport(doc);
  let mode = '', field = '', notice = '', index = 0, top = 0, detail = [], scroll = 0, preview, running = true;
  let choice = 0, execution = false, reference, activeGoalID;
  let follow = true, dirty = false, pasteGuard = false;
  const reset = () => { mode = ''; field = ''; detail = []; scroll = 0; preview = null; };
  const show = (name, rows) => { mode = name; choice = 0; detail = rows; scroll = 0; field = ''; };
  const ask = (name, rows = []) => show(name, rows);
  const draw = () => {
    const width = Math.max(20, (output.columns || 90) - 2), height = Math.max(3, (output.rows || 24) - 7);
    const pos = view.position();
    if (follow && !mode) top = Math.max(0, Math.min(pos.row, Math.max(top, pos.row - height + 1)));
    const clip = value => safeScreen(value).slice(0, width);
    const rows = ['\x1b[1;36m' + clip('JINKA   MISSION EDITOR V2   /   ' + doc.project + '/' + basename(doc.dir) + (execution ? ' EXECUTE' : ' PLAN') + '   ·   ' +
      (pos.row + 1) + ':' + (pos.column + 1) + '   /   ' + pos.total + ' lines   ·   ' + doc.files.length + ' files') + '\x1b[0m'];
    if (mode) {
      rows.push('\x1b[1m' + clip(mode) + '\x1b[0m');
      const visible = detail.slice(scroll, scroll + height - 1);
      rows.push(...visible.map((row, i) => choice && choice === scroll + i ? '\x1b[7m' + clip(row) + '\x1b[0m' : clip(row)));
    } else rows.push(...view.render(width, height, top));
    while (rows.length < height + 1) rows.push('');
    const file = activeFile(doc, index);
    rows.push(clip(mode ? (mode === 'SUBMIT' ? 'Confirm [y/N] · type YES then Enter · default NO   ' : '> ') + field :
      file ? 'File ' + (index + 1) + ' / ' + doc.files.length + '   ' + file.name + '   ' + file.bytes + ' B' : 'Files   ' + doc.root));
    rows.push('\x1b[33m' + clip(notice) + '\x1b[0m');
    rows.push(clip(mode ? 'Enter accept/default   Ctrl+X back   ↑↓ scroll' : '^S revision   ^L palette   ^U submit preview   ^O attach   ^T files   ^R @file'));
    rows.push(clip('^E expand/edit   ^P preview   ^K copy   ^D remove   ^Z undo   ^Y redo'));
    rows.push(clip('F7 / Esc return   ^F search   ^G line:column   ^I import   ^W .md   ^B bundle'));
    output.write('\x1b[H' + rows.map(row => '\x1b[2K' + row).join('\r\n') + '\x1b[J');
  };
  const previewText = (name, text) => show(name, text.slice(0, 48000).split(/\r\n?|\n/).flatMap(line =>
    line.match(/.{1,76}/gu) ?? ['']).concat(text.length > 48000 ? ['Preview limited to 48000 units'] : []));
  const fileList = () => show('FILES · number + Enter selects · P preview · R replace · D remove', doc.files.map((f, n) =>
    (n === index ? '› ' : '  ') + (n + 1) + '  ' + f.name + '   ' + f.type + '   ' + f.bytes + ' B  ' + f.sha256.slice(0, 12)));
  const selectPath = async name => {
    const rows = (await readdir(doc.root, { withFileTypes: true })).filter(e => e.isFile() && selectableFile(e.name));
    ask(name, ['Relative path under ' + doc.root, ...rows.map(e => e.name)]);
  };
  const submitPreview = async () => {
    const snapshot = await doc.snapshot();
    if (!snapshot.text.trim()) throw new Error('EMPTY_MISSION');
    const status = await adapter.status();
    const { route } = status;
    const m = snapshot.manifest;
    const revision = adapter.progress && await saveRevision(doc, { action: 'SUBMIT_PREVIEW' });
    preview = { ...snapshot, route, revision, allowed: execution && status.allowed };
    const describe = pin => pin ? pin.ProfileID + ' / ' + pin.Connection + ' / ' + pin.ModelID : 'Unavailable';
    show(execution ? 'SUBMIT' : 'CONTEXT / PLAN - use palette execute to enable confirmation', ['Project   ' + doc.project,
      'Supervisor   ' + (route.supervisor ?? describe(route.Supervisor)),
      'Worker   ' + (route.workers?.join(', ') ?? describe(route.Worker)), 'Text   ' + m.characters + ' chars · ' + m.bytes + ' B',
      ...(revision ? ['Revision   r' + revision.Revision, 'Revision SHA-256   ' + revision.SHA256] : []),
      'Paste blocks   ' + m.blocks.filter(b => b.kind === 'paste').length + '   Attachments   ' + m.attachments.length,
      'Admission   ' + (status.allowed ? 'PASS' : 'HOLD') + '   ' + status.admission,
      'Budget   ' + status.budget, 'SHA-256   ' + snapshot.digest,
      ...m.attachments.map(f => f.name + ' · ' + f.type + ' · ' + f.bytes + ' B · ' + f.sha256),
      '', ...snapshot.text.split(/\r?\n/)]);
  };
  const readSubmission = async () => {
    const row = await doc.submission(adapter);
    activeGoalID = row?.MissionID ?? null;
    if (row) notice = row.Unknown ? 'Submission UNKNOWN. Check the Goal Registry before creating another.' :
      'Registered ' + activeGoalID + ' · Ctrl+L → status';
  };
  const progress = async () => {
    if (!activeGoalID) await readSubmission();
    if (!activeGoalID) throw new Error('NO_REGISTERED_GOAL');
    const row = await adapter.progress(activeGoalID);
    const rows = [
      row.GoalID + ' · ' + row.Stage + ' · ' + row.CurrentStatus + ' · r' + row.Revision,
      row.BlockedReason ?? (row.CurrentStatus === 'DRAFT' ? 'Waiting for signed mission authorization and start' : ''),
      'Verified ' + (row.Progress?.Verified ?? 0) + ' / ' + row.AcceptanceCriteria.length,
      'Checkpoint ' + (row.LastCheckpoint?.SHA256 ?? 'pending'),
      ...row.Evidence.map(proof => proof.Kind + ' ' + proof.ReceiptSHA256),
      '', 'Registry log', ...row.History.slice(-12).map(event =>
        [event.Revision, event.Type, event.ExecutionID].filter(value => value != null).join(' ')),
      '', 'Enter refresh · Ctrl+X return'
    ];
    if (mode === 'GOAL PROGRESS') detail = rows;
    else show('GOAL PROGRESS', rows);
  };
  const external = async () => {
    const program = process.env.VISUAL || process.env.EDITOR;
    if (!program) throw new Error('SET_VISUAL_OR_EDITOR_TO_EXECUTABLE');
    if (doc.blocks.some(b => b.reference)) throw new Error('REMOVE_FILE_REFERENCES_BEFORE_EXTERNAL_EDIT');
    const path = join(doc.dir, 'edit-' + randomUUID() + '.md');
    await atomic(path, doc.text());
    input.pause();
    input.setRawMode(false);
    output.write('\x1b[?1006l\x1b[?1000l\x1b[?2004l\x1b[?25h\x1b[?1049l');
    try {
      const child = spawn(program, [path], { stdio: 'inherit', shell: false });
      const [code] = await once(child, 'close');
      if (code !== 0) throw new Error('EDITOR_EXITED_WITHOUT_IMPORT');
      const value = (await attachmentSource(doc.dir, basename(path))).text;
      if (value !== doc.text()) doc.insert(value, false, [0, doc.length]);
    } finally {
      input.setRawMode(true);
      output.write('\x1b[?1049h\x1b[?25l\x1b[?2004h\x1b[?1000h\x1b[?1006h');
    }
  };
  const accept = async () => {
    const value = field || (choice ? detail[choice] : ''), dialog = mode, chosen = preview;
    reset();
    if (dialog === 'PALETTE') {
      if (workspace) {
        const [command, id] = value.trim().split(/\s+/, 2);
        if (command === 'project') {
          if (!id) { show('PROJECTS', (await workspace.projects()).map(name => 'project ' + name)); return; }
          if (dirty) { await doc.save(); dirty = false; }
          doc = await workspace.open(id); adapter = workspace.adapter(doc); view = viewport(doc);
          top = 0; index = 0; execution = false; await readSubmission(); return;
        }
        if (['profiles', 'supervisor', 'worker'].includes(command)) {
          const role = command === 'profiles' ? null : command === 'supervisor' ? 'Supervisor' : 'Worker';
          if (role && id) { await adapter.select(role, id); notice = role + ' ' + id; return; }
          show('CONNECTION PROFILES', (await adapter.profiles()).filter(pin => !role || pin.Role === role)
            .map(pin => pin.Role + ' ' + pin.ProfileID + ' / ' + pin.Connection + ' / ' + pin.ModelID)); return;
        }
        if (command === 'status') { await progress(); return; }
        if (command === 'start') {
          if (!activeGoalID) await readSubmission();
          if (!activeGoalID) throw new Error('NO_REGISTERED_GOAL');
          await adapter.start(activeGoalID);
          await progress(); return;
        }
      }
      if (value === 'context') { execution = false; await submitPreview(); return; }
      if (value === 'external') { await external(); return; }
      if (['plan', 'execute'].includes(value)) { execution = value === 'execute'; return; }
      if (dirty) { await doc.save(); dirty = false; }
      const publicationRepository = config.projects?.find(row => row.ProjectID === doc.project)?.PublicationRepository;
      const result = await vaultCommand(doc, value, { publicationRepository });
      if (result.doc) {
        doc = result.doc; view = viewport(doc); top = 0; index = 0; execution = false;
        if (workspace) { adapter = workspace.adapter(doc); await readSubmission(); }
      } else if (result.rows) show('READ ONLY / ' + value, result.rows.length ? result.rows : ['No entries']);
      else notice = result.notice;
    } else if (dialog === 'REFERENCE') {
      reference = await fileReference(doc.root, value);
      previewText('REFERENCE PREVIEW / Enter inserts / Ctrl+X cancels',
        reference.name + '  ' + reference.bytes + ' bytes  SHA256 ' + reference.sha256 + '\n' + reference.text);
    } else if (dialog.startsWith('REFERENCE PREVIEW')) {
      doc.reference(reference);
      reference = null;
    } else if (dialog === 'SUBMIT') {
      if (value !== 'YES') { notice = 'Not submitted'; return; }
      if (!chosen.allowed) throw new Error('ADMISSION_HOLD');
      const id = await doc.confirm(chosen, value, adapter, d => chosen.revision ?? saveRevision(d, { action: 'SUBMIT_SNAPSHOT' }));
      if (workspace) { activeGoalID = id; execution = false; await progress(); }
      else { notice = 'Submitted ' + id; running = false; }
    } else if (dialog === 'GOAL PROGRESS') {
      await progress();
    } else if (dialog === 'ATTACH' || dialog === 'REPLACE') {
      await doc.attach(value, dialog === 'REPLACE' ? index : doc.files.length);
      if (dialog === 'ATTACH') index = doc.files.length - 1;
    } else if (dialog === 'IMPORT') {
      if (!/\.(md|markdown|txt)$/i.test(value)) throw new Error('IMPORT_MARKDOWN_OR_TEXT_ONLY');
      doc.insert((await attachmentSource(doc.root, value)).text);
    } else if (dialog === 'SEARCH' && value) {
      const full = doc.text();
      const start = doc.slice(0, doc.cursor).reduce((n, b) => n + b.text.length, 0);
      let at = full.indexOf(value, start);
      if (at < 0) at = full.indexOf(value);
      if (at < 0) throw new Error('NOT_FOUND');
      doc.change({ blocks: doc.blocks.map(b => b.expanded ? b : { ...b, expanded: true }), cursor: at });
      doc.move(at + value.length, true);
    } else if (dialog === 'GO TO LINE:COLUMN') {
      if (!/^\d+(:\d+)?$/.test(value)) throw new Error('USE_LINE:COLUMN');
      const [line, col = 1] = value.split(':').map(Number);
      view.go(line - 1, col - 1);
    } else if (dialog.startsWith('FILES')) {
      if (/^\d+$/.test(value) && doc.files[Number(value) - 1]) index = Number(value) - 1;
      else if (value.toUpperCase() === 'D') { doc.detach(index); index = Math.max(0, index - 1); }
      else if (value.toUpperCase() === 'R' && doc.files[index]) await selectPath('REPLACE');
      else if (value.toUpperCase() === 'P' && doc.files[index]) previewText('FILE PREVIEW', (await doc.blobs.get(doc.files[index].sha256)).toString());
    }
  };
  const press = async ({ key, paste }) => {
    notice = '';
    if (['\x11', '\x1b', '\x1b[18~'].includes(key)) { running = false; return; }
    if (key === '\x18') { reset(); return; }
    if (paste !== undefined) {
      pasteGuard = true;
      if (mode) { reset(); notice = 'Paste ignored in dialog'; return; }
      doc.insert(paste, true);
      return;
    }
    const wheel = /^\x1b\[<(64|65);\d+;\d+M$/.exec(key);
    if (wheel) {
      const delta = wheel[1] === '64' ? -3 : 3;
      if (mode) scroll = Math.max(0, Math.min(detail.length - 1, scroll + delta));
      else { follow = false; top = Math.max(0, Math.min(view.position().total - 1, top + delta)); }
      return;
    }
    follow = true;
    if (mode) {
      if (key === '\r' || key === '\n') await accept();
      else if (key === '\x7f' || key === '\b') field = Array.from(field).slice(0, -1).join('');
      else if (['ATTACH', 'IMPORT', 'REPLACE', 'REFERENCE'].includes(mode) && (key === '\x1b[A' || key === '\x1b[B')) {
        choice = Math.max(0, Math.min(detail.length - 1, choice + (key.endsWith('A') ? -1 : 1)));
        scroll = Math.max(0, choice - Math.max(1, (output.rows || 24) - 10));
        field = '';
      }
      else if (key === '\x1b[A' || key === '\x1b[B') scroll = Math.max(0, Math.min(detail.length - 1, scroll + (key.endsWith('A') ? -1 : 1)));
      else if (!/[\x00-\x1f\x7f-\x9f]/.test(key)) field += key;
      if (mode === 'REFERENCE' && !choice) detail = ['@path#start-end', ...await completeReferences(doc.root, field.split('#')[0])];
      return;
    }
    const pos = view.position();
    const arrow = /^\x1b\[(1;2)?([ABCDHF])$/.exec(key);
    if (arrow) {
      const [, select, direction] = arrow;
      if (direction === 'C' || direction === 'D') doc.move(view.step(doc.cursor, direction === 'C' ? 1 : -1), !!select);
      else view.go(pos.row + (direction === 'A' ? -1 : direction === 'B' ? 1 : 0),
        direction === 'H' ? 0 : direction === 'F' ? Infinity : pos.column, !!select);
    } else if (key === '\x1b[5~' || key === '\x1b[6~') view.go(pos.row + (key[2] === '5' ? -15 : 15), pos.column);
    else if (key === '\x0f') await selectPath('ATTACH');
    else if (key === '\t') await selectPath('IMPORT');
    else if (key === '\x14') fileList();
    else if (key === '\x17' || key === '\x02') notice = await doc.export(key === '\x02');
    else if (key === '\x13') notice = 'Saved revision r' + (await saveRevision(doc)).Revision;
    else if (key === '\x0c') ask('PALETTE', workspace ? [
      'project ID   profiles   supervisor ID   worker ID', 'status   start', ...palette
    ] : palette);
    else if (key === '\x12') ask('REFERENCE', ['@path#start-end', ...await completeReferences(doc.root, '')]);
    else if (key === '\x15') await submitPreview();
    else if (key === '\x06') ask('SEARCH');
    else if (key === '\x07') ask('GO TO LINE:COLUMN');
    else if (key === '\x05') doc.toggle();
    else if (key === '\x10') previewText('PASTE PREVIEW', doc.copy());
    else if (key === '\x04') doc.removePaste();
    else if (key === '\x0b') {
      const value = doc.copy();
      if (!value) throw new Error('SELECT_TEXT_OR_PASTE');
      if (process.platform === 'win32') await windowsClipboard.write(value);
      else output.write('\x1b]52;c;' + Buffer.from(value).toString('base64') + '\x07');
      notice = 'Clipboard copy requested · terminal support required';
    } else if (key === '\x1a' || key === '\x19') doc.undo(key === '\x19');
    else if (key === '\r' || key === '\n') doc.insert('\n');
    else if (key === '\x7f' || key === '\b' || key === '\x1b[3~') {
      const [a, z] = doc.range;
      doc.insert('', false, a !== z ? [a, z] : key === '\x1b[3~' ?
        [a, Math.min(doc.length, view.step(z, 1))] : [Math.max(0, view.step(a, -1)), z]);
    } else if (!/[\x00-\x1f\x7f-\x9f]/.test(key)) doc.insert(key);
  };
  const resize = () => draw();
  const priorRaw = input.isRaw;
  input.setRawMode(true);
  output.write('\x1b[?1049h\x1b[?25l\x1b[?2004h\x1b[?1000h\x1b[?1006h');
  output.on('resize', resize);
  try {
    await readSubmission();
    draw();
    const chunks = on(input, 'data', { close: ['end', 'close'] });
    input.resume();
    try {
      let next = chunks.next();
      while (running) {
        const escape = parse.pendingEscape();
        const refresh = mode === 'GOAL PROGRESS';
        const timeout = new AbortController();
        const chunk = escape || refresh ? await Promise.race([
          next, delay(escape ? 70 : 1500, null, { signal: timeout.signal })
        ]).finally(() => timeout.abort()) : await next;
        if (chunk?.done) break;
        if (!chunk && !escape) {
          try { await progress(); notice = ''; } catch (error) { notice = error.message; }
          draw();
          continue;
        }
        const events = chunk ? parse(chunk.value[0]) : parse.flushEscape();
        if (chunk) next = null;
        pasteGuard = false;
        const confirmedScreen = mode === 'SUBMIT';
        for (const event of events) {
          if (!running) break;
          const previous = doc.state;
          try {
            if (pasteGuard && event.key === '\x15' || mode === 'SUBMIT' && !confirmedScreen) continue;
            await press(event);
          } catch (error) { notice = error.code ?? error.message; }
          dirty ||= doc.state !== previous;
        }
        if (dirty) { await doc.save(); dirty = false; }
        if (events.length) draw();
        if (running && !next) next = chunks.next();
      }
    } finally {
      await chunks.return();
    }
  } finally {
    output.off('resize', resize);
    input.setRawMode(!!priorRaw);
    input.pause();
    output.write('\x1b[?1006l\x1b[?1000l\x1b[?2004l\x1b[?25h\x1b[?1049l');
  }
  return { Draft: doc.dir, Status: notice || 'Draft saved' };
}
