import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { feedbackClient } from './feedback_client.mjs';
import { FeedbackStore } from './feedback_store.mjs';
import { QuestionBoard } from './question_board.mjs';
import { createFeedbackServer } from './server.mjs';
import { feedbackSessionSettings, startNextSession as startNextSessionOf, stuckStep, unapprovedMcpServers } from './start_sessions.mjs';

/** Its sessions are at work unless a test says otherwise. */
const startNextSession = (options) => startNextSessionOf({ sessionOf: async () => ({ id: 'abc', state: 'working' }), ...options });

const password = 'long shared password';
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('pixels'),
]);
let root;
let server;
let baseUrl;

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'app_feedback_'));
  server = createFeedbackServer({ store: new FeedbackStore(root), password });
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

const call = (method, path, { authorization = `Bearer ${password}`, body } = {}) =>
  fetch(baseUrl + path, {
    method,
    headers: { Authorization: authorization },
    body: body && JSON.stringify(body),
  });

const send = (id, body = {}, authorization) =>
  call('PUT', `/feedback/${id}`, {
    authorization,
    body: { app: 'workouts', message: 'Rest timer covers the set list', sentAt: '2026-12-24T18:00:00Z', platform: 'ios', ...body },
  });

const listed = async (query = '') => (await (await call('GET', `/feedback${query}`)).json()).feedback;

test('feedback reads back under the app that sent it, screenshot intact', async () => {
  const id = randomUUID();
  assert.equal((await send(id, { screenshotPngBase64: png.toString('base64') })).status, 200);

  const [feedback] = await listed();
  assert.equal(feedback.app, 'workouts');
  assert.equal(feedback.message, 'Rest timer covers the set list');
  assert.equal(feedback.hasScreenshot, true);
  const screenshot = await call('GET', `/feedback/${id}/screenshot`);
  assert.deepEqual(Buffer.from(await screenshot.arrayBuffer()), png);
});

test('marked-up feedback keeps the clean picture, the marked one and the marks apart', async () => {
  const id = randomUUID();
  const marked = Buffer.concat([png, Buffer.from('marks')]);
  const screenshotMarkup = { imageWidth: 10, imageHeight: 10, marks: [{ number: 1, kind: 'point', x: 1, y: 2, note: 'here' }] };
  const sent = await send(id, {
    screenshotPngBase64: png.toString('base64'),
    markedScreenshotPngBase64: marked.toString('base64'),
    screenshotMarkup,
  });
  assert.equal(sent.status, 200);

  const [feedback] = await listed();
  assert.deepEqual(feedback.screenshotMarkup, screenshotMarkup);
  assert.equal(feedback.hasMarkedScreenshot, true);
  for (const [route, picture] of [['screenshot', png], ['marked-screenshot', marked]]) {
    const served = await call('GET', `/feedback/${id}/${route}`);
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), picture, route);
  }
  assert.equal((await call('GET', `/feedback/${id}/marked-screenshot`, { authorization: '' })).status, 401);
  assert.equal((await send(randomUUID(), { screenshotMarkup })).status, 400);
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
});

test('progress keeps the stage and note it is not told again, and never undoes a resolve', async () => {
  const id = randomUUID();
  await send(id);
  const report = (body) => call('POST', `/feedback/${id}/progress`, { body });
  await report({ stage: 'fixing', step: 'Editing a.dart', note: 'Found it' });
  await report({ step: 'Reading b.dart' });
  const { progress } = await (await call('GET', `/feedback/${id}`)).json();
  assert.deepEqual([progress.stage, progress.step, progress.note], ['fixing', 'Reading b.dart', 'Found it']);
  assert.equal((await report({ stage: 'napping', step: 's' })).status, 400);
  await Promise.all([call('POST', `/feedback/${id}/resolve`, { body: { resolution: 'done' } }), report({ step: 'late' })]);
  assert.ok((await (await call('GET', `/feedback/${id}`)).json()).resolvedAt);
});

test('a resolve says what was done, and keeps the pictures of the fix', async () => {
  const id = randomUUID();
  await send(id);
  const resolve = (body) => call('POST', `/feedback/${id}/resolve`, { body });
  for (const body of [{}, { resolution: '  ' }, { note: 'Moved the timer' }]) {
    assert.equal((await resolve(body)).status, 400);
  }
  assert.equal((await listed()).length, 1);

  const fixed = Buffer.concat([png, Buffer.from('fixed')]);
  const resolved = await (await resolve({ resolution: 'Moved the timer', afterScreenshotPngBase64: fixed.toString('base64') })).json();
  assert.equal(resolved.hasAfterScreenshot, true);
  assert.equal(resolved.hasBeforeScreenshot, undefined);
  const served = await call('GET', `/feedback/${id}/after-screenshot`);
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), fixed);
  assert.equal((await call('GET', `/feedback/${id}/before-screenshot`)).status, 404);
  assert.equal((await call('GET', `/feedback/${id}/after-screenshot`, { authorization: '' })).status, 401);

  const reworded = await (await resolve({ resolution: 'Moved the timer under the list' })).json();
  assert.equal(reworded.resolvedAt, resolved.resolvedAt);
  assert.equal(reworded.hasAfterScreenshot, true);

  for (const changeSummary of ['  ', 'x'.repeat(91), 7]) {
    assert.equal((await resolve({ resolution: 'Moved it', changeSummary })).status, 400);
  }
  const summarized = await (await resolve({ resolution: 'Moved it', changeSummary: ' Moved the timer. ' })).json();
  assert.equal(summarized.changeSummary, 'Moved the timer.');
  assert.equal((await (await resolve({ resolution: 'Moved it again' })).json()).changeSummary, undefined);
});

