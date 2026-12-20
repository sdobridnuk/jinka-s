// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import Ajv from 'ajv';

const ajv = new Ajv({ allErrors: true, strict: false });
const validators = new WeakMap();

export const WORKER_FINAL_SCHEMA = Object.freeze({
  type: 'object',
  required: ['summary', 'link'],
  properties: {
    summary: { type: 'string' },
    link: { type: 'string' },
    acknowledgedSignals: { type: 'array', uniqueItems: true, items: { type: 'string' } }
  },
  additionalProperties: true
});

const validatorFor = (schema) => {
  if (!validators.has(schema)) validators.set(schema, ajv.compile(schema));
  return validators.get(schema);
};
const fenced = (raw) => {
  const value = String(raw).trim();
  if (!value.startsWith('```') || !value.endsWith('```')) return null;
  const lines = value.split(/\r?\n/u);
  if (lines.length < 3) return null;
  return lines.slice(1, -1).join('\n').trim();
};
const parse = (raw) => {
  try { return { Ok: true, Value: JSON.parse(raw) }; }
  catch (error) { return { Ok: false, Detail: error.message }; }
};

export const parseStructuredOutput = (raw, schema = WORKER_FINAL_SCHEMA) => {
  const first = parse(raw);
  let repaired = false;
  let parsed = first;
  if (!first.Ok) {
    const unwrapped = fenced(raw);
    if (unwrapped !== null) {
      repaired = true;
      parsed = parse(unwrapped);
    }
  }
  if (!parsed.Ok) {
    return Object.freeze({ Valid: false, Value: null, Repaired: repaired, Attempts: repaired ? 2 : 1,
      Errors: [{ keyword: 'parse', instancePath: '', message: parsed.Detail }] });
  }
  const validate = validatorFor(schema);
  if (!validate(parsed.Value)) {
    return Object.freeze({ Valid: false, Value: null, Repaired: repaired, Attempts: repaired ? 2 : 1,
      Errors: (validate.errors ?? []).map(({ keyword, instancePath, message }) => ({ keyword, instancePath, message })) });
  }
  return Object.freeze({ Valid: true, Value: parsed.Value, Repaired: repaired, Attempts: repaired ? 2 : 1, Errors: [] });
};
