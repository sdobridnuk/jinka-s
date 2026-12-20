// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { stripVTControlCharacters } from 'node:util';
import blessed from 'neo-blessed';
import { editorVisualRows, graphemes, atVisualColumn, visualPosition } from './mission-editor-layout.js';

const words = new Intl.Segmenter(undefined, { granularity: 'word' });
const ESC = String.fromCharCode(27);
const sgr = new RegExp('(' + ESC + '\\[[0-9;]*m)', 'g');
export const cleanSelectionText = (text) => stripVTControlCharacters(String(text))
  .replace(/\r\n?/gu, '\n').replace(/\p{Cc}/gu, (value) => value === '\n' || value === '\t' ? value : '');

export const createSelection = () => {
  let anchor = 0;
  let focus = 0;
  return {
    get anchor() { return anchor; },
    get focus() { return focus; },
    get range() { return anchor === focus ? null : [Math.min(anchor, focus), Math.max(anchor, focus)]; },
    get direction() { return anchor === focus ? 'none' : anchor < focus ? 'forward' : 'backward'; },
    set(start, end = start) { anchor = start; focus = end; },
    text(value) { return this.range ? value.slice(...this.range) : ''; }
  };
};

export const unitRange = (text, position, unit) => {
  if (unit === 'line') {
    const start = position === 0 ? 0 : text.lastIndexOf('\n', position - 1) + 1;
    const end = text.indexOf('\n', position);
    return [start, end < 0 ? text.length : end];
  }
  if (unit === 'word' && position < text.length) {
    const hit = words.segment(text).containing(position);
    return [hit.index, hit.index + hit.segment.length];
  }
  return [position, position];
};

export const extendRange = ([start, end], [from, through]) => from < start ?
  [end, from] : [start, Math.max(end, through)];

const styledText = (raw) => {
  let text = '';
  const style = [];
  for (const [index, part] of raw.split(sgr).entries()) {
    if (index % 2) style.push({ offset: text.length, code: part });
    else text += cleanSelectionText(part);
  }
  return { text, style };
};

export const surfaceViewport = (widget) => {
  const pos = widget.lpos;
  if (!pos || !widget.visible) return null;
  return { left: pos.xi + widget.ileft, top: pos.yi + widget.itop,
    right: pos.xl - widget.iright - Number(Boolean(widget.scrollbar)), bottom: pos.yl - widget.ibottom,
    scroll: widget.childBase ?? 0 };
};

export const selectionOffset = (surface, viewport, { x, y }, clamp = false) => {
  const { left, top, right, bottom, scroll } = viewport;
  if (!clamp && (x < left || x >= right || y < top || y >= bottom)) return null;
  const row = surface.rows[Math.max(0, Math.min(surface.rows.length - 1, scroll + Math.min(bottom - 1, Math.max(top, y)) - top))];
  const column = x < left && y < top ? 0 : x >= right ? right - left : Math.max(0, x - left);
  return atVisualColumn(row, column);
};

