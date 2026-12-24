import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { FeedbackStore } from './feedback_store.mjs';
import { readAudience, sendAudience, signToken } from './feedback_tokens.mjs';
import { createFeedbackServer } from './server.mjs';

const keysByApp = new Map([
  ['workouts', Buffer.from('workouts secret')],
  ['workbench', Buffer.from('workbench secret')],
]);
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('pixels'),
]);
let root;
let server;
let baseUrl;

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'app_feedback_'));
  server = createFeedbackServer({ store: new FeedbackStore(root), keysByApp, readerApp: 'workbench' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(async () => {
  await rm(root, { recursive: true });
  await mkdir(root);
});
after(async () => {
  server.close();
  await rm(root, { recursive: true });
});

const tokenFor = (app, audience, lifetimeSeconds) =>
  signToken({ key: keysByApp.get(app), audience, lifetimeSeconds });

const call = (method, path, { token = tokenFor('workbench', readAudience), body } = {}) =>
  fetch(baseUrl + path, {
    method,
    headers: { Authorization: `Bearer ${token}` },
    body: body && JSON.stringify(body),
  });

const send = (id, body = {}, token = tokenFor('workouts', sendAudience)) =>
  call('PUT', `/feedback/${id}`, {
    token,
    body: { message: 'Rest timer covers the set list', sentAt: '2026-12-24T18:00:00Z', platform: 'ios', ...body },
  });

const listed = async (query = '') => (await (await call('GET', `/feedback${query}`)).json()).feedback;

test('feedback reads back under the app that signed it, screenshot intact', async () => {
  const id = randomUUID();
  assert.equal((await send(id, { screenshotPngBase64: png.toString('base64'), app: 'books' })).status, 200);

  const [feedback] = await listed();
  assert.equal(feedback.app, 'workouts');
  assert.equal(feedback.message, 'Rest timer covers the set list');
  assert.equal(feedback.hasScreenshot, true);
  const screenshot = await call('GET', `/feedback/${id}/screenshot`);
  assert.deepEqual(Buffer.from(await screenshot.arrayBuffer()), png);
});

test('sending the same feedback again changes nothing, even once resolved', async () => {
  const id = randomUUID();
  await send(id);
  await call('POST', `/feedback/${id}/resolve`, { body: { resolution: 'Moved the timer' } });

  assert.equal((await send(id, { message: 'other' })).status, 200);

  assert.deepEqual(await listed(), []);
  const [resolved] = await listed('?status=resolved');
  assert.equal(resolved.message, 'Rest timer covers the set list');
  assert.equal(resolved.resolution, 'Moved the timer');
});

test('started feedback stays open until resolved, and cannot be started after', async () => {
  const id = randomUUID();
  await send(id);
  assert.equal((await listed())[0].startedAt, undefined);

  assert.equal((await call('POST', `/feedback/${id}/start`)).status, 200);
  const [started] = await listed();
  assert.ok(Math.abs(Date.now() - Date.parse(started.startedAt)) < 60_000);
  assert.equal(started.message, 'Rest timer covers the set list');

  await call('POST', `/feedback/${id}/resolve`, { body: { resolution: 'Moved the timer' } });
  const [resolved] = await listed('?status=resolved');
  assert.equal(resolved.startedAt, started.startedAt);
  assert.equal((await call('POST', `/feedback/${id}/start`)).status, 409);
  assert.equal((await call('POST', `/feedback/${randomUUID()}/start`)).status, 404);
  const appToken = tokenFor('workouts', sendAudience);
  assert.equal((await call('POST', `/feedback/${id}/start`, { token: appToken })).status, 401);
});

test('lists oldest first and filters by app', async () => {
  await send(randomUUID(), { message: 'second', sentAt: '2026-12-24T19:00:00+01:00' });
  await send(randomUUID(), { message: 'first', sentAt: '2026-12-24T17:00:00Z' });
  await send(randomUUID(), { message: 'mine' }, tokenFor('workbench', sendAudience));

  assert.deepEqual((await listed('?app=workouts')).map((item) => item.message), ['first', 'second']);
  assert.equal((await listed()).length, 3);
});

test('an app key can send but not read; other tokens can do neither', async () => {
  const id = randomUUID();
  const powerSyncToken = tokenFor('workouts', 'powersync');
  const expired = tokenFor('workouts', sendAudience, -1);
  const stranger = signToken({ key: Buffer.from('guess'), audience: sendAudience });
  for (const token of [powerSyncToken, expired, stranger, '', 'a.b.c']) {
    assert.equal((await send(id, {}, token)).status, 401);
  }
  assert.equal((await call('GET', '/feedback', { token: tokenFor('workouts', sendAudience) })).status, 401);
  assert.equal((await call('GET', '/feedback', { token: tokenFor('workouts', readAudience) })).status, 403);
  assert.deepEqual(await listed(), []);
});

test('refuses what is not feedback', async () => {
  assert.equal((await send(randomUUID(), { message: '  ' })).status, 400);
  assert.equal((await send(randomUUID(), { sentAt: 'yesterday' })).status, 400);
  assert.equal((await send(randomUUID(), { screenshotPngBase64: 'aGVsbG8=' })).status, 400);
  assert.equal((await send('..%2f..%2fetc')).status, 404);
  assert.equal((await send(randomUUID(), { screenshotPngBase64: 'A'.repeat(21 * 1024 * 1024) })
    .catch(() => ({ status: 413 }))).status, 413);
  assert.equal((await call('GET', `/feedback/${randomUUID()}`)).status, 404);
  assert.deepEqual(await listed(), []);
});
