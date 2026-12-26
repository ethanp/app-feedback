#!/usr/bin/env node
// Stdio MCP server for Claude Code: works through the feedback that apps sent to
// server.mjs. Runs wherever Claude Code does.
// Takes the settings listed in feedback_client.mjs.
import { readFile } from 'node:fs/promises';
import { unreadFollowUps } from './conversation.mjs';
import { designCount, shipIt } from './design_first.mjs';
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
    ...(feedback.designFirstStep && !feedback.resolvedAt ? [`Design first, at the step: ${feedback.designFirstStep}`] : []),
    ...(feedback.startedAt && !feedback.resolvedAt
      ? [`In progress since ${new Date(feedback.startedAt).toLocaleString()}`]
      : []),
    ...(feedback.resolvedAt
      ? [`Resolved ${new Date(feedback.resolvedAt).toLocaleString()}: ${feedback.resolution}`]
      : []),
  ].join('\n');
}

const nowDo = {
  design: `Make ${designCount} different designs and call review_designs. Change no app code yet.`,
  pick: 'It waits for the user to pick a design. Nothing to do.',
  build: "Build what the user's last answer asks for, without committing or deploying, then call review_build.",
  review: 'It waits for the user to review what was built. Nothing to do.',
  ship: 'The user approved the build, which sits uncommitted in the checkout. Ship it as it is, then resolve this. ' +
    'If the user has asked for a change since, make it and call review_build again instead.',
};

const base64Of = async (file) => file && (await readFile(file)).toString('base64');

/** What the user asked to see first, what they answered, and what to do now. */
async function designFirstBlocks(feedback, imageBlock) {
  const { designReview, buildReview, designFirstStep: step } = feedback;
  const blocks = [textBlock(`DESIGN FIRST. The user wants to approve a design before it is built, and the build before it ships.\nNow: ${nowDo[step]}`)];
  if (designReview?.answeredAt) {
    const { options, pictures, answer } = designReview;
    const picked = options.find(({ label }) => label === answer);
    blocks.push(textBlock(
      picked
        ? `The user picked the design "${picked.label}": ${picked.description}`
        : `The user picked none as it is, and wrote: ${answer}\nIf that settles the design, build it. If it asks for ` +
            `other ideas, call review_designs again. The designs were:\n` +
            options.map(({ label, description }) => `${label}: ${description}`).join('\n'),
    ));
    for (const { option, file } of pictures.filter(({ option }) => !picked || option === picked.label)) {
      blocks.push(textBlock(`Design "${option}":`), await imageBlock(`pictures/${file}`));
    }
  }
  if (buildReview?.answeredAt) {
    blocks.push(textBlock(`About what was built (${buildReview.context}) the user answered: ${buildReview.answer}`));
  }
  return blocks;
}

/** What was said since it was sent, with the pictures the user added. */
async function conversationBlocks({ conversation = [], resolvedAt }, imageBlock) {
  if (conversation.length === 0) return [];
  const wasReopened = !resolvedAt && conversation.some(({ kind }) => kind === 'result');
  const blocks = [textBlock(
    `WHAT WAS SAID SINCE, oldest first.${wasReopened ? ' It was resolved before, and the user reopened it with a follow-up: do what that asks.' : ''}`,
  )];
  for (const { from, kind, at, text, pictures = [] } of conversation) {
    const speaker = from === 'user' ? 'The user' : kind === 'result' ? 'Claude, resolving it' : 'Claude';
    blocks.push(textBlock(`${speaker}, ${new Date(at).toLocaleString()}: ${text}`));
    if (kind !== 'followUp') continue;
    for (const { label, file, markedFile, markup } of pictures) {
      blocks.push(textBlock(`${label} from the user${markup ? `, marked up in pixels of it: ${JSON.stringify(markup)}` : ''}`));
      blocks.push(await imageBlock(`pictures/${file}`));
      if (markedFile) blocks.push(textBlock('The same with the numbered marks drawn on it:'), await imageBlock(`pictures/${markedFile}`));
    }
  }
  return blocks;
}

const handedOver =
  'The user has it now, in Workbench. End your turn: when they answer, a new session goes on from there. ' +
  'Leave the checkout as it is.';

const idProperty = { type: 'string', description: 'Id from list_feedback.' };