test('lists oldest first and filters by app', async () => {
  await send(randomUUID(), { message: 'second', sentAt: '2026-12-24T19:00:00+01:00' });
  await send(randomUUID(), { message: 'first', sentAt: '2026-12-24T17:00:00Z' });
  await send(randomUUID(), { app: 'workbench', message: 'mine' });

  assert.deepEqual((await listed('?app=workouts')).map((item) => item.message), ['first', 'second']);
  assert.equal((await listed()).length, 3);
});

test('nothing but health answers without the password', async () => {
  const id = randomUUID();
  await send(id);
  for (const authorization of ['', 'Bearer ', 'Bearer guess', password, `Bearer ${password}x`]) {
    assert.equal((await send(randomUUID(), {}, authorization)).status, 401);
    for (const [method, path] of [
      ['GET', '/feedback'],
      ['GET', `/feedback/${id}`],
      ['GET', `/feedback/${id}/screenshot`],
      ['POST', `/feedback/${id}/start`],
      ['POST', `/feedback/${id}/resolve`],
    ]) {
      assert.equal((await call(method, path, { authorization })).status, 401, `${method} ${path}`);
    }
  }
  const [untouched, ...others] = await listed();
  assert.equal(untouched.startedAt, undefined);
  assert.deepEqual(others, []);
  assert.equal((await call('GET', '/health', { authorization: '' })).status, 200);
});

test('refuses what is not feedback', async () => {
  assert.equal((await send(randomUUID(), { app: ' ' })).status, 400);
  assert.equal((await send(randomUUID(), { message: '  ' })).status, 400);
  assert.equal((await send(randomUUID(), { sentAt: 'yesterday' })).status, 400);
  assert.equal((await send(randomUUID(), { screenshotPngBase64: 'aGVsbG8=' })).status, 400);
  assert.equal((await send('..%2f..%2fetc')).status, 404);
  assert.equal((await send(randomUUID(), { screenshotPngBase64: 'A'.repeat(101 * 1024 * 1024) })
    .catch(() => ({ status: 413 }))).status, 413);
  assert.equal((await call('GET', `/feedback/${randomUUID()}`)).status, 404);
  assert.deepEqual(await listed(), []);
});

test('one session at a time, oldest first, and a failed start is tried again', async () => {
  const [older, newer] = [randomUUID(), randomUUID()];
  await send(newer, { sentAt: '2026-12-24T19:00:00Z' });
  await send(older, { sentAt: '2026-12-24T18:00:00Z' });
  const request = feedbackClient({ urls: baseUrl, password });
  const sessions = [];
  const startSession = async (feedback) => sessions.push(feedback.id);

  const signedOut = async () => { throw new Error('Not logged in'); };
  await assert.rejects(startNextSession({ request, startSession: signedOut }), /Not logged in/);
  assert.equal((await listed())[0].startedAt, undefined);

  assert.equal(await startNextSession({ request, startSession }), older);
  assert.equal(await startNextSession({ request, startSession }), null);
  await call('POST', `/feedback/${older}/resolve`, { body: { resolution: 'done' } });
  assert.equal(await startNextSession({ request, startSession }), newer);
  assert.equal(await startNextSession({ request, startSession, now: Date.now() + 3 * 3_600_000 }), null);
  assert.deepEqual(sessions, [older, newer]);
});

