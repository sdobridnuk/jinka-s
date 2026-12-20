// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { terminalCapabilities } from './platform/terminal.js';
const W = 104,
  H = 34,
  colors = ['101B31', 'FFC139', 'FFF6DC', '18243C', 'FFDB65', 'FFAD18', 'FCFFFF', '865B27', 'B6C7DF'];
const letters = [
  ['00111', '00011', '00011', '00011', '00011', '11011', '01110'],
  ['00', '00', '11', '11', '11', '11', '11'],
  ['00000', '00000', '11110', '11011', '11011', '11011', '11011'],
  ['11000', '11000', '11011', '11110', '11100', '11110', '11011'],
  ['000000', '000000', '011110', '000011', '011111', '110011', '011111']
];
const clamp = (x) => Math.min(1, Math.max(0, x));
function frame(t) {
  const grid = Array.from({ length: H }, () => Array(W).fill(0));
  const put = (x, y, c) => {
    if (grid[y] && x >= 0 && x < W) grid[y][x] = c;
  };
  function oval(x, y, a, b, c, rot = 0) {
    const u = Math.cos(rot),
      v = Math.sin(rot);
    for (let j = 0; j < H; j++)
      for (let i = 0; i < W; i++) {
        const dx = i - x,
          dy = j - y;
        if (((dx * u + dy * v) / a) ** 2 + ((dy * u - dx * v) / b) ** 2 <= 1) put(i, j, c);
      }
  }
  function hex(x, y, r, c) {
    for (let j = -r; j <= r; j++)
      for (let i = -r; i <= r; i++)
        if (Math.abs(i) <= r * 0.89 && Math.abs(j) + Math.abs(i) * 0.56 <= r + 0.1) put(x + i, y + j, c);
  }
  const cx = 20,
    cy = 16;
  hex(cx, cy, Math.round(15 * clamp(t / 360)), 1);
  for (let k = 0; k < 8; k++) {
    const a = (k * Math.PI) / 4 - Math.PI / 2;
    if (t > 200 + k * 46) oval(cx + 8 * Math.cos(a), cy + 8 * Math.sin(a), 4.5, 2.85, 2, a);
  }
  const q = 1 - clamp(t / 740),
    x = Math.round(cx - 17 * q),
    y = Math.round(cy - 6 * Math.sin(q * 5));
  if (t < 740)
    for (let i = 1; i <= 3; i++) put(x - i * 3, y + 1 + Math.round(Math.sin(t / 90 + i)), i === 1 ? 4 : 7);
  const flap = t < 920 ? Math.sin(t / 37) * 0.48 : 0;
  for (const side of [-1, 1]) {
    oval(x + side * 5, y - 1, 5, 2.4, 3, -side * (0.4 + flap));
    oval(x + side * 5.6, y - 1, 3.1, 1, 6, -side * (0.4 + flap));
    oval(x + side * 4, y + 1, 3.5, 1.35, 3, side * 0.4);
    put(x + side * 2, y - 5, 3);
    put(x + side * 3, y - 6, 3);
  }
  oval(x, y + 3.6, 3.5, 5, 3);
  oval(x, y - 3, 2.2, 2.2, 3);
  for (let j of [3, 4, 7]) for (let i = -2; i <= 2; i++) put(x + i, y + j, 5);
  if (t >= 730)
    ['1001001', '1101011', '1111111', '0111110'].forEach((l, j) =>
      [...l].forEach((v, i) => {
        if (v === '1') put(cx - 3 + i, cy - 11 + j, 5);
      })
    );
  let left = 40;
  for (const [k, glyph] of letters.entries()) {
    const p = clamp((t - 480 - k * 120) / 260);
    glyph.forEach((row, j) =>
      [...row].forEach((v, i) => {
        if (v === '1' && j >= 7 * (1 - p))
          for (let b = 0; b < 2; b++)
            for (let a = 0; a < 2; a++)
              put(left + i * 2 + a, 10 + j * 2 + b + Math.round((1 - p) * 3), p < 0.65 ? 8 : 6);
      })
    );
    left += 2 * glyph[0].length + 3;
  }
  if (t >= 860) {
    const p = clamp((t - 860) / 760);
    for (let i = p === 1 ? 0 : 4; i >= 0; i--) {
      const z = Math.max(0, p - i * 0.05);
      hex(
        Math.round(29 + 25 * z),
        Math.round(14 - 4 * z - 9 * Math.sin(z * Math.PI)),
        i ? 0 : 2,
        i ? 7 : p === 1 ? 1 : 4
      );
    }
  }
  return grid;
}
const rgb = colors.map((s) =>
  s
    .match(/../g)
    .map((a) => parseInt(a, 16))
    .join(';')
);
const ESC = '\x1b[';
const restoreScreen = ESC + '0m' + ESC + '?25h' + ESC + '?1049l';
function render(grid, previous, left, top) {
  let out = '',
    last = '';
  for (let j = 0; j < H; j += 2) {
    let move = true;
    for (let i = 0; i < W; i++) {
      const a = grid[j][i],
        b = grid[j + 1][i],
        key = a + ':' + b;
      if (previous && previous[j][i] === a && previous[j + 1][i] === b) {
        move = true;
        continue;
      }
      if (move) out += ESC + (top + j / 2) + ';' + (left + i) + 'H';
      if (key !== last) out += ESC + '38;2;' + rgb[a] + ';48;2;' + rgb[b] + 'm';
      out += '▀';
      last = key;
      move = false;
    }
  }
  return out ? out + ESC + '0m' : '';
}
export function showSplash(input, output, { env = process.env, noColor = false } = {}) {
  const term = terminalCapabilities({ stream: output, env });
  if (
    noColor ||
    !term.ansi ||
    !input.isTTY ||
    env.CI ||
    env.JINKA_NO_SPLASH ||
    !Number.isFinite(output.columns) ||
    output.columns <= W ||
    !(output.rows >= H / 2) ||
    output.getColorDepth?.(env) === 1 ||
    !input.setRawMode ||
    input.readableLength
  )
    return;
  const left = 1 + Math.floor((output.columns - W) / 2),
    top = 1 + Math.floor((output.rows - H / 2) / 2);
  const raw = !!input.isRaw;
  return new Promise((resolve) => {
    let timer,
      previous,
      done = false,
      entered = false;
    const start = performance.now();
    function end() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      input.off('readable', end);
      output.off('resize', end);
      process.off('exit', end);
      try {
        if (!raw && input.isRaw) input.setRawMode(false);
      } finally {
        if (entered && !output.destroyed) output.write(restoreScreen);
        resolve();
      }
    }
    function draw() {
      if (done) return;
      const elapsed = performance.now() - start;
      if (elapsed >= 1750 || output.destroyed || output.writableNeedDrain) {
        end();
        return;
      }
      const grid = frame(elapsed),
        data = render(grid, previous, left, top);
      previous = grid;
      if (data) output.write(data);
      if (!done) timer = setTimeout(draw, 40);
    }
    try {
      if (!raw) input.setRawMode(true);
      input.once('readable', end);
      output.once('resize', end);
      process.once('exit', end);
      entered = true;
      output.write(ESC + '?1049h' + ESC + '?25l' + ESC + '2J');
      draw();
    } catch {
      end();
    }
  });
}
