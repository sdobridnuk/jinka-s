// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { stripVTControlCharacters } from 'node:util';
import blessed from 'neo-blessed';
import { graphemes, graphemeWidth } from './mission-editor-layout.js';

export const semanticColors = Object.freeze({
  running: '#66aaff', testing: '#44dce3', label: '#a7b0bf', identifier: '#c9a7ff', success: '#84df9b', warning: '#f2cf68', error: '#ff8288',
  value: '#e5eaf1', bright: '#f4f7fc', muted: '#929cad', path: '#c3ccd9', focus: '#00e5ff', separator: '#748298',
  background: '#101722', header: '#182438', modal: '#192537', selection: '#27445d', border: '#4d617d'
});

const statuses = Object.fromEntries(Object.entries({
  success: ['READY', 'ONLINE', 'ON', 'CONNECTED', 'AVAILABLE', 'SUCCESS', 'PASS', 'PASSED', 'VERIFIED',
    'RATED', 'CONFIRMED', 'COMPLETED', 'ENABLED'],
  running: ['ACTIVE','RUNNING','WORKING'], testing: ['TESTING'],
  warning: ['PROVISIONAL', 'UNRATED', 'UNKNOWN', '?', 'NOT CONFIGURED', 'NOT_CONFIGURED', 'UNBENCHMARKED',
    'ATTENTION', 'DEGRADED', 'QUEUED', 'WAITING', 'PAUSED', 'PAUSING', 'INTERRUPTED', 'RECOVERY_REQUIRED',
    'UNVERIFIED', 'STALE', 'CANCELLED', 'WAITING_FOR_AGENT'],
  error: ['FAILED', 'FAIL', 'BLOCKED', 'ERROR', 'DISCONNECTED', 'OFFLINE', 'OFF', 'UNAVAILABLE', 'STUCK',
    'TIMEOUT', 'TIMED_OUT', 'LOOP_DETECTED', 'MERGE_CONFLICT', 'EXHAUSTED']
}).flatMap(([role, values]) => values.map((value) => [value, role])));

export const statusRole = (value) => statuses[String(value).trim().toUpperCase()] ?? 'value';
export const textPart = (text, role = 'value') => ({ text: stripVTControlCharacters(String(text ?? '')).replace(/\p{Cc}/gu, (character) =>
  character === '\n' || character === '\t' ? character : ' '), role });
export const statePart = (text, state = text) => textPart(text, statusRole(state));
export const separatorPart = (text = ' | ') => textPart(text, 'separator');
export const fieldParts = (label, value, divider = ' ') =>
  [textPart(label, 'label'), separatorPart(divider), ...[value].flat().map((item) =>
    typeof item === 'object' && item !== null ? item : textPart(item))];
export const plainText = (parts) => parts.map(({ text }) => text).join('');
export const textWidth = (value) => /^[\x20-\x7e]*$/.test(value) ? value.length :
  graphemes(value).reduce((n, { segment }) => n + graphemeWidth(segment), 0);

export const clipParts = (parts, width, fromEnd = false) => {
  if (textWidth(plainText(parts)) <= width) return parts;
  if (width <= 0) return [];
  let remaining = width - 1;
  const result = [];
  const ordered = fromEnd ? [...parts].reverse() : parts;
  for (const { text, role } of ordered) {
    const units = graphemes(text).map(({ segment }) => segment);
    if (fromEnd) units.reverse();
    const kept = [];
    for (const unit of units) {
      const size = graphemeWidth(unit);
      if (size > remaining) break;
      remaining -= size;
      kept.push(unit);
    }
    if (kept.length) result.push(textPart((fromEnd ? kept.reverse() : kept).join(''), role));
    if (kept.length < units.length) break;
  }
  return fromEnd ? [separatorPart('…'), ...result.reverse()] : [...result, separatorPart('…')];
};

export const clipMiddleParts = (parts, width) => {
  if (textWidth(plainText(parts)) <= width || width <= 1) return clipParts(parts, width);
  const tail = Math.ceil((width - 1) * 0.6);
  return [...clipParts(parts, width - tail), ...clipParts(parts, tail + 1, true).slice(1)];
};

export const renderParts = (parts, enabled = true) => parts.map(({ text, role }) => {
  const escaped = blessed.escape(text);
  return enabled && escaped && role !== 'value' ? `{${semanticColors[role]}-fg}${escaped}{/${semanticColors[role]}-fg}` : escaped;
}).join('');

export const createWidgetStyle = (role = 'panel', focused = false, enabled = true) => {
  const color = (name) => enabled ? semanticColors[name] : 'default';
  const modal = ['modal', 'palette', 'autocomplete'].includes(role);
  const background = color(role === 'header' ? 'header' : modal ? 'modal' : 'background');
  const border = color(focused ? 'focus' : 'border');
  return {
    fg: color('value'),
    bg: background,
    border: { fg: border, bold: focused && !enabled },
    label: { fg: color(focused ? 'focus' : 'label'), bold: focused },
    selected: { fg: color('value'), bg: color('selection'), bold: true, inverse: !enabled },
    item: { fg: color('value'), bg: background },
    focus: {},
    scrollbar: { fg: color('focus'), bg: background }
  };
};
