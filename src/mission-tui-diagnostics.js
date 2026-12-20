// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { mkdirSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const countListeners = (emitter, event) => {
  if (typeof emitter?.listenerCount === 'function') return emitter.listenerCount(event);
  if (typeof emitter?.listeners === 'function') return emitter.listeners(event).length;
  const handlers = emitter?._events?.[event];
  return Array.isArray(handlers) ? handlers.length : handlers ? 1 : 0;
};

export const createTuiDiagnostics = (input, screen, widgets, state, file =
  join('runtime', 'diagnostics', 'tui-focus-keyboard.jsonl')) => {
  if (process.env.JINKA_TUI_DEBUG !== '1') return { event: () => {}, close: () => {},
    trackEditor: () => {} };
  mkdirSync(dirname(file), { recursive: true });
  let rawSequence = 0; let current = null;
  const write = (record) => appendFileSync(file, JSON.stringify({ time: new Date().toISOString(),
    ...record }) + '\n');
  const nameOf = (widget) => Object.entries(widgets).find(([, value]) => value === widget)?.[0] ?? null;
  const raw = (chunk) => { current = ++rawSequence; const sequence = current;
    setImmediate(() => { if (current === sequence) current = null; });
    const bytes = Buffer.from(chunk);
    const controlOnly = bytes.length === 1 && bytes[0] < 0x20 ||
      new RegExp(`^${String.fromCharCode(27)}(?:\\[[0-9;?]*[A-Za-z~]|O[A-Za-z])$`).test(bytes.toString('latin1'));
    write({ type: 'raw', RawEventSequence: current,
    hex: controlOnly ? bytes.toString('hex') : '[redacted printable input]', logicalFocus: state.focus(),
    actualFocus: nameOf(screen.focused), modal: state.modal(), autocomplete: state.autocomplete(),
    inputDataListeners: countListeners(input, 'data'),
    screenKeypressListeners: countListeners(screen, 'keypress'),
    widgetKeypressListeners: Object.fromEntries(Object.entries(widgets).map(([name, widget]) =>
      [name, countListeners(widget, 'keypress')])) }); };
  input.prependListener('data', raw);
  const restorers = [];
  for (const [name, widget] of Object.entries(widgets)) {
    if (typeof widget.setItems === 'function') for (const method of ['setItems', 'select']) {
      const original = widget[method];
      widget[method] = function(...args) { const before = this.selected;
        const result = original.apply(this, args);
        write({ type: 'mutation', RawEventSequence: current, widget: name, action: method,
          previousSelection: before, newSelection: this.selected,
          stack: new Error().stack?.split('\n').slice(2, 7) }); return result; };
      restorers.push(() => { widget[method] = original; });
    }
  }
  return { currentSequence: () => current,
    trackEditor: (editor) => { for (const method of ['set', 'position', 'insert', 'backspace', 'delete',
      'move', 'word', 'home', 'end', 'vertical', 'page', 'previous', 'next', 'submit']) {
      const original = editor[method]; editor[method] = function(...args) {
        const before = this.cursor; const result = original.apply(this, args);
        if (before !== this.cursor) write({ type: 'mutation', RawEventSequence: current,
          widget: 'editor', action: method, previousCursor: before, newCursor: this.cursor,
          stack: new Error().stack?.split('\n').slice(2, 7) });
        return result;
      }; restorers.push(() => { editor[method] = original; });
    } },
    mouse: (event, capturedPanel) => write({ type: 'mouse', RawEventSequence: current, protocol: event.type,
      action: event.action, button: event.button, x: event.x, y: event.y, capturedPanel, focus: state.focus() }),
    event: (rawEventSequence, character, key, before, after) => write({ type: 'keypress',
    RawEventSequence: rawEventSequence, keyName: !key.ctrl && !key.meta && typeof key.name === 'string' && key.name.length === 1 ? '[printable]' : key.name ?? null,
    character: character ? '[printable]' : null, ctrl: !!key.ctrl, shift: !!key.shift,
    meta: !!key.meta, logicalFocus: state.focus(), actualFocus: nameOf(screen.focused),
    modal: state.modal(), autocomplete: state.autocomplete(), previous: before, next: after }),
  close: () => { input.removeListener('data', raw); restorers.forEach((restore) => restore()); } };
};
