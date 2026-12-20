// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export const graphemes = (text) => [...segmenter.segment(text)].map(({ segment, index }) =>
  ({ segment, index }));
export const graphemeWidth = (text) => {
  if (/[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(text)) return 2;
  const base = [...text].find((character) => !/\p{Mark}/u.test(character));
  if (!base) return 0;
  const code = base.codePointAt(0);
  return code >= 0x1100 && (code <= 0x115f || code >= 0x2329 && code <= 0x232a ||
    code >= 0x2e80 && code <= 0xa4cf || code >= 0xac00 && code <= 0xd7a3 ||
    code >= 0xf900 && code <= 0xfaff || code >= 0xfe10 && code <= 0xfe6f ||
    code >= 0xff00 && code <= 0xff60 || code >= 0xffe0 && code <= 0xffe6) ? 2 : 1;
};
export const editorVisualRows = (text, columns = Infinity, tabSize = 4, wordWrap = false) => {
  const width = Number.isFinite(columns) ? Math.max(1, columns) : Infinity;
  const rows = [];
  let offset = 0;
  const lines = text.split(/(\r\n|[\r\n])/u);
  for (let number = 0; number < lines.length; number += 2) {
    const line = lines[number];
    let row = { start: offset, end: offset, stops: [{ index: offset, column: 0 }], glyphs: [] };
    const wordWidths = new Map();
    if (wordWrap && Number.isFinite(width)) {
      for (const match of line.matchAll(/\S+/gu)) {
        const cells = graphemes(match[0]).reduce((sum,glyph)=>sum+graphemeWidth(glyph.segment),0);
        if (cells <= width) wordWidths.set(match.index,cells);
      }
    }
    for (const { segment, index } of graphemes(line)) {
      const start = offset + index;
      const size = segment === '\t' ? Math.min(tabSize, width) : graphemeWidth(segment);
      const last = row.stops.at(-1).column;
      if (last > 0 && last + (wordWidths.get(index) ?? size) > width) {
        row.end = start; rows.push(row);
        row = { start, end: start, stops: [{ index: start, column: 0 }], glyphs: [] };
      }
      row.end = start + segment.length;
      row.glyphs.push({ text: segment, start, end: row.end, width: size });
      row.stops.push({ index: row.end, column: row.stops.at(-1).column + size });
    }
    rows.push(row);
    offset += line.length + (lines[number + 1]?.length ?? 0);
  }
  return rows;
};
export const visualPosition = (rows, cursor) => {
  const index = rows.findLastIndex((row) => row.start <= cursor);
  const row = rows[Math.max(0, index)];
  const stop = row.stops.findLast((item) => item.index <= cursor) ?? row.stops[0];
  return { row: Math.max(0, index), column: stop.column };
};
export const atVisualColumn = (row, column) =>
  (row.stops.findLast((item) => item.column <= column) ?? row.stops[0]).index;