/** Runs one tool of feedback_mcp.mjs, as Claude Code would. */
async function tool(name, input) {
  const child = spawn('node', [fileURLToPath(new URL('feedback_mcp.mjs', import.meta.url))], {
    env: { ...process.env, FEEDBACK_URLS: baseUrl, FEEDBACK_PASSWORD: password },
  });
  child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: input } })}\n`);
  let stdout = '';
  child.stdout.on('data', (data) => (stdout += data));
  await new Promise((resolve) => child.on('close', resolve));
  const { content, isError = false } = JSON.parse(stdout).result;
  return {
    isError,
    text: content.filter(({ type }) => type === 'text').map(({ text }) => text).join('\n'),
    images: content.filter(({ type }) => type === 'image').map(({ data }) => Buffer.from(data, 'base64').toString('latin1')),
  };
}

/** Five designs, each picture ending in its own name. */
async function fiveDesigns() {
  const folder = await mkdtemp(join(tmpdir(), 'designs_'));
  return Promise.all(['One', 'Two', 'Three', 'Four', 'Five'].map(async (name) => {
    const imagePath = join(folder, `${name}.png`);
    await writeFile(imagePath, Buffer.concat([png, Buffer.from(name)]));
    return { name, idea: `Idea ${name}`, imagePath };
  }));
}

test('design-first feedback is picked, built, reviewed, changed, approved and only then resolved', async () => {
  const [id, other] = [randomUUID(), randomUUID()];
  await send(id, { designFirst: true, sentAt: '2026-12-24T18:00:00Z' });
  await send(other, { sentAt: '2026-12-24T19:00:00Z' });
  const request = feedbackClient({ urls: baseUrl, password });
  const nextSession = () => startNextSession({ request, startSession: async () => {} });
  const step = async () => (await listed()).find((item) => item.id === id).designFirstStep;
  const designs = await fiveDesigns();
  const screenshots = [{ label: 'iPhone', imagePath: designs[0].imagePath }];

  assert.equal(await nextSession(), id);
  const { startedAt } = (await listed())[0];
  assert.match((await tool('get_feedback', { id })).text, /DESIGN FIRST[\s\S]*Change no app code/);
  assert.equal((await tool('review_build', { id, summary: 'Built', screenshots })).isError, true);
  assert.equal((await tool('review_designs', { id, need: 'Why', designs: designs.slice(1) })).isError, true);
  assert.equal(await step(), 'design');
  assert.equal((await tool('review_designs', { id, need: 'Why', designs })).isError, false);
  assert.equal(await step(), 'pick');

  // The session's own last report must not hide that it waits for the user.
  await call('POST', `/feedback/${id}/progress`, { body: { step: 'Stopped' } });
  assert.equal((await listed())[0].progress, undefined);
  assert.equal((await call('POST', `/feedback/${id}/start`)).status, 409);

  const [pick] = await openQuestions();
  assert.equal(pick.title, `Feedback ${id.slice(0, 8)}`);
  assert.deepEqual(pick.questions[0].options.map(({ label }) => label), ['One', 'Two', 'Three', 'Four', 'Five']);
  const fourth = await call('GET', `/questions/${pick.sessionId}/pictures/3`);
  assert.ok(Buffer.from(await fourth.arrayBuffer()).toString('latin1').endsWith('Four'));

  // Other feedback goes on while designs wait, and is not interrupted by the pick.
  assert.equal(await nextSession(), other);
  assert.equal((await answerQuestion(pick, 'Four')).status, 200);
  assert.equal((await answerQuestion(pick, 'One')).status, 409);
  assert.deepEqual(await openQuestions(), []);
  assert.equal(await step(), 'build');
  assert.equal(await nextSession(), null);
  const queuedBehind = async (held) => (await listed()).find((item) => item.id === held).queuedBehind;
  assert.deepEqual(await queuedBehind(id), { id: other, isAwaitingReview: false, aheadCount: 0 });
  assert.equal(await queuedBehind(other), undefined);
  await call('POST', `/feedback/${other}/resolve`, { body: { resolution: 'done' } });

  assert.equal(await nextSession(), id);
  const toBuild = await tool('get_feedback', { id });
  assert.match(toBuild.text, /picked the design "Four": Idea Four/);
  assert.deepEqual(toBuild.images.map((image) => image.endsWith('Four')), [true]);

  const older = randomUUID();
  await send(older, { sentAt: '2026-12-24T17:00:00Z' });
  await tool('review_build', { id, summary: 'Built it', screenshots });
  const [review] = await openQuestions();
  assert.deepEqual(review.pictures.map(({ label }) => label), ['The design you picked', 'iPhone']);
  // Unapproved work is in the checkout, so nothing else may start, however long it waits.
  assert.deepEqual(await queuedBehind(older), { id, isAwaitingReview: true, aheadCount: 0 });
  assert.equal(await startNextSession({ request, startSession: async () => {}, now: Date.now() + 9 * 3_600_000 }), null);
  assert.equal((await tool('resolve_feedback', { id, changeSummary: 'Done.', resolution: 'Shipped' })).isError, true);

  await answerQuestion(review, 'Make the title smaller');
  assert.equal(await step(), 'build');
  assert.equal(await nextSession(), id);
  assert.match((await tool('get_feedback', { id })).text, /answered: Make the title smaller/);
  assert.equal((await tool('resolve_feedback', { id, changeSummary: 'Done.', resolution: 'Shipped' })).isError, true);

  await tool('review_build', { id, summary: 'Smaller title', screenshots });
  await answerQuestion((await openQuestions())[0], 'Ship it');
  assert.equal(await step(), 'ship');
  assert.equal(await nextSession(), id);
  assert.equal((await tool('resolve_feedback', { id, changeSummary: 'Done.', resolution: 'Shipped' })).isError, false);
  assert.equal((await listed('?status=resolved')).find((item) => item.id === id).startedAt, startedAt);
});

test('a written answer to the designs reaches the session with every design', async () => {
  const id = randomUUID();
  await send(id, { designFirst: true });
  const designs = await fiveDesigns();
  await tool('review_designs', { id, need: 'Why', designs });
  await answerQuestion((await openQuestions())[0], 'Two, with the list from Five');
  const toBuild = await tool('get_feedback', { id });
  assert.match(toBuild.text, /wrote: Two, with the list from Five/);
  assert.equal(toBuild.images.length, 5);

  await tool('review_designs', { id, need: 'Why', designs });
  assert.equal((await listed())[0].designFirstStep, 'pick');
  assert.equal((await tool('resolve_feedback', { id, changeSummary: 'Done.', resolution: 'Not wanted', isDropped: true })).isError, false);
  assert.deepEqual(await openQuestions(), []);
});

test('ordinary feedback asks for no review', async () => {
  const id = randomUUID();
  await send(id);
  assert.equal((await tool('review_designs', { id, need: 'Why', designs: await fiveDesigns() })).isError, true);
  assert.equal((await listed())[0].designFirstStep, undefined);
});

/** Runs question_hook.mjs as Claude Code would, with `root` as the home folder. */
function hook(event) {
  const child = spawn('node', [fileURLToPath(new URL('question_hook.mjs', import.meta.url))], {
    env: { ...process.env, HOME: root, FEEDBACK_URLS: baseUrl, FEEDBACK_PASSWORD: password, QUESTION_POLL_MS: '20' },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (data) => (stdout += data));
  child.stderr.on('data', (data) => (stderr += data));
  child.stdin.end(JSON.stringify({ cwd: '/work/Active', transcript_path: '/none', ...event }));
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })));
}

const openQuestions = async () => (await (await call('GET', '/questions')).json()).questions;

async function firstOpenQuestion() {
  for (;;) {
    const [question] = await openQuestions();
    if (question) return question;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const answerQuestion = ({ sessionId, id, questions: [{ question }] }, answer) =>
  call('POST', `/questions/${sessionId}/answer`, { body: { id, answers: { [question]: answer } } });

const dialog = (session_id) => ({
  session_id,
  hook_event_name: 'PermissionRequest',
  tool_name: 'AskUserQuestion',
  tool_input: { questions: [{ question: 'Which color?', options: [{ label: 'Red' }, { label: 'Blue' }] }] },
});

test('an answer to a dialog question goes back to the session, once', async () => {
  const session = randomUUID();
  const waiting = hook(dialog(session));
  const question = await firstOpenQuestion();
  assert.equal(question.title, 'Active');
  const body = { id: question.id, answers: { 'Which color?': 'Blue' } };
  const answerPath = `/questions/${question.sessionId}/answer`;
  assert.equal((await call('POST', answerPath, { body, authorization: '' })).status, 401);
  assert.equal((await call('POST', answerPath, { body })).status, 200);

  const { code, stdout } = await waiting;
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout).hookSpecificOutput.decision.updatedInput.answers, body.answers);
  assert.deepEqual(await openQuestions(), []);
  assert.equal((await call('POST', answerPath, { body })).status, 409);
});

test('a reply ending in a question wakes the session with the answer', async () => {
  const session_id = randomUUID();
  const waiting = hook({ session_id, hook_event_name: 'Stop', last_assistant_message: 'Done.\n\nDeploy it?' });
  const question = await firstOpenQuestion();
  assert.equal(question.context, 'Done.');
  await answerQuestion(question, 'Yes');
  const { code, stderr } = await waiting;
  assert.equal(code, 2);
  assert.match(stderr, /Answer: Yes/);
});

test('answering in the session withdraws the question and ends the wait', async () => {
  const session_id = randomUUID();
  const waiting = hook(dialog(session_id));
  await firstOpenQuestion();
  await hook({ session_id, hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion' });
  assert.deepEqual(await waiting, { code: 0, stdout: '', stderr: '' });
  assert.deepEqual(await openQuestions(), []);
  assert.equal((await hook({ session_id, hook_event_name: 'Stop', last_assistant_message: 'All done.' })).code, 0);
});

/** A hook event for a permission prompt, in a session whose app shows prompts. */
async function permissionPrompt(tool_name, tool_input, { isShown = true } = {}) {
  const sessions = join(root, '.claude', 'sessions');
  await mkdir(sessions, { recursive: true });
  await writeFile(join(sessions, `${process.pid}.json`), JSON.stringify({ status: isShown ? 'waiting' : 'busy' }));
  const transcript_path = join(root, `${randomUUID()}.jsonl`);
  const line = (part) => `${JSON.stringify({ message: { content: [part] } })}\n`;
  const call = (id) => line({ type: 'tool_use', id, name: tool_name, input: tool_input });
  const result = (id) => line({ type: 'tool_result', tool_use_id: id, content: 'done' });
  // The same call was made, and allowed, before.
  await writeFile(transcript_path, call('earlier') + result('earlier') + call('this'));
  return {
    event: { session_id: randomUUID(), transcript_path, hook_event_name: 'PermissionRequest', tool_name, tool_input },
    settle: () => appendFile(transcript_path, result('this')),
  };
}

test('a permission prompt shows the whole request and can only be denied', async () => {
  const { event } = await permissionPrompt('Bash', { command: 'rm -rf build\ngit push', description: 'Tidy up' });
  const waiting = hook(event);
  const question = await firstOpenQuestion();
  const [{ question: asked, options }] = question.questions;
  assert.ok(asked.endsWith('\n\nrm -rf build\ngit push'));
  assert.deepEqual(options.map(({ label }) => label), ['Deny']);
  // Even "Allow" is an instruction that comes with the denial.
  await answerQuestion(question, 'Allow');
  const { decision } = JSON.parse((await waiting).stdout).hookSpecificOutput;
  assert.equal(decision.behavior, 'deny');
  assert.match(decision.message, /saying: Allow$/);
});

test('a prompt settled in the session leaves the list, whatever else the session does', async () => {
  const { event, settle } = await permissionPrompt('ExitPlanMode', { plan: '# Plan\n1. Do it' });
  const waiting = hook(event);
  assert.match((await firstOpenQuestion()).questions[0].question, /1\. Do it$/);
  await hook({ session_id: event.session_id, hook_event_name: 'Stop', last_assistant_message: 'Waiting on a subagent.' });
  assert.equal((await openQuestions()).length, 1);
  await settle();
  assert.deepEqual(await waiting, { code: 0, stdout: '', stderr: '' });
  assert.deepEqual(await openQuestions(), []);
});

test('a prompt nobody could answer is left to the session', async () => {
  const unattended = await permissionPrompt('Bash', { command: 'ls' }, { isShown: false });
  assert.equal((await hook(unattended.event)).stdout, '');
});

test('a request of any length is listed whole, and can be turned down', async () => {
  const command = `echo ${'x'.repeat(2_000_000)} && rm -rf build`;
  const { event } = await permissionPrompt('Bash', { command });
  const waiting = hook(event);
  const question = await firstOpenQuestion();
  assert.ok(question.questions[0].question.endsWith(`\n\n${command}`));
  await answerQuestion(question, 'Deny');
  assert.equal(JSON.parse((await waiting).stdout).hookSpecificOutput.decision.behavior, 'deny');
});

test('a question says how many steps wait for it', async () => {
  const transcript_path = join(root, `${randomUUID()}.jsonl`);
  const checklist = (text) =>
    `${JSON.stringify({ message: { content: [{ type: 'tool_use', name: 'mcp__hearthbot__update_progress_checklist', input: { text } }] } })}\n`;
  const heldUpBy = async (event) => {
    const session_id = randomUUID();
    const waiting = hook({ ...event, session_id, transcript_path });
    const { questions: [{ stepsHeldUp }] } = await firstOpenQuestion();
    await hook({ session_id, hook_event_name: 'UserPromptSubmit' });
    await waiting;
    return stepsHeldUp;
  };
  const reply = { hook_event_name: 'Stop', last_assistant_message: 'Deploy it?' };
  assert.equal(await heldUpBy(dialog()), 1);
  assert.equal(await heldUpBy(reply), 0);

  await writeFile(transcript_path, checklist('Old\n\n○ a\n○ b\n○ c\n○ d') + checklist('New\n\n✓ a\n✱ b\n○ c\n○ d'));
  assert.equal(await heldUpBy(dialog()), 3);
  assert.equal(await heldUpBy(reply), 3);
  assert.equal(await heldUpBy({ ...dialog(), agent_id: 'a1' }), 1);

  await appendFile(transcript_path, checklist('New\n\n✓ a\n✓ b'));
  assert.equal(await heldUpBy(dialog()), 1);
});

test('two prompts of one session are listed side by side', async () => {
  const [first, second] = [await permissionPrompt('Bash', { command: 'a' }), await permissionPrompt('Bash', { command: 'b' })];
  second.event.session_id = first.event.session_id;
  const waiting = [hook(first.event), hook(second.event)];
  while ((await openQuestions()).length < 2) await new Promise((resolve) => setTimeout(resolve, 20));
  await Promise.all([first.settle(), second.settle()]);
  await Promise.all(waiting);
  assert.deepEqual(await openQuestions(), []);
});

test('a question in a message to the user is sent back to be asked as a dialog', async () => {
  const replyTo = async (text) => {
    const { code, stdout } = await hook({
      session_id: randomUUID(),
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__hearthbot__post_message',
      tool_input: { text },
    });
    assert.equal(code, 0);
    return stdout && JSON.parse(stdout).hookSpecificOutput.additionalContext;
  };
  assert.match(await replyTo('**Can I apply the migration?** It adds a column.'), /AskUserQuestion/);
  assert.match(await replyTo('Should I publish it at `me/repo`?'), /AskUserQuestion/);
  assert.match(await replyTo('Which one, A or B?\n\nI would pick A.'), /AskUserQuestion/);
  assert.equal(await replyTo('Every (?) opens now, and "Ready to go?" is gone. See [it](https://x.test/?a=1).'), '');
  assert.equal(await replyTo('Run `ls a?` to check.'), '');
});

test('a question nobody is waiting on any more is not offered', () => {
  let now = 0;
  const board = new QuestionBoard(() => now);
  board.keep('session', { id: 'q', questions: [] });
  assert.equal(board.open().length, 1);
  now = 60_000;
  assert.deepEqual(board.open(), []);
  assert.equal(board.answer('session', 'q', {}), false);
});

test("a dialog's pictures can be read while it waits", async () => {
  const session = randomUUID();
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const file = join(root, 'option a.png');
  await writeFile(file, png);
  const event = dialog(session);
  event.tool_input.questions[0].options[0].preview = `![Red](${file}) ![Missing](/no/such.png)`;
  const waiting = hook(event);
  const question = await firstOpenQuestion();
  assert.deepEqual(question.pictures, [{ label: 'Red', prompt: 0, option: 'Red' }]);
  let picture;
  do picture = await call('GET', `/questions/${question.sessionId}/pictures/0`);
  while (picture.status === 404);
  assert.equal(picture.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await picture.arrayBuffer()), png);
  assert.equal((await call('GET', `/questions/${question.sessionId}/pictures/0`, { authorization: '' })).status, 401);

  await hook({ session_id: session, hook_event_name: 'SessionEnd' });
  await waiting;
  assert.equal((await call('GET', `/questions/${question.sessionId}/pictures/0`)).status, 404);
});

test('a tool call of a feedback session is reported with its stage, step and note', async () => {
  const id = randomUUID();
  await send(id);
  const transcript = join(root, 'transcript.jsonl');
  await writeFile(transcript, `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Found the cause.' }] } })}\n`);
  const reporter = spawn(process.execPath, [fileURLToPath(new URL('progress_hook.mjs', import.meta.url)), id], {
    env: { ...process.env, FEEDBACK_URLS: baseUrl, FEEDBACK_PASSWORD: password },
  });
  reporter.stdin.end(JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'flutter test', description: 'Run the tests' },
    transcript_path: transcript,
  }));
  await new Promise((resolve) => reporter.on('close', resolve));
  const { progress } = await (await call('GET', `/feedback/${id}`)).json();
  assert.deepEqual([progress.stage, progress.step, progress.note], ['checking', 'Run the tests', 'Found the cause.']);
});

