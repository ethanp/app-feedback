#!/usr/bin/env node
// Claude Code hook that also shows a session's open question to whoever reads
// the feedback service, and brings the answer back. The session's own dialog
// and prompt stay usable; whichever is answered first wins.
//
//   PermissionRequest (AskUserQuestion)   waits beside the dialog
//   PermissionRequest (any other tool)    a plan or permission prompt waits too,
//                                         but can only be denied from there
//   Stop (with asyncRewake)               a reply ending in "?" waits, then wakes
//   UserPromptSubmit, PostToolUse, SessionEnd   the question was dealt with here
//   PostToolUse (a tool that messages the user, as in a Claude project thread)
//                                         a question in the message is sent back
//                                         to be asked as a dialog
//
// Takes the settings listed in feedback_client.mjs.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { text } from 'node:stream/consumers';
import { feedbackClient, requireEnv } from './feedback_client.mjs';

const pollMs = Number(process.env.QUESTION_POLL_MS ?? 5_000);
const maxContextLength = 4_000;
const maxPictureBytes = 10 * 1024 * 1024;
// A Markdown image of a file on this Mac: how a session attaches a picture.
const pictureSyntax = /!\[([^\]]*)\]\((\/[^)\n]+\.(?:png|jpe?g))\)/gi;

const request = feedbackClient({
  urls: requireEnv('FEEDBACK_URLS'),
  password: requireEnv('FEEDBACK_PASSWORD'),
});
const event = JSON.parse(await text(process.stdin));
// One empty file per question (not permission prompt) a session is waiting on,
// "<session id>.<question id>". Removing it tells the hook waiting there that it
// was dealt with.
const stateDirectory = join(homedir(), '.claude', 'open-questions');

const stateFileOf = (id) => join(stateDirectory, `${event.session_id}.${id}`);
// The service files a question under a UUID. Its own id serves, so that several
// of one session's can be open at once.
const pathOf = (id) => `/questions/${id}`;

async function close(id) {
  await rm(stateFileOf(id), { force: true });
  await request('DELETE', pathOf(id)).catch(() => {});
}

/** Closes the session's questions. A permission prompt closes once it is settled. */
async function withdraw() {
  const open = await readdir(stateDirectory).catch(() => []);
  const prefix = `${event.session_id}.`;
  await Promise.all(open.filter((name) => name.startsWith(prefix)).map((name) => close(name.slice(prefix.length))));
}

/** What Claude Code says of the session this hook runs for; empty when nothing. */
const runningSession = () =>
  readFile(join(homedir(), '.claude', 'sessions', `${process.ppid}.json`), 'utf8').then(JSON.parse).catch(() => ({}));

