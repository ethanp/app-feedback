#!/usr/bin/env node
// Claude Code hook for a session started for one piece of feedback: tells the
// service what the session is doing and what the user and it say to each other,
// so the app can show both, and tells the session when the user adds a
// follow-up. start_sessions.mjs registers it for that session only:
//
//   PreToolUse, Stop                progress, and a reply; a follow-up comes back
//   UserPromptSubmit                what the user typed into the session
//   PostToolUse (AskUserQuestion)   what the user answered, wherever they did
//
//   progress_hook.mjs <feedback id>
//
// Takes the settings listed in feedback_client.mjs.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename } from 'node:path';
import { text } from 'node:stream/consumers';
import { unreadFollowUps } from './conversation.mjs';
import { feedbackClient, requireEnv } from './feedback_client.mjs';

const maxStepLength = 120;
const maxNoteLength = 600;
const tellOfFollowUp =
  'The user added a follow-up to this feedback from Workbench. Read it now with the feedback MCP\'s get_feedback, ' +
  'and do what it asks before you hand over or resolve anything.';

// Where a program's name is the command being run, not an argument to another.
const commandStart = String.raw`(?:^|[;&|({]|\b(?:then|do)\b)[ \t]*(?:(?:\w+=\S*|env|time|nohup|timeout \S+)\s+)*`;
const shippingCommand = new RegExp(
  commandStart + String.raw`(?:git(?:\s+-[Cc]\s+\S+)*\s+(?:commit|push)(?![\w-])|\S*workbench\s+deploy(?![\w-])|(?:(?:bash|sh|zsh)\s+)?\S*\bdeploy\.sh\b)`,
  'm',
);
const checkingCommand = new RegExp(commandStart + String.raw`(?:\S*flutter\s+(?:test|analyze)|node\s+--test)(?![\w-])`, 'm');

/** `script` without heredoc bodies, quoted text and comments, which only mention programs. */
const commandsIn = (script) => script
  .replace(/<<-?\s*(['"]?)(\w+)\1(.*)\n[\s\S]*?\n\s*\2(?=\s|$)/g, '$3')
  .replace(/'[^']*'|"(?:\\.|[^"\\])*"|(?<![^\s;])#.*/g, 'Q');

/** Memory notes and scratch files are written at any point, and fix nothing. */
const isSessionFile = (path) =>
  path.startsWith(`${homedir()}/.claude/`) || /^\/(private\/)?(tmp|var\/folders)\//.test(path);

/**
 * The stage a tool call shows the session has reached, or undefined when it says
 * nothing about that (reading and searching happen in every stage).
 */
function stageOf(tool, input) {
  if (['Edit', 'Write', 'NotebookEdit'].includes(tool)) {
    return isSessionFile(input.file_path ?? input.notebook_path) ? undefined : 'fixing';
  }
  if (tool === 'mcp__workbench__deploy') return 'shipping';
  if (tool !== 'Bash') return undefined;
  const commands = commandsIn(input.command);
  if (shippingCommand.test(commands)) return 'shipping';
  return checkingCommand.test(commands) ? 'checking' : undefined;
}

function stepOf(tool, input) {
  if (input.description) return input.description;
  if (tool === 'Bash') return `Running ${input.command.split('\n')[0]}`;
  if (input.file_path) return `${tool === 'Read' ? 'Reading' : 'Editing'} ${basename(input.file_path)}`;
  return `Using ${tool.split('__').at(-1).replaceAll('_', ' ')}`;
}

/** The last thing the session said, in its own words. */
async function latestNote() {
  const transcript = await readFile(event.transcript_path, 'utf8').catch(() => '');
  for (const line of transcript.split('\n').reverse()) {
    if (!line.includes('"type":"text"')) continue;
    const { type, message } = JSON.parse(line);
    const said = type === 'assistant' && message.content.findLast((part) => part.type === 'text')?.text.trim();
    if (said) return said;
  }
  return undefined;
}

const event = JSON.parse(await text(process.stdin));
const request = feedbackClient({
  urls: requireEnv('FEEDBACK_URLS'),
  password: requireEnv('FEEDBACK_PASSWORD'),
});
const report = (part, body) => request('POST', `/feedback/${process.argv[2]}/${part}`, body);

/** What the user typed into the session; null for what the machine put there. */
function typedByUser(prompt) {
  const typed = prompt.replace(/<!--[\s\S]*?-->/g, '').trim();
  const isFromMachine = /^(<[a-z]|Another Claude session sent|\/\w+$)/.test(typed)
    || typed.includes(`Feedback id: ${process.argv[2]}`) || typed.includes('The user answered from Workbench.')
    || typed.includes(tellOfFollowUp);
  return typed && !isFromMachine ? typed : null;
}

async function reportSaid() {
  if (event.hook_event_name === 'UserPromptSubmit') {
    const text = typedByUser(event.prompt);
    if (text) await report('conversation', { from: 'user', text });
    return;
  }
  const { answers } = event.tool_response ?? {};
  for (const [question, text] of Object.entries(answers ?? event.tool_input.answers ?? {})) {
    if (text) await report('conversation', { from: 'user', question, text });
  }
}

async function reportProgress() {
  const isStop = event.hook_event_name === 'Stop';
  const reply = event.last_assistant_message?.trim();
  const note = isStop ? reply : await latestNote();
  const step = isStop ? 'Stopped without resolving it' : stepOf(event.tool_name, event.tool_input);
  const feedback = await (await report('progress', {
    stage: isStop ? undefined : stageOf(event.tool_name, event.tool_input),
    step: step.slice(0, maxStepLength),
    note: note?.slice(-maxNoteLength),
    hasStopped: isStop,
  })).json();
  if (isStop && reply) await report('conversation', { from: 'claude', text: reply });
  if (unreadFollowUps(feedback).length === 0) return;
  if (!isStop) {
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: event.hook_event_name, additionalContext: tellOfFollowUp } }));
  } else if (!event.stop_hook_active) {
    // Exit code 2 wakes the idle session and shows it this. Once: a session that
    // stops again without reading leaves the follow-up to a new one.
    process.stderr.write(tellOfFollowUp);
    process.exitCode = 2;
  }
}

// What is reported is only for show: an unreachable service must not disturb the
// session. A follow-up it could not be told of holds up its resolve_feedback.
await (['UserPromptSubmit', 'PostToolUse'].includes(event.hook_event_name) ? reportSaid() : reportProgress()).catch(() => {});
