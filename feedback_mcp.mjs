#!/usr/bin/env node
// Stdio MCP server for Claude Code: works through the feedback that apps sent to
// server.mjs. Runs wherever Claude Code does.
// Takes the settings listed in feedback_client.mjs.
import { readFile } from 'node:fs/promises';
import { feedbackClient, requireEnv } from './feedback_client.mjs';
import { runStdioMcpServer } from './stdio_mcp.mjs';

const request = feedbackClient({
  urls: requireEnv('FEEDBACK_URLS'),
  password: requireEnv('FEEDBACK_PASSWORD'),
});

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
        const imageBlock = async (route) => ({
          type: 'image',
          data: Buffer.from(await (await request('GET', `${path}/${route}`)).arrayBuffer()).toString('base64'),
          mimeType: 'image/png',
        });
        if (feedback.screenshotMarkup) {
          content.push(textBlock(
            'The user marked up the screenshot. Coordinates are pixels of the first image; ' +
              'croppedFrom places that image on the full screen.\n' +
              JSON.stringify(feedback.screenshotMarkup),
          ));
        }
        if (feedback.hasScreenshot) content.push(await imageBlock('screenshot'));
        if (feedback.hasMarkedScreenshot) {
          content.push(textBlock('The same image with the numbered marks drawn on it:'));
          content.push(await imageBlock('marked-screenshot'));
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
          resolution: { type: 'string', description: 'What was done about it, in a sentence. The user reads it in the app.' },
          beforeScreenshotPath: {
            type: 'string',
            description:
              'PNG file of what was wrong, when the fix shows on screen. Leave out if the screenshot ' +
              'sent with the feedback already shows it. Never capture an app the user forbids capturing.',
          },
          afterScreenshotPath: {
            type: 'string',
            description: 'PNG file of the same view once fixed, such as one taken while checking it. Shown beside the before.',
          },
        },
        required: ['id', 'resolution'],
        additionalProperties: false,
      },
      async run({ id, resolution, beforeScreenshotPath, afterScreenshotPath }) {
        const path = `/feedback/${encodeURIComponent(id)}/resolve`;
        const base64Of = async (file) => file && (await readFile(file)).toString('base64');
        const body = {
          resolution,
          beforeScreenshotPngBase64: await base64Of(beforeScreenshotPath),
          afterScreenshotPngBase64: await base64Of(afterScreenshotPath),
        };
        return { content: [textBlock(describe(await (await request('POST', path, body)).json()))] };
      },
    },
  ],
});
