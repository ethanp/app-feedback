#!/usr/bin/env node
// Stdio MCP server for Claude Code: works through the feedback that apps sent to
// server.mjs. Runs wherever Claude Code does.
//
//   FEEDBACK_URLS        where the service answers, most preferred first, such
//                        as "http://server.lan:3005 http://server.vpn:3005"
//   FEEDBACK_READER_KEY  base64url key of the service's READER_APP
import { runStdioMcpServer } from './stdio_mcp.mjs';
import { readAudience, signToken } from './feedback_tokens.mjs';

const routeTimeoutMs = 2_000;
const requestTimeoutMs = 30_000;

const baseUrls = requireEnv('FEEDBACK_URLS').split(/\s+/);
const readerKey = Buffer.from(requireEnv('FEEDBACK_READER_KEY'), 'base64url');

function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (value) return value;
  console.error(`Set ${name}. See the README.`);
  process.exit(1);
}

/** The first URL that answers. Asked on every call: a laptop changes networks. */
async function reachableBaseUrl() {
  for (const baseUrl of baseUrls) {
    try {
      const health = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(routeTimeoutMs) });
      if (health.ok) return baseUrl;
    } catch {}
  }
  throw new Error('The feedback service did not answer at any of its addresses.');
}

async function request(method, path, body) {
  const token = signToken({ key: readerKey, audience: readAudience });
  const response = await fetch(`${await reachableBaseUrl()}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}` },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
  if (!response.ok) throw new Error((await response.json()).error);
  return response;
}

const textBlock = (text) => ({ type: 'text', text });

function describe(feedback) {
  return [
    `${feedback.id}`,
    `${feedback.app} on ${feedback.platform}, sent ${new Date(feedback.sentAt).toLocaleString()}` +
      (feedback.hasScreenshot ? ', with a screenshot' : ''),
    feedback.message || '(no message)',
    ...(feedback.startedAt && !feedback.resolvedAt
      ? [`In progress since ${new Date(feedback.startedAt).toLocaleString()}`]
      : []),
    ...(feedback.resolvedAt
      ? [`Resolved ${new Date(feedback.resolvedAt).toLocaleString()}: ${feedback.resolution}`]
      : []),
  ].join('\n');
}

const idProperty = { type: 'string', description: 'Id from list_feedback.' };

runStdioMcpServer({
  serverName: 'feedback',
  version: '1.0.0',
  instructions:
    'Feedback the user sent from inside their own apps while using them. Call list_feedback when ' +
    'asked about feedback, then get_feedback to see the screenshot before changing anything. ' +
    'Call start_feedback when you begin on an item: it then reads as in progress, so the user and other ' +
    'sessions can see it is taken. ' +
    'Resolve an item only once its fix is made and checked, or the user says to drop it.',
  tools: [
    {
      name: 'list_feedback',
      description: 'List feedback sent from the apps, oldest first. Screenshots come from get_feedback.',
      inputSchema: {
        type: 'object',
        properties: {
          app: { type: 'string', description: 'Only this app, by the name in the listing.' },
          status: { type: 'string', enum: ['open', 'resolved', 'all'], description: 'Default open: waiting or in progress.' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      async run({ app, status = 'open' }) {
        const query = new URLSearchParams({ status, ...(app ? { app } : {}) });
        const { feedback } = await (await request('GET', `/feedback?${query}`)).json();
        if (feedback.length === 0) return { content: [textBlock('No feedback.')] };
        return { content: [textBlock(feedback.map(describe).join('\n\n'))] };
      },
    },
    {
      name: 'get_feedback',
      description: 'One piece of feedback with its screenshot.',
      inputSchema: {
        type: 'object', properties: { id: idProperty }, required: ['id'], additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      async run({ id }) {
        const path = `/feedback/${encodeURIComponent(id)}`;
        const feedback = await (await request('GET', path)).json();
        const content = [textBlock(describe(feedback))];
        if (feedback.hasScreenshot) {
          const screenshot = Buffer.from(await (await request('GET', `${path}/screenshot`)).arrayBuffer());
          content.push({ type: 'image', data: screenshot.toString('base64'), mimeType: 'image/png' });
        }
        return { content };
      },
    },
    {
      name: 'start_feedback',
      description:
        'Mark feedback as in progress, before working on it. If it already says in progress, another ' +
        'session may be on it: ask the user before taking it over.',
      inputSchema: {
        type: 'object', properties: { id: idProperty }, required: ['id'], additionalProperties: false,
      },
      async run({ id }) {
        const path = `/feedback/${encodeURIComponent(id)}/start`;
        return { content: [textBlock(describe(await (await request('POST', path)).json()))] };
      },
    },
    {
      name: 'resolve_feedback',
      description: 'Close feedback once it is dealt with, so later sessions no longer see it as open.',
      inputSchema: {
        type: 'object',
        properties: {
          id: idProperty,
          resolution: { type: 'string', description: 'What was done about it, in a sentence.' },
        },
        required: ['id', 'resolution'],
        additionalProperties: false,
      },
      async run({ id, resolution }) {
        const path = `/feedback/${encodeURIComponent(id)}/resolve`;
        return { content: [textBlock(describe(await (await request('POST', path, { resolution })).json()))] };
      },
    },
  ],
});
