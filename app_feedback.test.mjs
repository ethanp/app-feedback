import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { feedbackClient } from './feedback_client.mjs';
import { FeedbackStore } from './feedback_store.mjs';
import { QuestionBoard } from './question_board.mjs';
import { createFeedbackServer } from './server.mjs';
import { feedbackSessionSettings, startNextSession } from './start_sessions.mjs';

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
  assert.equal((await send(randomUUID(), { screenshotPngBase64: 'A'.repeat(41 * 1024 * 1024) })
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

test("an owner's settings apply to a feedback session without displacing its progress hook", () => {
  const settings = JSON.parse(feedbackSessionSettings('/hook.sh', 'item-1', {
    autoMode: { allow: ['$defaults', 'Deploying is authorized.'] },
    hooks: {},
  }));
  assert.deepEqual(settings.autoMode.allow, ['$defaults', 'Deploying is authorized.']);
  assert.equal(settings.remoteControlAtStartup, true);
  assert.equal(settings.hooks.PreToolUse[0].hooks[0].command, '"/hook.sh" item-1');
});
