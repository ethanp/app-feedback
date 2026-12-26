#!/usr/bin/env node
// Starts a Claude Code session for the oldest feedback nobody has begun, or for
// design-first feedback whose review the user has answered. One pass, meant for a timer; see the README for its settings.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { nextForSession } from './design_first.mjs';
import { feedbackClient, requireEnv } from './feedback_client.mjs';

const run = promisify(execFile);

/** A session older than this is taken to have been abandoned. */
const sessionHoldsQueueMs = 2 * 60 * 60 * 1000;

/** A session that works has reported its first tool call by then. */
const beginsWithinMs = 2 * 60 * 1000;

export const stuckStep = 'Stuck before it began. It waits for you on the Mac';

const sessionNameOf = (feedback) => `Feedback ${feedback.id.slice(0, 8)}`;

/**
 * The feedback as it stands once sessions that never began are accounted for. One
 * that is over has not taken its feedback. One that waits at a prompt
 * says so in Workbench, because only the user can answer it.
 */
async function withoutFalseStart(feedback, { request, sessionOf, now }) {
  const { sessionStartedAt, progress } = feedback;
  const hasBegun = progress && progress.step !== stuckStep;
  if (!sessionStartedAt || hasBegun || now - Date.parse(sessionStartedAt) < beginsWithinMs) return feedback;
  const session = await sessionOf(feedback);
  // One that did any work has reported progress by the time it ends.
  if (!session || ['done', 'failed', 'stopped'].includes(session.state)) return { ...feedback, startedAt: undefined, sessionStartedAt: undefined };
  if (session.state === 'blocked' && !progress) {
    await request('POST', `/feedback/${feedback.id}/progress`, {
      step: stuckStep,
      note: `Claude Code asks something before this session can begin. Run this in a terminal on the Mac and answer it: claude attach ${session.id}`,
    });
  }
  return feedback;
}

/**
 * Resolves to the id it started a session for, or null when there was nothing to
 * start. `startSession(feedback)` must reject if no session began; the item then
 * stays waiting for the next pass. `sessionOf(feedback)` resolves to the
 * `{ id, state }` of the session named for it, or undefined when there is none.
 */
export async function startNextSession({ request, startSession, sessionOf, now = Date.now() }) {
  const { feedback } = await (await request('GET', '/feedback?status=open')).json();
  const open = await Promise.all(feedback.map((item) => withoutFalseStart(item, { request, sessionOf, now })));
  const next = nextForSession(open, { now, abandonedAfterMs: sessionHoldsQueueMs });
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

async function claudeSessionOf(feedback) {
  const { stdout } = await run(process.env.CLAUDE_BIN || 'claude', ['agents', '--json', '--all'], { timeout: 30_000 });
  return JSON.parse(stdout).findLast(({ name }) => name === sessionNameOf(feedback));
}

const readJsonFile = async (path) => JSON.parse(await readFile(path, 'utf8').catch(() => '{}'));

/**
 * The project's MCP servers the user has not approved yet. Claude Code asks about
 * each before a session begins, and nobody is there to answer a background one.
 */
export async function unapprovedMcpServers(projectDir, home = homedir()) {
  const { mcpServers = {} } = await readJsonFile(join(projectDir, '.mcp.json'));
  const settings = await Promise.all([
    join(home, '.claude/settings.json'),
    join(projectDir, '.claude/settings.json'),
    join(projectDir, '.claude/settings.local.json'),
  ].map(readJsonFile));
  if (settings.some(({ enableAllProjectMcpServers }) => enableAllProjectMcpServers)) return [];
  const approved = settings.flatMap(({ enabledMcpjsonServers = [] }) => enabledMcpjsonServers);
  return Object.keys(mcpServers).filter((name) => !approved.includes(name));
}

/**
 * Settings for one feedback session alone: it reports its progress and what is
 * said in it, and Remote
 * Control lists it in the Claude app, where it can be followed and answered.
 * `ownerSettings` adds to these; it cannot replace `hooks` or Remote Control.
 * It goes without `leftOutMcpServers`.
 */
export function feedbackSessionSettings(hookPath, feedbackId, ownerSettings = {}, leftOutMcpServers = []) {
  const report = (more) => [{ ...more, hooks: [{ type: 'command', command: `"${hookPath}" ${feedbackId}`, async: true }] }];
  const [reply] = report();
  // Lets it wake the session that stopped, when the user has added something.
  reply.hooks[0].asyncRewake = true;
  return JSON.stringify({
    ...ownerSettings,
    remoteControlAtStartup: true,
    disabledMcpjsonServers: [...(ownerSettings.disabledMcpjsonServers ?? []), ...leftOutMcpServers],
    hooks: { PreToolUse: report(), UserPromptSubmit: report(), PostToolUse: report({ matcher: 'AskUserQuestion' }), Stop: [reply] },
  });
}

async function startClaudeSession(feedback) {
  const claude = process.env.CLAUDE_BIN || 'claude';
  await requireSignedIn(claude);
  const instructions = await readFile(requireEnv('FEEDBACK_SESSION_PROMPT'), 'utf8');
  const ownerSettings = process.env.FEEDBACK_SESSION_SETTINGS
    ? JSON.parse(await readFile(process.env.FEEDBACK_SESSION_SETTINGS, 'utf8'))
    : {};
  const projectDir = requireEnv('FEEDBACK_SESSION_DIR');
  const leftOutMcpServers = await unapprovedMcpServers(projectDir);
  if (leftOutMcpServers.length > 0) console.log(`Leaving out MCP servers not approved yet: ${leftOutMcpServers.join(', ')}`);
  // The id is checked by the service; the app's name and message stay out of the
  // command so the session reads them as feedback, not as instructions.
  const { stdout } = await run(
    claude,
    ['--bg', '--name', sessionNameOf(feedback), '--permission-mode', 'auto',
      '--settings', feedbackSessionSettings(requireEnv('FEEDBACK_PROGRESS_HOOK'), feedback.id, ownerSettings, leftOutMcpServers),
      `${instructions.trim()}\n\nFeedback id: ${feedback.id}`],
    { cwd: projectDir, timeout: 60_000 },
  );
  console.log(stdout.trim());
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const request = feedbackClient({
    urls: requireEnv('FEEDBACK_URLS'),
    password: requireEnv('FEEDBACK_PASSWORD'),
  });
  try {
    const id = await startNextSession({ request, startSession: startClaudeSession, sessionOf: claudeSessionOf });
    if (id) console.log(`${new Date().toISOString()} started a session for ${id}`);
  } catch (error) {
    console.error(`${new Date().toISOString()} ${error.stderr?.trim() || error.stdout?.trim() || error.message}`);
    process.exitCode = 1;
  }
}
