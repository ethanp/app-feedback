#!/usr/bin/env node
// Claude Code hook for a session started for one piece of feedback: tells the
// service what the session is doing, so the app can show it while it waits.
// start_sessions.mjs registers it on PreToolUse and Stop for that session only.
//
//   progress_hook.mjs <feedback id>
//
// Takes the settings listed in feedback_client.mjs.
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { text } from 'node:stream/consumers';
import { feedbackClient, requireEnv } from './feedback_client.mjs';

const maxStepLength = 120;
const maxNoteLength = 600;

/**
 * The stage a tool call shows the session has reached, or undefined when it says
 * nothing about that (reading and searching happen in every stage).
 */
function stageOf(tool, input) {
  if (['Edit', 'Write', 'NotebookEdit'].includes(tool)) return 'fixing';
  if (tool === 'mcp__workbench__deploy') return 'shipping';
  const command = tool === 'Bash' ? input.command : '';
  if (/\bgit\b[^\n;&|]*\b(commit|push)\b|workbench deploy|deploy\.sh/.test(command)) return 'shipping';
  if (/\bflutter (test|analyze)\b|\bnode --test\b/.test(command)) return 'checking';
  return undefined;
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
const progress =
  event.hook_event_name === 'Stop'
    ? { step: 'Stopped without resolving it', note: event.last_assistant_message?.trim() }
    : {
        stage: stageOf(event.tool_name, event.tool_input),
        step: stepOf(event.tool_name, event.tool_input),
        note: await latestNote(),
      };
progress.step = progress.step.slice(0, maxStepLength);
progress.note = progress.note?.slice(-maxNoteLength);
// Progress is only for show: an unreachable service must not disturb the session.
await request('POST', `/feedback/${process.argv[2]}/progress`, progress).catch(() => {});
