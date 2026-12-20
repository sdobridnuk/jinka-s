// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

const formatters = new Map();
const unknown = '??.??.???? ??:??:??.???';
const instant = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d+))?(Z|[+-]\d\d:?\d\d)$/iu;

export const activityTimestamp = (value, timeZone) => {
  const match = typeof value === 'string' && instant.exec(value);
  if (!match) return unknown;
  const [, year, month, day, hour, minute, second, fraction] = match;
  const date = new Date(value);
  const calendar = new Date(year + '-' + month + '-' + day + 'T00:00:00Z');
  if (!Number.isFinite(date.getTime()) || calendar.getUTCDate() !== Number(day) ||
      Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return unknown;
  if (!formatters.has(timeZone)) formatters.set(timeZone, new Intl.DateTimeFormat('en-GB', {
    timeZone, hourCycle: 'h23', numberingSystem: 'latn', calendar: 'gregory', day: '2-digit', month: '2-digit',
    year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit'
  }));
  const p = Object.fromEntries(formatters.get(timeZone).formatToParts(date).map(({type, value: part}) => [type, part]));
  return p.day + '.' + p.month + '.' + p.year.padStart(4, '0') + ' ' + p.hour + ':' + p.minute + ':' + p.second +
    '.' + (fraction ?? '').slice(0, 3).padEnd(3, '0');
};

export const eventSourceTimestamp = event => event.SourceTimestamp ??
  (event.Provenance === 'stdout' ? event.Payload?.timestamp ?? event.Payload?.Timestamp : undefined);

export const eventActivityTime = (event, timeZone) => activityTimestamp(eventSourceTimestamp(event) ?? event.Timestamp, timeZone);