const ink = (cell, attr, value, line) => {
  if (cell && (cell[0] !== attr || cell[1] !== value)) {
    cell[0] = attr; cell[1] = value; line.dirty = true;
  }
};
export const createTextSurface = (widget, { panelID, highlight, color, tabSize = 4 }) => {
  let current = null;
  let prepared = null;
  const selection = createSelection();
  widget.on('render', () => {
    if (!current) return;
    const viewport = surfaceViewport(widget);
    if (!viewport) return;
    const { screen } = widget;
    const normal = widget.sattr(widget.style);
    const range = current.selection.range;
    const caret = current.caret === null ? null : visualPosition(current.rows, current.caret);
    const caretColumn = caret ? Math.min(caret.column, viewport.right - viewport.left - 1) : null;
    const inverse = 8 << 18;
    const startOffset = current.rows[viewport.scroll]?.start ?? current.text.length;
    let attr = normal;
    let styleIndex = 0;
    const setStyle = (index) => {
      while (current.style[styleIndex]?.offset <= index) {
        attr = screen.attrCode(current.style[styleIndex].code, attr, normal);
        styleIndex += 1;
      }
    };
    setStyle(startOffset);
    for (let y = viewport.top; y < viewport.bottom; y++) {
      const buffer = screen.lines[y];
      if (!buffer) continue;
      const rowIndex = viewport.scroll + y - viewport.top;
      const row = current.rows[rowIndex];
      let x = viewport.left;
      for (const glyph of row?.glyphs ?? []) {
        setStyle(glyph.start);
        if (x + glyph.width > viewport.right) break;
        const selected = range && glyph.start < range[1] && glyph.end > range[0];
        let cellStyle = selected ? color ? (attr & ~0x1ff) | highlight : attr ^ inverse : attr;
        if (caret?.row === rowIndex && caretColumn >= x - viewport.left &&
          caretColumn < x - viewport.left + glyph.width) cellStyle ^= inverse;
        const width = glyph.width;
        if (width > 0) {
          ink(buffer[x], cellStyle, glyph.text === '\t' ? ' ' : glyph.text, buffer);
          for (let i = 1; i < width; i++) ink(buffer[x + i], cellStyle, glyph.text === '\t' ? ' ' : '', buffer);
          x += width;
        }
      }
      while (x < viewport.right) {
        const mark = caret?.row === rowIndex && caretColumn === x - viewport.left;
        const newline = range && row && range[0] <= row.end && row.end < range[1] &&
          current.text[row.end] === '\n' && x - viewport.left === row.stops.at(-1).column;
        const style = newline ? color ? (normal & ~0x1ff) | highlight : normal ^ inverse : normal;
        ink(buffer[x], mark ? style ^ inverse : style, ' ', buffer);
        x += 1;
      }
    }
  });
  return {
    get current() { return current; },
    get selection() { return current?.selection ?? selection; },
    clear() { current = null; },
    prepare(id, raw, { tagged = false, columns, range = selection, caret = null, placeholder = '' }) {
      if (!prepared || prepared.raw !== raw || prepared.tagged !== tagged || prepared.columns !== columns ||
        prepared.placeholder !== placeholder) {
        const data = styledText(tagged ? blessed.parseTags(raw, widget.screen) : raw);
        const laidOut = editorVisualRows(data.text || placeholder, columns, tabSize, panelID === 'editor');
        prepared = { raw, tagged, columns, placeholder, ...data, rows: laidOut,
          body: laidOut.map((row) => row.glyphs.map((glyph) => glyph.text === '\t' ? ' '.repeat(glyph.width) : glyph.text).join('')).join('\n') };
      }
      if (range === selection && (!current || current.id !== id || !prepared.text.startsWith(current.text))) range.set(0);
      current = { id, panelID, ...prepared, selection: range, caret };
      widget.setContent(current.body);
    },
    offset(viewport, mouse, clamp = false) {
      if (!current) return null;
      const offset = selectionOffset(current, viewport, mouse, clamp);
      return offset === null ? null : Math.min(current.text.length, offset);
    }
  };
};

export const graphemeBoundary = (value, index) => index >= value.length ? value.length :
  graphemes(value).findLast((item) => item.index <= index)?.index ?? 0;


export const frameMouseReports = (program) => {
  const decode = program._bindMouse;
  const prefix = ESC + '[<';
  const frame = new RegExp('^' + ESC + '\\[<\\d+;\\d+;\\d+[mM]');
  const partial = new RegExp('^' + ESC + '\\[<[0-9;]*$');
  const trailer = new RegExp('(?:' + ESC + '\\[?)$');
  let carry = '';
  program._bindMouse = function (chunk, buffer) {
    if (!carry && !chunk.includes(prefix) && !prefix.startsWith(chunk) && !trailer.test(chunk))
      return decode.call(this, chunk, buffer);
    let input = carry + chunk;
    let plain = '';
    carry = '';
    while (input) {
      const start = input.indexOf(prefix);
      if (start > 0) { plain += input.slice(0, start); input = input.slice(start); continue; }
      if (start < 0) {
        const rest = trailer.exec(input);
        if (rest) { plain += input.slice(0, rest.index); carry = rest[0]; }
        else plain += input;
        break;
      }
      const match = frame.exec(input);
      if (match) {
        if (plain) { decode.call(this, plain, Buffer.from(plain)); plain = ''; }
        decode.call(this, match[0], Buffer.from(match[0]));
        input = input.slice(match[0].length);
        continue;
      }
      if (input.length <= 48 && partial.test(input)) { carry = input; break; }
      plain += input[0];
      input = input.slice(1);
    }
    if (plain) decode.call(this, plain, Buffer.from(plain));
  };
};
