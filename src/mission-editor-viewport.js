// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { graphemeWidth } from './mission-editor-layout.js';

export const safeScreen = text => String(text).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '·');
const locate = (array, offset) => {
  let lo = 0, hi = array.length;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (array[mid] <= offset) lo = mid;
    else hi = mid;
  }
  return lo;
};
export function viewport(doc) {
  let previous, text, lines, tokens;
  const refresh = () => {
    if (previous === doc.blocks) return;
    previous = doc.blocks;
    tokens = new Map();
    text = doc.parts().map(({ b, start }) => {
      if (b.expanded) return b.text;
      tokens.set(start, b.reference ? '[@' + b.reference.name + '#' + b.reference.start + '-' + b.reference.end + ']' : '[Pasted Content ' + b.count + ' chars]');
      return '\ufffc';
    }).join('');
    lines = [0];
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) lines.push(i + 1);
  };
  const end = row => (lines[row + 1] ?? text.length + 1) - 1;
  const go = (row, column, select) => {
    refresh();
    row = Math.max(0, Math.min(row, lines.length - 1));
    doc.move(Math.min(end(row), lines[row] + Math.max(0, column)), select);
  };
  const position = () => {
    refresh();
    const row = locate(lines, doc.cursor);
    return { row, column: doc.cursor - lines[row], total: lines.length };
  };
  const step = (at, direction) => {
    refresh();
    const low = i => /[\uDC00-\uDFFF]/.test(text[i] ?? '');
    return at + direction * (low(direction > 0 ? at + 1 : at - 1) ? 2 : 1);
  };
  function render(width, height, top) {
    const { row, column } = position();
    const [a, z] = doc.range;
    const out = [];
    const left = Math.max(0, column - Math.floor(width / 3));
    for (let n = top; n < Math.min(top + height, lines.length); n++) {
      const first = lines[n], last = end(n);
      const heading = /^#{1,6}\s/.test(text.slice(first, first + 8));
      let line = heading ? '\x1b[1;36m' : '', used = 0;
      let start = Math.min(last, first + left);
      if (n === row && tokens.has(doc.cursor - 1)) start = Math.max(first, doc.cursor - Math.max(1, width - 32));
      for (let i = start; i <= last && used < width;) {
        const ch = i === last ? ' ' : String.fromCodePoint(text.codePointAt(i));
        const token = tokens.get(i);
        const size = token?.length ?? Math.max(1, graphemeWidth(ch));
        if (used + size > width) break;
        const style = i === doc.cursor ? '\x1b[7m' : i >= a && i < z ? '\x1b[44m' :
          token ? '\x1b[1;35m' : heading ? '\x1b[1;36m' : '*#_>'.includes(ch) ? '\x1b[33m' : '';
        line += style + (safeScreen(token ?? ch)) + (style ? '\x1b[0m' : '');
        used += size;
        i += ch.length;
      }
      out.push(line + '\x1b[0m');
    }
    return out;
  }
  return { position, go, step, render };
}
