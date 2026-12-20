// SPDX-FileCopyrightText: Copyright (c) 2026 Jinka contributors
// SPDX-License-Identifier: MIT

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';

const final = (texts) => {
  for (const text of [...texts].reverse()) {
    const trimmed = text.trim();
    const fenced = trimmed.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
    try {
      const value = JSON.parse(fenced ? fenced[1] : trimmed);
      if (typeof value?.summary === 'string' && typeof value?.link === 'string') return value;
    } catch { continue; }
  }
  return undefined;
};

export const prompted = (agent, makeArgs, extract, model, lines) => Object.freeze({
  lines,
  command: (args) => agent.command(makeArgs('<prompt>', '<working-directory>', args)),
  start: (args, signal, dir) => {
    const child = new EventEmitter();
    child.spawnfile = agent.command([]);
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    let prompt = '';
    child.stdin.on('data', (chunk) => { prompt += chunk.toString('utf8'); });
    child.stdin.on('end', async () => {
      await Promise.resolve();
      if (signal.aborted) { child.stdout.end(); child.stderr.end(); child.emit('close', 1); return; }
      child.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', model })}\n`);
      let actual;
      try { actual = agent.start(makeArgs(prompt, dir, args), signal, dir); }
      catch (error) { child.emit('error', error); child.stdout.end(); child.stderr.end(); child.emit('close', 1); return; }
      actual.stdin.end();
      const texts = [];
      actual.stdout.pipe(child.stdout, { end: false });
      actual.stderr.pipe(child.stderr, { end: false });
      createInterface({ input: actual.stdout }).on('line', (line) => {
        const text = extract(line);
        if (text !== '') texts.push(text);
      });
      actual.on('error', (error) => child.emit('error', error));
      actual.on('close', (code) => {
        if (code === 0) {
          const answer = final(texts);
          if (answer) child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(answer) } })}\n`);
          else { child.stderr.write('CLI agent returned no JSON summary/link\n'); code = 1; }
        }
        child.stdout.end(); child.stderr.end(); child.emit('close', code ?? 1);
      });
    });
    return child;
  }
});
