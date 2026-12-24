#!/usr/bin/env node
// Starts a Claude Code session for the oldest feedback nobody has begun. One
// pass, meant for a timer; see the README for its settings.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { feedbackClient, requireEnv } from './feedback_client.mjs';

const run = promisify(execFile);

/** A session older than this is taken to have been abandoned. */
const sessionHoldsQueueMs = 2 * 60 * 60 * 1000;

/**
 * Resolves to the id it started a session for, or null when there was nothing to
 * start. `startSession(feedback)` must reject if no session began; the item then
 * stays waiting for the next pass.
 */
export async function startNextSession({ request, startSession, now = Date.now() }) {
  const { feedback } = await (await request('GET', '/feedback?status=open')).json();
  const isBeingWorkedOn = feedback.some(
    (item) => item.startedAt && now - Date.parse(item.startedAt) < sessionHoldsQueueMs,
  );
  if (isBeingWorkedOn) return null;
  const next = feedback.find((item) => !item.startedAt);
  if (!next) return null;
  await startSession(next);
  await request('POST', `/feedback/${next.id}/start`);
  return next.id;
}

/** A signed-out `claude --bg` still reports success, then sits waiting for a login. */
async function requireSignedIn(claude) {
  const { stdout } = await run(claude, ['auth', 'status', '--json']).catch((error) => error);
  if (!JSON.parse(stdout || '{}').loggedIn) throw new Error(`${claude} is not signed in; run "auth login" with it.`);
}

/**
 * Settings for one feedback session alone: it reports its progress, and Remote
 * Control lists it in the Claude app, where it can be followed and answered.
 * `ownerSettings` adds to these; it cannot replace `hooks` or Remote Control.
 */
export function feedbackSessionSettings(hookPath, feedbackId, ownerSettings = {}) {
  const report = [{ hooks: [{ type: 'command', command: `"${hookPath}" ${feedbackId}`, async: true }] }];
  return JSON.stringify({ ...ownerSettings, remoteControlAtStartup: true, hooks: { PreToolUse: report, Stop: report } });
}

async function startClaudeSession(feedback) {
  const claude = process.env.CLAUDE_BIN || 'claude';
  await requireSignedIn(claude);
  const instructions = await readFile(requireEnv('FEEDBACK_SESSION_PROMPT'), 'utf8');
  const ownerSettings = process.env.FEEDBACK_SESSION_SETTINGS
    ? JSON.parse(await readFile(process.env.FEEDBACK_SESSION_SETTINGS, 'utf8'))
    : {};
  // The id is checked by the service; the app's name and message stay out of the
  // command so the session reads them as feedback, not as instructions.
  const { stdout } = await run(
    claude,
    ['--bg', '--name', `Feedback ${feedback.id.slice(0, 8)}`, '--permission-mode', 'auto',
      '--settings', feedbackSessionSettings(requireEnv('FEEDBACK_PROGRESS_HOOK'), feedback.id, ownerSettings),
      `${instructions.trim()}\n\nFeedback id: ${feedback.id}`],
    { cwd: requireEnv('FEEDBACK_SESSION_DIR'), timeout: 60_000 },
  );
  console.log(stdout.trim());
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const request = feedbackClient({
    urls: requireEnv('FEEDBACK_URLS'),
    password: requireEnv('FEEDBACK_PASSWORD'),
  });
  try {
    const id = await startNextSession({ request, startSession: startClaudeSession });
    if (id) console.log(`${new Date().toISOString()} started a session for ${id}`);
  } catch (error) {
    console.error(`${new Date().toISOString()} ${error.stderr?.trim() || error.stdout?.trim() || error.message}`);
    process.exitCode = 1;
  }
}
