// Calls the running app like a browser does. It deletes what it has made.
//
//   docker compose run --rm test
//   BASE_URL=http://YOUR-LOAD-BALANCER npm test

const { test, before } = require('node:test');
const assert = require('node:assert/strict');

const BASE = (process.env.BASE_URL || 'http://localhost:8080').replace(/\/$/, '');

async function call(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
  return { status: res.status, body: await res.json() };
}

// A date some days from now, in the time zone that the app uses by default.
function inDays(n) {
  return new Date(Date.now() + 5.5 * 3600000 + n * 86400000).toISOString().slice(0, 10);
}

async function withTask(fields, work) {
  const made = await call('POST', '/api/tasks', { title: 'Test task', dueDate: inDays(1), ...fields });
  assert.equal(made.status, 201);
  try {
    await work(made.body);
  } finally {
    await call('DELETE', `/api/tasks/${made.body.id}`);
  }
}

// The database may need a few seconds after the start.
before(async () => {
  for (let i = 0; i < 30; i++) {
    const res = await fetch(BASE + '/api/tasks').catch(() => null);
    if (res?.ok) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`${BASE}/api/tasks does not answer`);
});

test('nginx answers the health check', async () => {
  const res = await fetch(BASE + '/healthz');
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'ok\n');
});

test('the page is there', async () => {
  const res = await fetch(BASE + '/');
  assert.equal(res.status, 200);
  assert.match(await res.text(), /My To-Do List/);
});

test('a new task is pending, and it is in the list', async () => {
  await withTask({ title: '  Buy rice  ', description: 'Five kilos' }, async (task) => {
    assert.equal(task.title, 'Buy rice');
    assert.equal(task.status, 'pending');
    const { body } = await call('GET', '/api/tasks');
    assert.ok(body.some((t) => t.id === task.id));
  });
});

test('the days are counted from today', async () => {
  await withTask({ dueDate: inDays(0) }, async (t) => {
    assert.deepEqual([t.daysLeft, t.isDueSoon, t.isOverdue], [0, true, false]);
  });
  await withTask({ dueDate: inDays(-2) }, async (t) => {
    assert.deepEqual([t.daysLeft, t.isDueSoon, t.isOverdue], [-2, false, true]);
  });
  await withTask({ dueDate: inDays(10) }, async (t) => {
    assert.deepEqual([t.daysLeft, t.isDueSoon, t.isOverdue], [10, false, false]);
  });
});

test('an edit changes only the given fields', async () => {
  await withTask({ description: 'stays' }, async (task) => {
    const { status, body } = await call('PUT', `/api/tasks/${task.id}`, { title: 'New title' });
    assert.equal(status, 200);
    assert.deepEqual([body.title, body.description, body.dueDate], ['New title', 'stays', task.dueDate]);
  });
});

test('the checkbox works in both directions, and so do the filters', async () => {
  await withTask({}, async (task) => {
    const url = `/api/tasks/${task.id}/toggle`;
    assert.equal((await call('PATCH', url)).body.status, 'completed');
    const done = (await call('GET', '/api/tasks?status=completed')).body;
    const open = (await call('GET', '/api/tasks?status=pending')).body;
    assert.ok(done.some((t) => t.id === task.id));
    assert.ok(!open.some((t) => t.id === task.id));
    assert.equal((await call('PATCH', url)).body.status, 'pending');
  });
});

test('wrong input is refused with 400', async () => {
  const good = { title: 'Test task', dueDate: inDays(1) };
  const bad = [
    { ...good, title: '   ' },
    { ...good, title: 'x'.repeat(121) },
    { dueDate: good.dueDate },
    { title: good.title },
    { ...good, dueDate: '2026-02-31' },
    { ...good, dueDate: '31-12-2026' },
    { ...good, status: 'perhaps' },
    '{ this is not JSON'
  ];
  for (const body of bad) {
    const res = await call('POST', '/api/tasks', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.ok(res.body.error);
  }
});

test('a task that is not there gives 404, and nothing is created', async () => {
  const url = '/api/tasks/no-such-task';
  assert.equal((await call('GET', url)).status, 404);
  assert.equal((await call('PUT', url, { title: 'Ghost' })).status, 404);
  assert.equal((await call('PATCH', url + '/toggle')).status, 404);
  assert.equal((await call('DELETE', url)).status, 404);
  assert.ok(!(await call('GET', '/api/tasks')).body.some((t) => t.id === 'no-such-task'));
});