/** Null for a session the Claude desktop app did not start. */
async function desktopAppTitle() {
  try {
    const { hostSessionId } = await runningSession();
    if (!hostSessionId) return null;
    const kept = join(homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions');
    const files = await readdir(kept, { recursive: true });
    const file = files.find((path) => basename(path) === `${hostSessionId}.json`);
    return JSON.parse(await readFile(join(kept, file), 'utf8')).title || null;
  } catch {
    // The app's own files, which it may move or reshape; other names will do.
    return null;
  }
}

/**
 * The session's name in the desktop app, else as it named itself, else its
 * folder. A project thread is named only in the app.
 */
async function sessionTitle() {
  const appTitle = await desktopAppTitle();
  if (appTitle) return appTitle;
  const transcript = await readFile(event.transcript_path, 'utf8').catch(() => '');
  const titles = [...transcript.matchAll(/"(?:customTitle|aiTitle)":("(?:[^"\\]|\\.)*")/g)];
  return titles.length ? JSON.parse(titles.at(-1)[1]) : basename(event.cwd);
}

/**
 * How many steps cannot go on until this is answered, by which Workbench puts
 * the question holding up the most work first. A session that keeps a checklist
 * of its steps, as a project thread does, says how many are left. Otherwise a
 * dialog or prompt holds up the one step it interrupts, and a reply that ended
 * in a question none. A subagent's prompt holds up only that subagent.
 */
async function stepsHeldUp() {
  if (event.agent_id) return 1;
  let left = 0;
  for (const line of (await readFile(event.transcript_path, 'utf8').catch(() => '')).split('\n')) {
    if (!line.includes('__update_progress_checklist"')) continue;
    let content;
    try {
      content = JSON.parse(line).message?.content;
    } catch {
      // The last line may still be being written.
    }
    if (!Array.isArray(content)) continue;
    for (const { type, name, input } of content) {
      if (type !== 'tool_use' || !name.endsWith('__update_progress_checklist')) continue;
      left = (input.text?.match(/^\s*[✱○]/gm) ?? []).length;
    }
  }
  return event.hook_event_name === 'Stop' ? left : Math.max(1, left);
}

/** The pictures named in `text`, as far as their files can be sent. */
async function picturesIn(text, place) {
  const pictures = [];
  for (const [, label, file] of (text ?? '').matchAll(pictureSyntax)) {
    const bytes = await readFile(file).catch(() => null);
    if (bytes && bytes.length <= maxPictureBytes) pictures.push({ ...place, label, data: bytes.toString('base64') });
  }
  return pictures;
}

/** A dialog's pictures: those of one option, and those for the whole question. */
async function dialogPictures(questions) {
  const pictures = [];
  for (const [prompt, { question, options = [] }] of questions.entries()) {
    pictures.push(...(await picturesIn(question, { prompt })));
    for (const { label, description, preview } of options) {
      pictures.push(...(await picturesIn(`${description ?? ''}\n${preview ?? ''}`, { prompt, option: label })));
    }
  }
  return pictures;
}

/**
 * Resolves to the answers, or null once it was dealt with elsewhere. `isSettled`
 * tells that; without it, a later hook of the session does, through withdraw().
 */
async function ask(questions, { context = '', pictures = [], isSettled } = {}) {
  const id = randomUUID();
  const path = pathOf(id);
  if (!isSettled) {
    await mkdir(stateDirectory, { recursive: true });
    await writeFile(stateFileOf(id), '');
  }
  const isDealtWith = isSettled ?? (() => !existsSync(stateFileOf(id)));
  const title = await sessionTitle();
  const claudeProcess = process.ppid;
  const [first, ...others] = questions;
  const question = {
    id,
    title,
    context,
    questions: [{ ...first, stepsHeldUp: await stepsHeldUp() }, ...others],
    pictures: pictures.map(({ data, ...picture }) => picture),
  };
  while (isRunning(claudeProcess) && !(await isDealtWith())) {
    try {
      const { answers, missingPictures } = await (await request('PUT', path, question)).json();
      for (const index of missingPictures) {
        await request('PUT', `${path}/pictures/${index}`, { data: pictures[index].data });
      }
      if (answers) {
        await close(id);
        return answers;
      }
    } catch {
      // Unreachable for now; the session can still be answered where it is.
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  await close(id);
  return null;
}

/**
 * Returns a check for whether the tool call that needs permission has a result,
 * which it gets once it was allowed or denied. Claude Code neither ends this
 * hook then nor gives it the call's id, so the call is found in the transcript
 * by its input, leaving out equal calls that were already over. The hook may be
 * given more input than Claude wrote, such as a plan's text.
 */
async function permissionSettledCheck() {
  const transcript = event.agent_id
    ? join(event.transcript_path.replace(/\.jsonl$/, ''), 'subagents', `agent-${event.agent_id.replace(/^agent-/, '')}.jsonl`)
    : event.transcript_path;
  async function settledCalls() {
    const calls = new Set();
    const settled = new Set();
    for (const line of (await readFile(transcript, 'utf8').catch(() => '')).split('\n')) {
      if (!line.includes('"tool_use')) continue;
      let content;
      try {
        content = JSON.parse(line).message?.content;
      } catch {
        // The last line may still be being written.
      }
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        if (part.type === 'tool_result' && calls.has(part.tool_use_id)) settled.add(part.tool_use_id);
        if (part.type !== 'tool_use' || part.name !== event.tool_name) continue;
        const isThisCall = Object.entries(part.input).every(([key, value]) => isDeepStrictEqual(value, event.tool_input[key]));
        if (isThisCall) calls.add(part.id);
      }
    }
    return settled;
  }
  const alreadyOver = await settledCalls();
  return async () => [...(await settledCalls())].some((id) => !alreadyOver.has(id));
}

/**
 * Whether someone can answer the prompt in the session. An unattended run
 * (`claude -p`) is refused at once instead, and must not be held up by this hook.
 */
async function isPromptShown() {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { hostSessionId, status } = await runningSession();
    if (hostSessionId || status === 'waiting') return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

/** Everything the call would do, a line or block for each input. */
function requestText({ tool_name, tool_input }) {
  if (tool_name === 'ExitPlanMode') return tool_input.plan ?? '';
  if (tool_name === 'Bash') return tool_input.command;
  const inputs = Object.entries(tool_input).map(
    ([name, value]) => `${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`,
  );
  return [tool_name, ...inputs].join('\n');
}

/**
 * Lists a plan or permission prompt. Resolves to why it is denied, or null once
 * it was settled in the session.
 *
 * It cannot be allowed from the service: every session on this machine can read
 * the service's password, and so could approve its own requests.
 */
async function reasonDenied() {
  const isPlan = event.tool_name === 'ExitPlanMode';
  const text = requestText(event).trim();
  if (!text || !(await isPromptShown())) return null;
  // Answers are keyed by the question, so the request itself is part of it.
  const question = `${isPlan ? 'Approve this plan in its session' : 'Allow this in its session'}, or turn it down here\n\n${text}`;
  const turnDown = isPlan ? 'Keep planning' : 'Deny';
  const { hostSessionId } = await runningSession();
  const answers = await ask(
    [{
      question,
      header: isPlan ? 'Plan' : 'Permission',
      multiSelect: false,
      options: [{ label: turnDown }],
      // Opens the session in the desktop app, which alone can allow it.
      ...(hostSessionId && { sessionLink: `claude://claude.ai/epitaxy/${hostSessionId}` }),
    }],
    { isSettled: await permissionSettledCheck() },
  );
  if (!answers) return null;
  const said = answers[question];
  return said === turnDown
    ? `The user turned this down from Workbench${isPlan ? ' and wants you to keep planning' : ''}.`
    : `The user turned this down from Workbench, saying: ${said}`;
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Whether `message` asks something, leaving out code, quotations and "(?)". */
function asksSomething(message) {
  const ownWords = message
    .replace(/```[\s\S]*?```|`[^`\n]*`/g, 'x')
    .replace(/\]\([^)\s]*\)/g, ']')
    .replace(/"[^"\n]*"|“[^”\n]*”/g, 'x');
  return /[\p{L}\p{N}\])*_]\?(?=[\s*_)]|$)/u.test(ownWords);
}

if (event.hook_event_name === 'PostToolUse' && event.tool_name.endsWith('__post_message')) {
  // Listing it from here would not do: the app ends an idle thread's process, so
  // no hook would be left to bring the answer back, and an answer a hook brings
  // does not count as the user's. A dialog has neither problem.
  if (asksSomething(event.tool_input.text ?? '')) {
    console.log(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        additionalContext:
          'That message seems to ask the user something. A question in a message does not reach the '
          + "user's question queue. If you need an answer, and no AskUserQuestion dialog has asked for it yet, "
          + 'ask it now with AskUserQuestion, with what the user needs to know in the question itself.',
      },
    }));
  }
} else if (event.hook_event_name === 'PermissionRequest' && event.tool_name === 'AskUserQuestion') {
  const { questions } = event.tool_input;
  const answers = await ask(questions, { pictures: await dialogPictures(questions) });
  if (answers) {
    console.log(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow', updatedInput: { ...event.tool_input, answers } },
      },
    }));
  }
} else if (event.hook_event_name === 'PermissionRequest') {
  const message = await reasonDenied();
  if (message) {
    console.log(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message } },
    }));
  }
} else if (event.hook_event_name === 'Stop') {
  const reply = event.last_assistant_message?.trim() ?? '';
  const lastLine = reply.split('\n').at(-1).trim();
  if (!lastLine.endsWith('?')) {
    await withdraw();
  } else {
    await withdraw();
    const answers = await ask(
      [{ question: lastLine, header: 'Reply', options: [], multiSelect: false }],
      {
        // What led up to the question, which is shown on its own.
        context: reply.slice(0, -lastLine.length).replaceAll(pictureSyntax, '').trim().slice(-maxContextLength),
        pictures: await picturesIn(reply, { prompt: 0 }),
      },
    );
    if (answers) {
      // Exit code 2 wakes the idle session and shows it this.
      process.stderr.write(`The user answered from Workbench.\nQuestion: ${lastLine}\nAnswer: ${answers[lastLine]}\n`);
      process.exitCode = 2;
    }
  }
} else {
  await withdraw();
}
