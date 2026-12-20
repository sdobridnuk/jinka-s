// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT
import blessed from 'neo-blessed';
import { Writable } from 'node:stream';

export const colors = Object.freeze({ success: '#53e69d', active: '#66aaff', test: '#44dce3', plan: '#c39aff',
  wait: '#ffd166', fail: '#ff718c', idle: '#a1afbb', text: '#e5edf6', base: '#101820', panel: '#182738', line: '#436079' });
const rgb = new Map(Object.values(colors).map(hex => [blessed.colors.match(hex), hex.slice(1).match(/../g).map(s => parseInt(s, 16)).join(';')]));
const styles = new RegExp(String.fromCharCode(27) + '\\[([\\d;]*)m', 'gu');
export const expandTrueColor = text => text.replace(styles, (code, values) =>
  '\x1b[' + values.replace(/(38|48);5;(\d+)/gu, (part, plane, index) => rgb.has(Number(index)) ?
    plane + ';2;' + rgb.get(Number(index)) : part) + 'm');
export const semantic = status => {
  if (/TIMEOUT|TIMED_OUT|INVALID|FAIL|BLOCK|ERROR|LOST|INTERRUPT|REJECTED|STUCK|LOOP_DETECTED/.test(status)) return 'fail';
  if (/SKIPPED|INACTIVE/.test(status)) return 'idle';
  if (/UNVERIFIED/.test(status)) return 'wait';
  if (/SUCCESS|COMPLETED|VERIFIED|ACCEPTED/.test(status)) return 'success';
  if (/TEST|VERIF|REVIEW|VALIDATED/.test(status)) return 'test';
  if (/SUPERVISOR|PLANNING|DECOMPOSITION/.test(status)) return 'plan';
  if (/WAIT|QUEUED|PLANNED|PARTIAL|RECOVERY|PAUSED|WARNING|ATTENTION/.test(status)) return 'wait';
  if (/ACTIVE|RUNNING|CODING|INTEGRAT|CLAIMED|STARTED/.test(status)) return 'active';
  return 'idle';
};
export function conferenceOutput(dest, env) {
  const depth = dest.getColorDepth?.() ?? 4;
  const monochrome = Boolean(env.NO_COLOR) || (!env.WT_SESSION && env.TERM === 'dumb');
  const trueColor = Boolean(env.WT_SESSION || /truecolor|24bit/i.test(env.COLORTERM ?? '') || dest.getColorDepth?.() >= 24);
  if (!trueColor && !monochrome && depth > 1) return { output: dest, depth, close() {} };
  const useColor = trueColor && !monochrome;
  const output = new Writable({ decodeStrings: false, write(chunk, encoding, done) {
    const value = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    dest.write(useColor ? expandTrueColor(value) : value.replace(styles, ''), done);
  } });
  for (const name of ['isTTY', 'columns', 'rows']) Object.defineProperty(output, name, { get: () => dest[name] });
  const resize = () => output.emit('resize');
  dest.on('resize', resize);
  return { output, depth: useColor ? 24 : 1, close: () => { dest.off('resize', resize); output.end(); } };
}