runStdioMcpServer({
  serverName: 'feedback',
  version: '1.0.0',
  instructions:
    'Feedback the user sent from inside their own apps while using them. Call list_feedback when ' +
    'asked about feedback, then get_feedback to see the screenshot before changing anything. ' +
    'Call start_feedback when you begin on an item: it then reads as in progress, so the user and other ' +
    'sessions can see it is taken. ' +
    'The user can add a follow-up at any time, also to an item that was resolved, which reopens it. ' +
    'An item marked DESIGN FIRST is built only after the user picks a design, and ships only after they approve the ' +
    'build: get_feedback says which step it is at and what to do. ' +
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
      description:
        'One piece of feedback with its screenshot and what was said about it since. Marks the follow-ups it shows as read.',
      inputSchema: {
        type: 'object', properties: { id: idProperty }, required: ['id'], additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      async run({ id }) {
        const path = `/feedback/${encodeURIComponent(id)}`;
        const feedback = await (await request('GET', path)).json();
        const content = [textBlock(describe(feedback))];
        const imageBlock = async (route) => {
          const picture = await request('GET', `${path}/${route}`);
          return {
            type: 'image',
            data: Buffer.from(await picture.arrayBuffer()).toString('base64'),
            mimeType: picture.headers.get('content-type'),
          };
        };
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
        if (feedback.designFirst && !feedback.resolvedAt) content.push(...(await designFirstBlocks(feedback, imageBlock)));
        content.push(...(await conversationBlocks(feedback, imageBlock)));
        const messageIds = unreadFollowUps(feedback).map((message) => message.id);
        if (messageIds.length > 0) await request('POST', `${path}/read`, { messageIds });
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
      name: 'review_designs',
      description:
        `For DESIGN FIRST feedback: ask the user to pick one of ${designCount} designs, before any app code changes. ` +
        'Make them really different answers to the same need, not variations of one layout: different places, ' +
        'different interactions, different things put first. Each is one picture of the screen as it would look, in ' +
        "the app's own style and size, with made-up data.",
      inputSchema: {
        type: 'object',
        properties: {
          id: idProperty,
          need: {
            type: 'string',
            description: "The use case and why it matters, tied to what the app is for in the user's own words. Every design has to serve it.",
          },
          designs: {
            type: 'array',
            minItems: designCount,
            maxItems: designCount,
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', description: 'Two to four words that set it apart.' },
                idea: { type: 'string', description: 'In two short sentences: how it serves the need, and what it gives up.' },
                imagePath: { type: 'string', description: 'PNG or JPEG file.' },
              },
              required: ['name', 'idea', 'imagePath'],
              additionalProperties: false,
            },
          },
        },
        required: ['id', 'need', 'designs'],
        additionalProperties: false,
      },
      async run({ id, need, designs }) {
        await request('POST', `/feedback/${encodeURIComponent(id)}/review`, {
          kind: 'design',
          question: 'Which design should be built?',
          context: need,
          options: designs.map(({ name, idea }) => ({ label: name, description: idea })),
          pictures: await Promise.all(
            designs.map(async ({ name, imagePath }) => ({ label: name, option: name, data: await base64Of(imagePath) })),
          ),
        });
        return { content: [textBlock(handedOver)] };
      },
    },
    {
      name: 'review_build',
      description:
        'For DESIGN FIRST feedback whose design was picked: show the user what was built and checked, before it is ' +
        'committed or deployed. Call it again after changing what they asked to change.',
      inputSchema: {
        type: 'object',
        properties: {
          id: idProperty,
          summary: { type: 'string', description: 'What was built, and anything that differs from the picked design.' },
          screenshots: {
            type: 'array',
            description:
              'The finished screens: each size and state worth judging. Leave empty only for an app the user forbids ' +
              'capturing, and then describe the screens in the summary.',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string', description: 'Such as "iPhone" or "Mac, empty".' },
                imagePath: { type: 'string', description: 'PNG or JPEG file.' },
              },
              required: ['label', 'imagePath'],
              additionalProperties: false,
            },
          },
        },
        required: ['id', 'summary', 'screenshots'],
        additionalProperties: false,
      },
      async run({ id, summary, screenshots }) {
        await request('POST', `/feedback/${encodeURIComponent(id)}/review`, {
          kind: 'build',
          question: 'Is this ready to ship?',
          context: summary,
          options: [{ label: shipIt, description: 'Commit, push and deploy it. To change something first, write it below.' }],
          pictures: await Promise.all(
            screenshots.map(async ({ label, imagePath }) => ({ label, data: await base64Of(imagePath) })),
          ),
        });
        return { content: [textBlock(handedOver)] };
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
          changeSummary: {
            type: 'string',
            maxLength: 90,
            description:
              'What changed, as one short plain sentence of at most 90 characters, such as "Moved the rest ' +
              'timer under the set list." The app shows it in place of the message in its list.',
          },
          beforeScreenshotPath: {
            type: 'string',
            description:
              'PNG file of what was wrong, when the fix shows on screen. Leave out if the screenshot ' +
              'sent with the feedback already shows it. Never capture an app the user forbids capturing.',
          },
          isDropped: { type: 'boolean', description: 'True only when the user said to drop DESIGN FIRST feedback before it shipped.' },
          afterScreenshotPath: {
            type: 'string',
            description: 'PNG file of the same view once fixed, such as one taken while checking it. Shown beside the before.',
          },
        },
        required: ['id', 'resolution', 'changeSummary'],
        additionalProperties: false,
      },
      async run({ id, resolution, changeSummary, isDropped, beforeScreenshotPath, afterScreenshotPath }) {
        const path = `/feedback/${encodeURIComponent(id)}/resolve`;
        const body = {
          resolution,
          changeSummary,
          isDropped,
          beforeScreenshotPngBase64: await base64Of(beforeScreenshotPath),
          afterScreenshotPngBase64: await base64Of(afterScreenshotPath),
        };
        return { content: [textBlock(describe(await (await request('POST', path, body)).json()))] };
      },
    },
  ],
});
