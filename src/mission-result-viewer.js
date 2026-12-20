// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import blessed from 'neo-blessed';
import { renderGoalResult } from './goal-result.js';
import { terminalCapabilities } from './platform/terminal.js';
import { plainText, renderParts, statePart, textPart } from './mission-tui-theme.js';

const hash = /^[a-f0-9]{64}$/;
function requireValid(value) {
  if (!value) throw new Error('GOAL_RESULT_UNVERIFIED');
}

async function readBounded(path) {
  const stat = await lstat(path);
  requireValid(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= 4 * 1024 * 1024);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await file.stat();
    requireValid(current.isFile() && current.dev === stat.dev && current.ino === stat.ino);
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    requireValid(offset === stat.size);
    return bytes.subarray(0, offset);
  } finally { await file.close(); }
}

// Trust comes from an out-of-band report digest, never the directory or a link in Markdown.
export async function readMissionResult(directory, expected) {
  try {
    const root = resolve(directory);
    requireValid(hash.test(expected) && await realpath(root) === root);
    const json = await readBounded(join(root, 'result.json'));
    const report = JSON.parse(json.toString('utf8'));
    requireValid(report.SHA256 === expected && json.equals(Buffer.from(JSON.stringify(report, null, 2) + '\n')));
    const canonical = renderGoalResult(report); // validates schema and recomputes body digest
    requireValid((await readBounded(join(root, 'result.md'))).equals(Buffer.from(canonical)));
    for (const c of report.Criteria) {
      if (c.State === 'VERIFIED') requireValid(hash.test(c.ReceiptSHA256) && c.ExitCode === 0 && c.ExecutorID);
    }
    if (report.Status === 'SUCCESS') requireValid(report.ResultSHA && report.CheckpointSHA256 &&
      report.EvidenceSHA256 && ['TEST', 'REVIEW'].every(kind => report.Criteria.some(c => c.Kind === kind)) &&
      report.Criteria.every(c => c.State === 'VERIFIED'));
    return report;
  } catch { throw new Error('GOAL_RESULT_UNVERIFIED'); }
}

// Render the structured originals, not escaped Markdown cells, links or terminal markup.
const value = item => textPart(String(item).replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, ' '));
const fields = (record, keys) => keys.filter(key => record[key] != null)
  .map(key => [textPart(key + '  ', 'label'), value(record[key])]);

export function resultSections(report) {
  const badge = { SUCCESS: 'PASS', FAILED: 'FAIL', WAITING_QUOTA: 'BLOCKED' }[report.Status] ?? report.Status;
  const summary = [[statePart('[' + badge + ']', badge), value('  ' + report.Status + '  ' + report.GoalID)],
    ...fields(report, ['Provenance', 'Request', 'Reason', 'ProjectID', 'MissionID', 'CreatedAt', 'CompletedAt',
      'WorkerExecutionID', 'ModelID'])];
  const sections = { SUMMARY: summary, TESTS: [], REVIEW: [], CHECKPOINT: fields(report,
    ['SourceSHA', 'ResultSHA', 'CheckpointSHA256', 'ArtifactSHA256', 'EvidenceSHA256', 'RegistrationSHA256', 'SHA256']) };
  for (const c of report.Criteria) {
    const state = c.State === 'VERIFIED' ? 'PASS' : 'UNKNOWN';
    const title = [statePart('[' + state + ']', state), value('  ' + c.Kind + ' / ' + c.ID)];
    const section = c.Kind === 'TEST' ? sections.TESTS : c.Kind === 'REVIEW' ? sections.REVIEW : summary;
    if (section !== summary) summary.push(title);
    section.push(title, [value(c.Description)], ...fields(c,
      ['ExecutorID', 'ExecutionID', 'Environment', 'ExitCode', 'ReceiptSHA256', 'OutputSHA256']), []);
  }
  for (const rows of [sections.TESTS, sections.REVIEW]) {
    if (!rows.length) rows.push([statePart('[UNKNOWN]  No receipt', 'UNKNOWN')]);
  }
  if (!report.ResultSHA) sections.CHECKPOINT.unshift([statePart('[UNKNOWN]  No Git checkpoint', 'UNKNOWN')]);
  return sections;
}

export function viewMissionResult(report, { plain, noColor, input = process.stdin, output = process.stdout,
  env = process.env } = {}) {
  const sections = Object.entries(resultSections(report));
  const caps = terminalCapabilities({ stream: output, env });
  if (plain || !input.isTTY || !caps.interactive || env.TERM === 'dumb') {
    for (const [name, rows] of sections) output.write('== ' + name + ' ==\n' + rows.map(plainText).join('\n') + '\n');
    return;
  }
  const color = !noColor && caps.ansi && output.getColorDepth?.(env) !== 1;
  const screen = blessed.screen({ input, output, terminal: env.TERM, fullUnicode: true, smartCSR: true });
  const header = blessed.box({ parent: screen, height: 1, tags: true });
  const body = blessed.box({ parent: screen, top: 2, bottom: 2, scrollable: true, alwaysScroll: true, tags: true });
  blessed.box({ parent: screen, bottom: 0, height: 1, content: '1-4 / Tab  Sections   Up/Down  PgUp/PgDn  Home/End   q  Exit' });
  let index = 0;
  function show(next) {
    index = (next + sections.length) % sections.length;
    header.setContent(renderParts(sections.map(([name], i) => textPart(
      (i === index ? '>' : ' ') + (i + 1) + ' ' + name + '  ', i === index ? 'focus' : 'muted')), color));
    body.setContent(sections[index][1].map(row => renderParts(row, color)).join('\n'));
    body.setScroll(0);
    screen.render();
  }
  return new Promise(resolveView => {
    screen.key(['q', 'escape', 'C-c'], () => { screen.destroy(); resolveView(); });
    screen.key(['1','2','3','4'], ch => show(Number(ch) - 1));
    screen.key('tab', () => show(index + 1));
    screen.key('S-tab', () => show(index - 1));
    screen.key(['up','down','pageup','pagedown','home','end'], (_, key) => {
      const page = Math.max(1, body.height - 1);
      if (key.name === 'home') body.setScroll(0);
      else if (key.name === 'end') body.setScrollPerc(100);
      else body.scroll(({ up: -1, down: 1, pageup: -page, pagedown: page })[key.name]);
      screen.render();
    });
    show(0);
  });
}