test('a session stays at shipping while it verifies what it shipped, until it fixes more', async () => {
  const id = randomUUID();
  await send(id);
  const stageAfter = async (tool_name, tool_input) => {
    const reporter = spawn(process.execPath, [fileURLToPath(new URL('progress_hook.mjs', import.meta.url)), id], {
      env: { ...process.env, FEEDBACK_URLS: baseUrl, FEEDBACK_PASSWORD: password },
    });
    reporter.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, transcript_path: join(root, 'none') }));
    await new Promise((resolve) => reporter.on('close', resolve));
    return (await (await call('GET', `/feedback/${id}`)).json()).progress.stage;
  };
  const run = (command) => stageAfter('Bash', { command });
  const edit = (file_path) => stageAfter('Edit', { file_path });

  assert.equal(await edit('/work/app/lib/a.dart'), 'fixing');
  // Naming a command is not running it.
  assert.equal(await run('cat infra/deploy.sh; git log --grep commit; rg "git push" .'), 'fixing');
  assert.equal(await run("python3 - <<'EOF'\nprint('x; git commit')\nflutter test\nEOF"), 'fixing');
  assert.equal(await run('cd app && flutter test'), 'checking');
  assert.equal(await run('git -C "$repo" add . && git -C "$repo" commit -qm "fix"'), 'shipping');
  assert.equal(await run('flutter analyze'), 'shipping');
  assert.equal(await edit(join(homedir(), '.claude/projects/memory/note.md')), 'shipping');
  assert.equal(await edit('/work/app/lib/a.dart'), 'fixing');
  assert.equal(await run('(cd app; flutter test)'), 'checking');
  for (const command of ['PATH=/usr/bin:$PATH bash infra/deploy.sh --up', 'Flutter/workbench/scripts/workbench deploy books --wait']) {
    await edit('/work/app/lib/a.dart');
    assert.equal(await run(command), 'shipping', command);
  }
});

