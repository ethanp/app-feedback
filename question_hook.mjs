#!/usr/bin/env node
// Claude Code hook that also shows a session's open question to whoever reads
// the feedback service, and brings the answer back. The session's own dialog
// and prompt stay usable; whichever is answered first wins.
//
//   PermissionRequest (AskUserQuestion)   waits beside the dialog
//   Stop (with asyncRewake)               a reply ending in "?" waits, then wakes
//   UserPromptSubmit, PostToolUse, SessionEnd   the question was dealt with here
//
// Takes the settings listed in feedback_client.mjs.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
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
const path = `/questions/${event.session_id}`;
// Names the question this session is waiting on, so a waiting hook learns that
// it was dealt with or replaced.
const stateDirectory = join(homedir(), '.claude', 'open-questions');
const stateFile = join(stateDirectory, event.session_id);

const currentId = () => readFile(stateFile, 'utf8').catch(() => null);

async function withdraw() {
  if (!(await currentId())) return;
  await rm(stateFile, { force: true });
  await request('DELETE', path).catch(() => {});
}

/** The session's name as it gave it to itself, else its folder. */
async function sessionTitle() {
  const transcript = await readFile(event.transcript_path, 'utf8').catch(() => '');
  const titles = [...transcript.matchAll(/"(?:customTitle|aiTitle)":("(?:[^"\\]|\\.)*")/g)];
  return titles.length ? JSON.parse(titles.at(-1)[1]) : basename(event.cwd);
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

/** Resolves to the answers, or null once the question stops being this session's. */
async function ask(questions, context, pictures) {
  const id = randomUUID();
  await mkdir(stateDirectory, { recursive: true });
  await writeFile(stateFile, id);
  const title = await sessionTitle();
  const claudeProcess = process.ppid;
  const question = { id, title, context, questions, pictures: pictures.map(({ data, ...picture }) => picture) };
  while ((await currentId()) === id && isRunning(claudeProcess)) {
    try {
      const { answers, missingPictures } = await (await request('PUT', path, question)).json();
      for (const index of missingPictures) {
        await request('PUT', `${path}/pictures/${index}`, { data: pictures[index].data });
      }
      if (answers) {
        await rm(stateFile, { force: true });
        await request('DELETE', path).catch(() => {});
        return answers;
      }
    } catch {
      // Unreachable for now; the session can still be answered where it is.
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return null;
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

if (event.hook_event_name === 'PermissionRequest' && event.tool_name === 'AskUserQuestion') {
  const { questions } = event.tool_input;
  const answers = await ask(questions, '', await dialogPictures(questions));
  if (answers) {
    console.log(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow', updatedInput: { ...event.tool_input, answers } },
      },
    }));
  }
} else if (event.hook_event_name === 'Stop') {
  const reply = event.last_assistant_message?.trim() ?? '';
  const lastLine = reply.split('\n').at(-1).trim();
  if (!lastLine.endsWith('?')) {
    await withdraw();
  } else {
    const answers = await ask(
      [{ question: lastLine, header: 'Reply', options: [], multiSelect: false }],
      // What led up to the question, which is shown on its own.
      reply.slice(0, -lastLine.length).replaceAll(pictureSyntax, '').trim().slice(-maxContextLength),
      await picturesIn(reply, { prompt: 0 }),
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
