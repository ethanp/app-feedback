// Receives feedback (a message, often with a screenshot) from apps and hands it
// to Claude Code through feedback_mcp.mjs.
//
//   PUT  /feedback/<uuid>              an app sends; repeating it is harmless
//   GET  /feedback?status=open&app=x   list, oldest first; open means
//                                      not resolved, so it includes started
//   GET  /feedback/<uuid>              one
//   GET  /feedback/<uuid>/screenshot   PNG
//   POST /feedback/<uuid>/start        work on it began
//   POST /feedback/<uuid>/resolve      { resolution }
//   GET  /health                      no password
//
// Everything else needs `Authorization: Bearer <FEEDBACK_PASSWORD>`.
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { FeedbackStore } from './feedback_store.mjs';

const maxBodyBytes = 20 * 1024 * 1024;
const maxMessageLength = 10_000;
const maxAppNameLength = 100;
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const feedbackPath =
  /^\/feedback\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\/screenshot|\/start|\/resolve)?$/;

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Equal length whatever the text, which timingSafeEqual requires. */
const digestOf = (text) => createHash('sha256').update(text).digest();

/** @param {{ store: FeedbackStore, password: string }} options */
export function createFeedbackServer({ store, password }) {
  const expectedAuthorization = digestOf(`Bearer ${password}`);

  function requirePassword(request) {
    const given = digestOf(request.headers.authorization ?? '');
    if (!timingSafeEqual(given, expectedAuthorization)) throw new RequestError(401, 'Wrong password');
  }

  async function receive(request, id) {
    const { app, message, sentAt, platform, screenshotPngBase64 } = await readJson(request);
    if (typeof app !== 'string' || !app.trim() || app.length > maxAppNameLength) {
      throw new RequestError(400, `app must be a name of at most ${maxAppNameLength} characters`);
    }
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
      return sendJson(response, 200, { ok: true });
    }
    requirePassword(request);
    if (request.method === 'GET' && pathname === '/feedback') {
      return sendJson(response, 200, await list(searchParams));
    }

    const [, id, part] = pathname.match(feedbackPath) ?? [];
    const action = id && `${request.method} ${part ?? ''}`;
    if (action === 'PUT ') return sendJson(response, 200, await receive(request, id));
    if (!['GET ', 'GET /screenshot', 'POST /start', 'POST /resolve'].includes(action)) {
      throw new RequestError(404, 'Not found');
    }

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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 3005);
  const password = process.env.FEEDBACK_PASSWORD;
  if (!password) {
    console.error('Set FEEDBACK_PASSWORD');
    process.exit(1);
  }
  createFeedbackServer({
    store: new FeedbackStore(process.env.FEEDBACK_ROOT ?? '/data'),
    password,
  }).listen(port, () => console.log(`App feedback listening on port ${port}`));
}