test('a follow-up to work in progress starts the stages again', async () => {
  const id = randomUUID();
  await send(id);
  await call('POST', `/feedback/${id}/progress`, { body: { stage: 'shipping', step: 'Deploying' } });
  assert.equal((await followUp(id, 'Also the title')).status, 200);
  assert.equal((await (await call('GET', `/feedback/${id}`)).json()).progress.stage, 'reading');
});

test("an owner's settings apply to a feedback session without displacing its progress hook", () => {
  const settings = JSON.parse(feedbackSessionSettings('/hook.sh', 'item-1', {
    autoMode: { allow: ['$defaults', 'Deploying is authorized.'] },
    hooks: {},
  }));
  assert.deepEqual(settings.autoMode.allow, ['$defaults', 'Deploying is authorized.']);
  assert.equal(settings.remoteControlAtStartup, true);
  assert.equal(settings.hooks.PreToolUse[0].hooks[0].command, '"/hook.sh" item-1');
});

test('a session that never began gives its feedback back, or says it is stuck', async () => {
  const [stuck, waiting] = [randomUUID(), randomUUID()];
  await send(stuck, { sentAt: '2026-12-24T18:00:00Z' });
  await send(waiting, { sentAt: '2026-12-24T19:00:00Z' });
  const request = feedbackClient({ urls: baseUrl, password });
  const pass = (minutes, session) => startNextSession({
    request, startSession: async () => {}, sessionOf: async () => session, now: Date.now() + minutes * 60_000,
  });
  const progress = async () => (await listed()).find(({ id }) => id === stuck).progress;
  assert.equal(await pass(0), stuck);
  assert.equal(await pass(1), null);
  assert.equal(await pass(3, { id: 'abc', state: 'working' }), null);
  assert.equal(await progress(), undefined);

  assert.equal(await pass(3, { id: 'abc', state: 'blocked' }), null);
  assert.equal((await progress()).step, stuckStep);
  assert.match((await progress()).note, /claude attach abc/);

  for (const over of [undefined, { id: 'abc', state: 'stopped' }]) {
    assert.equal(await pass(4, over), stuck);
    assert.equal(await progress(), undefined);
  }

  await call('POST', `/feedback/${stuck}/progress`, { body: { step: 'Reading main.dart' } });
  assert.equal(await pass(5, undefined), null);
  assert.equal(await pass(5, { id: 'abc', state: 'blocked' }), null);
  assert.equal((await progress()).step, 'Reading main.dart');
});

