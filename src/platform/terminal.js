// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

export const WIDTH_BREAKPOINTS = Object.freeze([80, 100, 120, 160]);

export const widthClass = (columns) => {
  const width = Number.isFinite(columns) ? Math.max(0, columns) : 80;
  for (let index = WIDTH_BREAKPOINTS.length - 1; index >= 0; index -= 1) {
    if (width >= WIDTH_BREAKPOINTS[index]) return WIDTH_BREAKPOINTS[index];
  }
  return 0;
};

export const terminalCapabilities = ({ stream = process.stdout, env = process.env } = {}) => {
  const columns = Number.isFinite(stream?.columns) ? stream.columns : 80;
  const term = env.TERM ?? '';
  const interactive = Boolean(stream?.isTTY);
  return Object.freeze({
    interactive,
    columns,
    rows: Number.isFinite(stream?.rows) ? stream.rows : 24,
    widthClass: widthClass(columns),
    ansi: interactive && term !== 'dumb' && !Object.hasOwnProperty.call(env, 'NO_COLOR'),
    unicode: term !== 'dumb',
    bracketedPaste: interactive && term !== 'dumb',
    keyboard: interactive
  });
};
