// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const CODE = Object.freeze({
  SKIP: Object.freeze({ Severity: 'ERROR', Message: 'Test or suite is explicitly skipped' }),
  FOCUS: Object.freeze({ Severity: 'ERROR', Message: 'Focused test narrows the executed suite' }),
  TODO: Object.freeze({ Severity: 'ERROR', Message: 'Unimplemented test/suite marker remains' }),
  EMPTY_TEST: Object.freeze({ Severity: 'ERROR', Message: 'Test callback has no executable body' }),
  DEBT_COMMENT: Object.freeze({ Severity: 'WARNING', Message: 'Explicit test-debt comment remains' })
});
const codePatterns = Object.freeze([
  ['SKIP', /\b(?:it|test|describe|suite|context)\s*\.\s*skip\s*\(/gu],
  ['SKIP', /\b(?:xit|xtest|xdescribe)\s*\(/gu],
  ['FOCUS', /\b(?:it|test|describe|suite|context)\s*\.\s*only\s*\(/gu],
  ['TODO', /\b(?:it|test|describe)\s*\.\s*todo\s*\(/gu],
  ['EMPTY_TEST', /\b(?:it|test)\s*\((?:(?!\b(?:it|test)\s*\()[\s\S])*?,\s*(?:async\s+)?(?:function(?:\s+[A-Za-z_$][\w$]*)?\s*\([^)]*\)\s*(?::\s*[^={]+)?|(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::\s*[^=]+?)?\s*=>)\s*\{\s*\}\s*\)/gu]
]);
const commentPattern = /\b(TODO|FIXME|HACK)\b/gu;

export const isTestPath = (path) => typeof path === 'string' && !path.includes('\0') &&
  /(?:^|\/)(?:test|tests|__tests__)\/[^/]+\.(?:[cm]?[jt]sx?)$/u.test(path) ||
  /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(path);

const lex = (source) => {
  let code = ''; const comments = []; let line = 1;
  const mask = (value) => {
    code += value.replace(/[^\n]/gu, ' ');
    line += (value.match(/\n/gu) ?? []).length;
  };
  const quoted = (index, quote) => {
    const start = index++;
    while (index < source.length) {
      if (source[index] === '\\') { index += 2; continue; }
      if (source[index++] === quote) break;
    }
    mask(source.slice(start, index));
    return index;
  };
  const walk = (start, templateExpression = false) => {
    let index = start; let braces = 0;
    while (index < source.length) {
      const char = source[index]; const next = source[index + 1];
      if (char === '/' && next === '/') {
        const commentLine = line; const startComment = index; index += 2;
        while (index < source.length && source[index] !== '\n') index += 1;
        comments.push({ Line: commentLine, Text: source.slice(startComment + 2, index) });
        mask(source.slice(startComment, index)); continue;
      }
      if (char === '/' && next === '*') {
        const commentLine = line; const startComment = index; index += 2;
        while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index += 1;
        const closed = source[index] === '*'; if (closed) index += 2;
        comments.push({ Line: commentLine, Text: source.slice(startComment + 2, closed ? index - 2 : index) });
        mask(source.slice(startComment, index)); continue;
      }
      if (char === '"' || char === "'") { index = quoted(index, char); continue; }
      if (char === '`') { index = template(index); continue; }
      if (templateExpression && char === '}' && braces === 0) { mask(char); return index + 1; }
      if (char === '{') braces += 1;
      if (char === '}') braces = Math.max(0, braces - 1);
      code += char; if (char === '\n') line += 1;
      index += 1;
    }
    return index;
  };
  const template = (start) => {
    let index = start + 1; let chunk = start;
    while (index < source.length) {
      if (source[index] === '\\') { index += 2; continue; }
      if (source[index] === '`') {
        mask(source.slice(chunk, index + 1)); return index + 1;
      }
      if (source[index] === '$' && source[index + 1] === '{') {
        mask(source.slice(chunk, index + 2));
        index = walk(index + 2, true); chunk = index; continue;
      }
      index += 1;
    }
    mask(source.slice(chunk, index));
    return index;
  };
  walk(0);
  return { Code: code, Comments: comments };
};

const lineAt = (source, offset) => source.slice(0, offset).split('\n').length;
const snippet = (line) => line.trim().replace(/\s+/gu, ' ').slice(0, 160);

export const scanTestDebtSource = (source, path = 'test/unknown.test.js') => {
  if (typeof source !== 'string') return [];
  const { Code, Comments } = lex(source);
  const lines = source.split(/\r?\n/u);
  const findings = [];
  for (const [CodeName, pattern] of codePatterns) {
    pattern.lastIndex = 0;
    for (const match of Code.matchAll(pattern)) {
      const line = lineAt(Code, match.index ?? 0);
      findings.push({ Path: path, Code: CodeName, Severity: CODE[CodeName].Severity,
        Line: line, Text: snippet(lines[line - 1] ?? match[0]), Message: CODE[CodeName].Message });
    }
  }
  for (const comment of Comments) {
    commentPattern.lastIndex = 0;
    for (const match of comment.Text.matchAll(commentPattern)) {
      const line = comment.Line + (comment.Text.slice(0, match.index ?? 0).match(/\n/gu)?.length ?? 0);
      findings.push({ Path: path, Code: 'DEBT_COMMENT', Severity: CODE.DEBT_COMMENT.Severity,
        Line: line, Text: snippet(comment.Text.split('\n')[0] ?? match[0]), Message: CODE.DEBT_COMMENT.Message });
    }
  }
  return findings.sort((left, right) => left.Line - right.Line || left.Code.localeCompare(right.Code));
};

const counts = (findings) => findings.reduce((map, finding) => {
  const key = `${finding.Path}\0${finding.Code}`;
  map.set(key, [...(map.get(key) ?? []), finding]);
  return map;
}, new Map());

export const testDebtDeltaFromSources = ({ before = new Map(), after = new Map() } = {}) => {
  const beforeFindings = [...before.entries()].flatMap(([path, source]) => scanTestDebtSource(source, path));
  const afterFindings = [...after.entries()].flatMap(([path, source]) => scanTestDebtSource(source, path));
  const previous = counts(beforeFindings);
  const current = counts(afterFindings);
  const Added = []; const Resolved = [];
  for (const [key, values] of current) {
    const remaining = Math.max(0, values.length - (previous.get(key)?.length ?? 0));
    Added.push(...values.slice(values.length - remaining));
  }
  for (const [key, values] of previous) {
    const remaining = Math.max(0, values.length - (current.get(key)?.length ?? 0));
    Resolved.push(...values.slice(values.length - remaining));
  }
  const Blocking = Added.filter((finding) => finding.Severity === 'ERROR');
  const Warnings = Added.filter((finding) => finding.Severity === 'WARNING');
  return Object.freeze({ Available: true, Files: after.size, Added, Resolved,
    Blocking: Blocking.length, Warnings: Warnings.length,
    Findings: afterFindings });
};

const git = async (cwd, args) => (await exec('git', ['--no-optional-locks', ...args],
  { cwd, windowsHide: true, timeout: 10000, maxBuffer: 4 * 1024 * 1024, encoding: 'buffer' })).stdout;

export const testDebtDelta = async ({ cwd, baseCommit, maxFiles = 200, maxBytes = 1024 * 1024 } = {}) => {
  if (typeof cwd !== 'string' || typeof baseCommit !== 'string' || !/^[a-f0-9]{40}$/iu.test(baseCommit)) {
    return { Available: false, Reason: 'BASE_COMMIT_UNAVAILABLE' };
  }
  let raw;
  try { raw = await git(cwd, ['diff', '--name-only', '-z', baseCommit, '--']); }
  catch (error) { return { Available: false, Reason: 'GIT_DIFF_UNAVAILABLE', Detail: error.message }; }
  const changed = raw.toString('utf8').split('\0').filter(Boolean).filter(isTestPath).slice(0, maxFiles);
  if (!changed.length) return { Available: true, Files: 0, Added: [], Resolved: [], Blocking: 0, Warnings: 0,
    Findings: [], Reason: 'NO_CHANGED_TEST_FILES' };
  const before = new Map(); const after = new Map();
  for (const path of changed) {
    const current = await readFile(`${cwd}/${path}`).catch(() => null);
    if (current && current.length <= maxBytes) after.set(path, current.toString('utf8'));
    const previous = await git(cwd, ['show', `${baseCommit}:${path}`]).catch(() => null);
    if (previous && previous.length <= maxBytes) before.set(path, previous.toString('utf8'));
  }
  const delta = testDebtDeltaFromSources({ before, after });
  return Object.freeze({ ...delta, ChangedFiles: changed.length, BaseCommit: baseCommit });
};