test('only MCP servers the user approved are kept', async () => {
  const [project, home] = [await mkdtemp(join(tmpdir(), 'project_')), await mkdtemp(join(tmpdir(), 'home_'))];
  assert.deepEqual(await unapprovedMcpServers(project, home), []);
  await writeFile(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { old: {}, added: {} } }));
  assert.deepEqual(await unapprovedMcpServers(project, home), ['old', 'added']);
  await mkdir(join(project, '.claude'));
  await writeFile(join(project, '.claude/settings.local.json'), JSON.stringify({ enabledMcpjsonServers: ['old'] }));
  assert.deepEqual(await unapprovedMcpServers(project, home), ['added']);
  assert.deepEqual(JSON.parse(feedbackSessionSettings('/hook.sh', 'x', {}, ['added'])).disabledMcpjsonServers, ['added']);
  await rm(project, { recursive: true });
  await rm(home, { recursive: true });
});

const conversationOf = async (id) => (await (await call('GET', `/feedback/${id}`)).json()).conversation ?? [];
const said = async (id) => (await conversationOf(id)).map(({ from, text }) => `${from}: ${text}`);

const followUp = (id, text, { messageId = randomUUID(), sentAt = new Date().toISOString(), pictures } = {}) =>
  call('PUT', `/feedback/${id}/follow-ups/${messageId}`, { body: { text, sentAt, pictures } });

