// Receives feedback (a message, often with a screenshot) from apps and hands it
// to Claude Code through feedback_mcp.mjs.
//
//   PUT  /feedback/<uuid>              an app sends; repeating it is harmless
//   GET  /feedback?status=open&app=x   reader: list, oldest first; open means
//                                      not resolved, so it includes started
//   GET  /feedback/<uuid>              reader: one
//   GET  /feedback/<uuid>/screenshot   reader: PNG
//   POST /feedback/<uuid>/start        reader: work on it began
//   POST /feedback/<uuid>/resolve      reader: { resolution }
//   GET  /health
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { FeedbackStore } from './feedback_store.mjs';
import { appThatSigned, readAudience, sendAudience } from './feedback_tokens.mjs';

const maxBodyBytes = 20 * 1024 * 1024;
const maxMessageLength = 10_000;
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const feedbackPath =
  /^\/feedback\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\/screenshot|\/start|\/resolve)?$/;

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * Only the key of `readerApp` reads, so a key taken from any other app can only
 * send.
 * @param {{ store: FeedbackStore, keysByApp: Map<string, Buffer>, readerApp: string }} options
 */
export function createFeedbackServer({ store, keysByApp, readerApp }) {
  function requireApp(request, audience) {
    const token = request.headers.authorization?.replace(/^Bearer /, '');
    const app = appThatSigned({ token, audience, keysByApp });
    if (!app) throw new RequestError(401, 'Not signed by a known app');
    return app;
  }

  function requireReader(request) {
    if (requireApp(request, readAudience) !== readerApp) {
      throw new RequestError(403, `Only ${readerApp} reads feedback`);
    }
  }

  async function receive(request, id) {
    const app = requireApp(request, sendAudience);
    const { message, sentAt, platform, screenshotPngBase64 } = await readJson(request);
    if (typeof message !== 'string' || message.length > maxMessageLength) {
      throw new RequestError(400, `message must be text of at most ${maxMessageLength} characters`);
    }
    if (typeof sentAt !== 'string' || Number.isNaN(Date.parse(sentAt))) {
      throw new RequestError(400, 'sentAt must be an ISO 8601 time');
    }
    if (typeof platform !== 'string') throw new RequestError(400, 'platform is required');
    const screenshot = screenshotPngBase64 ? Buffer.from(screenshotPngBase64, 'base64') : null;
    if (screenshot && !screenshot.subarray(0, 8).equals(pngSignature)) {
      throw new RequestError(400, 'screenshotPngBase64 must be a PNG');
    }
    if (!message.trim() && !screenshot) {
      throw new RequestError(400, 'Send a message, a screenshot, or both');
    }
    await store.save(
      {
        id,
        app,
        message,
        sentAt: new Date(sentAt).toISOString(),
        platform,
        hasScreenshot: screenshot !== null,
      },
      screenshot,
    );
    console.log(`[${app}] feedback ${id} from ${platform}`);
    return { ok: true };
  }

  async function list(query) {
    const status = query.get('status') ?? 'open';
    const app = query.get('app');
    const feedback = await store.all();
    return {
      feedback: feedback.filter(
        (item) =>
          (!app || item.app === app) &&
          (status === 'all' || (status === 'resolved') === Boolean(item.resolvedAt)),
      ),
    };
  }

  async function answer(request, response) {
    const { pathname, searchParams } = new URL(request.url, 'http://feedback');
    if (request.method === 'GET' && pathname === '/health') {
      return sendJson(response, 200, { ok: true, apps: [...keysByApp.keys()] });
    }
    if (request.method === 'GET' && pathname === '/feedback') {
      requireReader(request);
      return sendJson(response, 200, await list(searchParams));
    }

    const [, id, part] = pathname.match(feedbackPath) ?? [];
    const action = id && `${request.method} ${part ?? ''}`;
    if (action === 'PUT ') return sendJson(response, 200, await receive(request, id));
    if (!['GET ', 'GET /screenshot', 'POST /start', 'POST /resolve'].includes(action)) {
      throw new RequestError(404, 'Not found');
    }

    requireReader(request);
    if (action === 'GET /screenshot') {
      const screenshot = await store.screenshotOf(id);
      if (!screenshot) throw new RequestError(404, `No screenshot for ${id}`);
      response.writeHead(200, { 'Content-Type': 'image/png' }).end(screenshot);
      return;
    }
    let feedback = await store.find(id);
    if (!feedback) throw new RequestError(404, `No feedback ${id}`);
    if (action === 'POST /start') {
      if (feedback.resolvedAt) throw new RequestError(409, 'Already resolved');
      feedback = await store.start(id);
    } else if (action === 'POST /resolve') {
      feedback = await store.resolve(id, String((await readJson(request)).resolution ?? ''));
    }
    sendJson(response, 200, feedback);
  }

  return createServer(async (request, response) => {
    try {
      await answer(request, response);
    } catch (error) {
      if (!(error instanceof RequestError)) console.error(error);
      // The rest of a refused body is never read, so the connection cannot be reused.
      response.setHeader('Connection', 'close');
      sendJson(response, error.status ?? 500, { error: error.status ? error.message : 'Server error' });
    }
  });
}

function sendJson(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

async function readJson(request) {
  const chunks = [];
  let byteCount = 0;
  for await (const chunk of request) {
    byteCount += chunk.length;
    if (byteCount > maxBodyBytes) throw new RequestError(413, 'Feedback is too large');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (body && typeof body === 'object') return body;
  } catch {}
  throw new RequestError(400, 'Body must be a JSON object');
}

/** `APP_KEY_WORKOUTS=<base64url key>` for each app; the name is lowercased. */
function keysByAppFromEnv() {
  const keysByApp = new Map();
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith('APP_KEY_') || !value) continue;
    keysByApp.set(name.slice('APP_KEY_'.length).toLowerCase(), Buffer.from(value, 'base64url'));
  }
  return keysByApp;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 3005);
  const keysByApp = keysByAppFromEnv();
  const readerApp = process.env.READER_APP;
  if (!keysByApp.has(readerApp)) {
    console.error('READER_APP must name an app that has an APP_KEY_<APP>');
    process.exit(1);
  }
  createFeedbackServer({
    store: new FeedbackStore(process.env.FEEDBACK_ROOT ?? '/data'),
    keysByApp,
    readerApp,
  }).listen(port, () => {
    console.log(`App feedback listening on port ${port} for ${[...keysByApp.keys()].join(', ')}`);
  });
}
