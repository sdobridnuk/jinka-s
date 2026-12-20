import { writeFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';

const files = {
  api: ['api.mjs', `import { createServer } from 'node:http';
import { normalizeTitle } from './validation.mjs';

export const tasksServer = () => {
  const tasks = [];
  return createServer(async (req, res) => {
    const send = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (req.method === 'GET' && req.url === '/health') return send(200, { status: 'ok' });
    if (req.method === 'GET' && req.url === '/tasks') return send(200, tasks);
    if (req.method !== 'POST' || req.url !== '/tasks') return send(404, { error: 'Not found' });
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (Buffer.byteLength(body) > 4096) return send(413, { error: 'Request too large' });
      }
      const title = normalizeTitle(JSON.parse(body)?.title);
      if (!title) return send(400, { error: 'A title is required' });
      const task = { id: tasks.length + 1, title };
      tasks.push(task);
      return send(201, task);
    } catch {
      return send(400, { error: 'Invalid JSON' });
    }
  });
};
`],
  validation: ['validation.mjs', `export const normalizeTitle = (value) => {
  if (typeof value !== 'string') return null;
  const title = value.trim();
  return title.length && title.length <= 80 ? title : null;
};
`],
  tests: ['api.test.mjs', `import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { tasksServer } from './api.mjs';

test('local tasks API accepts valid input and rejects invalid input', async () => {
  const server = tasksServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  try {
    const call = (title) => fetch(url + '/tasks', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title })
    });
    assert.deepEqual(await (await fetch(url + '/health')).json(), { status: 'ok' });
    assert.equal((await call('   ')).status, 400);
    const created = await call('  Present Jinka  ');
    assert.equal(created.status, 201);
    assert.deepEqual(await created.json(), { id: 1, title: 'Present Jinka' });
    assert.equal((await (await fetch(url + '/tasks')).json()).length, 1);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
`],
  docs: ['README.md', `# Tasks API
In-memory local demo. Run \`node --test\` to exercise the API on a temporary loopback port.

- GET /health returns HTTP 200.
- GET /tasks lists tasks.
- POST /tasks creates a task with a nonempty title up to 80 characters and returns HTTP 201.
- Invalid input returns HTTP 400.
`]
};

let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const task = JSON.parse(prompt.split('\n')[1]);
const [file, content] = files[task.TaskID] ?? [];
if (!file) throw new Error('Unknown demo task');
const emit = (item, type) => console.log(JSON.stringify({ type, item }));
emit({ type: 'agent_message', text: 'Local fixture started ' + task.TaskID }, 'item.completed');
await wait({ api: 14500, validation: 10500, tests: 20500, docs: 17500 }[task.TaskID]);
await writeFile(file, content, { flag: 'wx' });
emit({ type: 'file_change', changes: [{ path: file, kind: 'add' }] }, 'item.completed');
emit({ type: 'agent_message', text: JSON.stringify({ summary: 'Created ' + file, link: file }) }, 'item.completed');