/** Runs progress_hook.mjs as Claude Code would in the session on `id`. */
function progressHook(id, event) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('progress_hook.mjs', import.meta.url)), id], {
    env: { ...process.env, FEEDBACK_URLS: baseUrl, FEEDBACK_PASSWORD: password },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (data) => (stdout += data));
  child.stderr.on('data', (data) => (stderr += data));
  child.stdin.end(JSON.stringify({ transcript_path: '/none', ...event }));
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })));
}

test('what the user types into the session is kept with the replies to it, and nothing the machine typed', async () => {
  const id = randomUUID();
  await send(id);
  const type = (prompt) => progressHook(id, { hook_event_name: 'UserPromptSubmit', prompt });
  const reply = (last_assistant_message) => progressHook(id, { hook_event_name: 'Stop', last_assistant_message });
  await type(`Handle one piece of feedback.\n\nFeedback id: ${id}`);
  await call('POST', `/feedback/${id}/resolve`, { body: { resolution: 'Moved it' } });
  await reply('Moved it, as the result says.');
  assert.deepEqual(await said(id), []);

  await type('<task-notification>\n<task-id>1</task-id>');
  await type('<!-- reply 1 -->\n> the timer\n\nmake it smaller');
  await reply('It is smaller now.');
  await reply('Nothing more to do.');
  assert.deepEqual(await said(id), ['user: > the timer\n\nmake it smaller', 'claude: It is smaller now.']);
});

