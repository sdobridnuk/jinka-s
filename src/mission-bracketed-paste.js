// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

const begin = '\x1b[200~'; const end = '\x1b[201~';
export const createBracketedPasteParser = () => {
  const decoder = new TextDecoder();
  let active = false; let prefix = ''; let content = '';
  return { feed(chunk) {
    const text = decoder.decode(chunk, { stream: true });
    if (!active) {
      const combined = prefix + text; const start = combined.indexOf(begin);
      if (start < 0) {
        if (begin.startsWith(combined) && combined.length >= 3) { prefix = combined; return { consumed: true }; }
        prefix = ''; return { consumed: false };
      }
      active = true; prefix = ''; content = combined.slice(start + begin.length);
    } else content += text;
    const stop = content.indexOf(end);
    if (stop < 0) return { consumed: true };
    const pasted = content.slice(0, stop);
    content = ''; active = false;
    decoder.decode();
    return { consumed: true, paste: pasted };
  } };
};

// Ordered stream for Mission Editor V2. Keep framing prefixes even when the
// terminal splits an escape sequence or UTF-8 scalar across SSH packets.
export function missionInputStream() {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let buffer = '', paste = null;
  const parse = chunk => {
    buffer += decoder.decode(chunk, { stream: true });
    const events = [];
    while (buffer) {
      if (paste !== null) {
        const at = buffer.indexOf(end);
        if (at < 0) {
          let keep = Math.min(end.length - 1, buffer.length);
          while (keep && !end.startsWith(buffer.slice(-keep))) keep--;
          paste.push(buffer.slice(0, buffer.length - keep));
          buffer = buffer.slice(buffer.length - keep);
          break;
        }
        paste.push(buffer.slice(0, at));
        events.push({ paste: paste.join('') });
        paste = null;
        buffer = buffer.slice(at + end.length);
      } else if (buffer.startsWith(begin)) {
        buffer = buffer.slice(begin.length);
        paste = [];
      } else if (buffer[0] === '\x1b') {
        if (begin.startsWith(buffer) || /^\x1b\[[0-9;<?]*$/.test(buffer)) break;
        const key = /^\x1b\[[0-9;<?]*[A-Za-z~]/.exec(buffer)?.[0] ?? buffer.slice(0, 2);
        events.push({ key });
        buffer = buffer.slice(key.length);
      } else {
        const key = /^[^\x00-\x1f\x7f-\x9f]+/.exec(buffer)?.[0] ?? buffer[0];
        events.push({ key });
        buffer = buffer.slice(key.length);
      }
    }
    return events;
  };
  parse.pendingEscape = () => buffer === '\x1b' && paste === null;
  parse.flushEscape = () => {
    if (!parse.pendingEscape()) return [];
    buffer = '';
    return [{ key: '\x1b' }];
  };
  return parse;
}