test('an answer is kept once, whether given in Workbench, in the session, or reported by both', async () => {
  const id = randomUUID();
  await send(id);
  const title = `Feedback ${id.slice(0, 8)}`;
  const askFrom = async (question, header) => {
    const sessionId = randomUUID();
    await call('PUT', `/questions/${sessionId}`, { body: { id: 'q', title, questions: [{ question, header }] } });
    return (text) => call('POST', `/questions/${sessionId}/answer`, { body: { id: 'q', answers: { [question]: text } } });
  };
  const dialogAnswered = (answers) =>
    progressHook(id, { hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', tool_input: {}, tool_response: { answers } });

  await (await askFrom('Which color? ![Red](/a/red.png)', 'Color'))('Blue');
  await dialogAnswered({ 'Which color? ![Red](/a/red.png)': 'Blue' });
  await dialogAnswered({ 'Which size?': 'Small' });
  await progressHook(id, { hook_event_name: 'Stop', last_assistant_message: 'Built it.\n\nDeploy it?' });
  await (await askFrom('Deploy it?', 'Reply'))('Yes');
  await (await askFrom('Allow this in its session, or turn it down here\n\nrm -rf build', 'Permission'))('Deny');

  assert.deepEqual(await said(id), [
    'claude: Which color?', 'user: Blue',
    'claude: Which size?', 'user: Small',
    'claude: Built it.\n\nDeploy it?', 'user: Yes',
    'claude: Asked for permission:\n\nrm -rf build', 'user: Deny',
  ]);
});

test('a follow-up reaches the session at work, which cannot resolve before reading it', async () => {
  const id = randomUUID();
  const messageId = randomUUID();
  await send(id);
  await call('POST', `/feedback/${id}/start`);
  const tool = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } };
  assert.equal((await progressHook(id, tool)).stdout, '');

  const markup = { marks: [{ number: 1, kind: 'point', x: 1, y: 2, note: 'here' }] };
  const pictures = [{ pngBase64: png.toString('base64'), markedPngBase64: png.toString('base64'), markup }, { pngBase64: png.toString('base64') }];
  assert.equal((await followUp(id, 'Also the header', { messageId, pictures })).status, 200);
  assert.equal((await followUp(id, 'Also the header', { messageId, pictures })).status, 200);
  const [message, ...others] = await conversationOf(id);
  assert.equal(others.length, 0);
  assert.deepEqual(message.pictures[0].markup, markup);
  for (const file of [message.pictures[0].file, message.pictures[0].markedFile, message.pictures[1].file]) {
    const picture = await call('GET', `/feedback/${id}/pictures/${file}`);
    assert.deepEqual(Buffer.from(await picture.arrayBuffer()), png);
  }

  assert.match(JSON.parse((await progressHook(id, tool)).stdout).hookSpecificOutput.additionalContext, /get_feedback/);
  const stopped = { hook_event_name: 'Stop', last_assistant_message: 'Done.' };
  assert.equal((await progressHook(id, stopped)).code, 2);
  assert.equal((await progressHook(id, { ...stopped, stop_hook_active: true })).code, 0);
  const resolve = () => call('POST', `/feedback/${id}/resolve`, { body: { resolution: 'Moved it' } });
  assert.equal((await resolve()).status, 409);

  await call('POST', `/feedback/${id}/read`, { body: { messageIds: [messageId] } });
  assert.equal((await progressHook(id, tool)).stdout, '');
  assert.equal((await resolve()).status, 200);
});

test('a follow-up on resolved feedback reopens it for a new session, and keeps the earlier result', async () => {
  const id = randomUUID();
  await send(id);
  await call('POST', `/feedback/${id}/start`);
  await call('POST', `/feedback/${id}/resolve`, { body: { resolution: 'Moved it', changeSummary: 'Moved it.', afterScreenshotPngBase64: png.toString('base64') } });
  assert.equal((await followUp(id, '')).status, 400);
  await followUp(id, 'Now it covers the title');

  const [reopened] = await listed();
  assert.equal(reopened.id, id);
  for (const field of ['startedAt', 'resolvedAt', 'resolution', 'changeSummary', 'hasAfterScreenshot']) assert.equal(reopened[field], undefined);
  assert.deepEqual(await said(id), ['claude: Moved it', 'user: Now it covers the title']);
  const [{ pictures: [after] }] = await conversationOf(id);
  assert.equal((await call('GET', `/feedback/${id}/pictures/${after.file}`)).status, 200);

  const started = [];
  const request = feedbackClient({ urls: baseUrl, password });
  await startNextSession({ request, startSession: async (feedback) => started.push(feedback.id) });
  assert.deepEqual(started, [id]);
});

test('a session that stopped unresolved is followed by a new one once the user writes', async () => {
  const id = randomUUID();
  await send(id);
  await call('POST', `/feedback/${id}/start`);
  await progressHook(id, { hook_event_name: 'Stop', last_assistant_message: 'I could not find it.' });
  const request = feedbackClient({ urls: baseUrl, password });
  const startsIn = async (minutes) =>
    startNextSession({ request, startSession: async () => {}, now: Date.now() + minutes * 60_000 });
  assert.equal(await startsIn(5), null);
  await followUp(id, 'It is on the second tab');
  assert.equal(await startsIn(0), null, 'its own session is being told');
  assert.equal(await startsIn(5), id);
  assert.deepEqual(await said(id), ['claude: I could not find it.', 'user: It is on the second tab']);
});

test('a follow-up answers an open design review, and the picks stay in the conversation', async () => {
  const id = randomUUID();
  await send(id, { designFirst: true });
  const names = ['A', 'B', 'C', 'D', 'E'];
  const review = (body) => call('POST', `/feedback/${id}/review`, { body });
  const designs = {
    kind: 'design', question: 'Which design should be built?', context: 'See it at once.',
    options: names.map((label) => ({ label })),
    pictures: names.map((option) => ({ label: option, option, data: png.toString('base64') })),
  };
  assert.equal((await review(designs)).status, 200);
  await followUp(id, 'B, but with the bar of D');
  assert.deepEqual(await openQuestions(), []);
  assert.equal((await listed())[0].designFirstStep, 'build');
  assert.equal((await review(designs)).status, 409, 'the follow-up is unread');
  await call('POST', `/feedback/${id}/read`, { body: { messageIds: [(await conversationOf(id)).at(-1).id] } });
  await review(designs);
  await answerQuestion(await firstOpenQuestion(), 'C');

  const conversation = await conversationOf(id);
  assert.deepEqual(conversation.map(({ text, pictures }) => [text, pictures?.length]), [
    ['See it at once.\n\nWhich design should be built?', 5], ['B, but with the bar of D', undefined],
    ['See it at once.\n\nWhich design should be built?', 1], ['C', undefined],
  ]);
});
