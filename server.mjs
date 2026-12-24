// Receives feedback (a message, often with a screenshot) from apps and hands it
// to Claude Code through feedback_mcp.mjs.
//
//   PUT  /feedback/<uuid>              an app sends; repeating it is harmless
//   GET  /feedback?status=open&app=x   list, oldest first; open means
//                                      not resolved, so it includes started
//   GET  /feedback/<uuid>              one
//   GET  /feedback/<uuid>/screenshot   PNG, cropped as the user cropped it
//   GET  /feedback/<uuid>/marked-screenshot
//                                      the same with the user's marks drawn on
//   POST /feedback/<uuid>/start        work on it began
//   POST /feedback/<uuid>/progress     { stage?, step, note? } what the session
//                                      on it is doing
//   POST /feedback/<uuid>/resolve      { resolution, beforeScreenshotPngBase64?,
//                                      afterScreenshotPngBase64? } what was done,
//                                      with PNGs of the fix when it shows
//   GET  /feedback/<uuid>/before-screenshot
//   GET  /feedback/<uuid>/after-screenshot
//   PUT  /questions/<session uuid>     a hook posts or keeps up a question;
//                                      the reply holds its answers, once given,
//                                      and the pictures it still lacks
//   PUT  /questions/<session uuid>/pictures/<n>   { data: base64 PNG or JPEG }
//   GET  /questions/<session uuid>/pictures/<n>
//   GET  /questions                    the open ones, oldest first
//   POST /questions/<session uuid>/answer   { id, answers }
//   DELETE /questions/<session uuid>   it was dealt with in the session
//   GET  /health                      no password
//
// Everything else needs `Authorization: Bearer <FEEDBACK_PASSWORD>`.
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { FeedbackStore } from './feedback_store.mjs';
import { QuestionBoard } from './question_board.mjs';

// A marked-up screenshot arrives twice, clean and marked.
const maxBodyBytes = 40 * 1024 * 1024;
const maxMessageLength = 10_000;
const maxAppNameLength = 100;
const progressStages = ['reading', 'fixing', 'checking', 'shipping'];
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const feedbackPath =
  /^\/feedback\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\/screenshot|\/marked-screenshot|\/start|\/progress|\/resolve|\/before-screenshot|\/after-screenshot)?$/;

const questionPath =
  /^\/questions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:(\/answer)|\/pictures\/(\d{1,2}))?$/;

/** Null for anything but a PNG or JPEG. */
function imageType(bytes) {
  if (bytes.subarray(0, 4).toString('hex') === '89504e47') return 'image/png';
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  return null;
}

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Equal length whatever the text, which timingSafeEqual requires. */
const digestOf = (text) => createHash('sha256').update(text).digest();

/** The bytes of an optional base64 PNG field, or null when it was not sent. */
function decodePng(base64, field) {
  if (!base64) return null;
  const png = Buffer.from(base64, 'base64');
  if (!png.subarray(0, 8).equals(pngSignature)) throw new RequestError(400, `${field} must be a PNG`);
  return png;
}

/** @param {{ store: FeedbackStore, password: string, questions?: QuestionBoard }} options */
export function createFeedbackServer({ store, password, questions = new QuestionBoard() }) {
  const expectedAuthorization = digestOf(`Bearer ${password}`);

  function requirePassword(request) {
    const given = digestOf(request.headers.authorization ?? '');
    if (!timingSafeEqual(given, expectedAuthorization)) throw new RequestError(401, 'Wrong password');
  }

  async function receive(request, id) {
    const { app, message, sentAt, platform, screenshotPngBase64, markedScreenshotPngBase64, screenshotMarkup } =
      await readJson(request);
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
    const screenshot = decodePng(screenshotPngBase64, 'screenshotPngBase64');
    const markedScreenshot = decodePng(markedScreenshotPngBase64, 'markedScreenshotPngBase64');
    if (screenshotMarkup !== undefined && (typeof screenshotMarkup !== 'object' || !Array.isArray(screenshotMarkup?.marks))) {
      throw new RequestError(400, 'screenshotMarkup must be an object with a marks list');
    }
    if (!screenshot && (markedScreenshot || screenshotMarkup)) {
      throw new RequestError(400, 'Markup needs the screenshot it marks');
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
        ...(markedScreenshot ? { hasMarkedScreenshot: true } : {}),
        ...(screenshotMarkup ? { screenshotMarkup } : {}),
      },
      screenshot,
      markedScreenshot,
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

  /** The reply to a request under /questions, or null when there is no such route. */
  async function questionReply(request, pathname) {
    if (request.method === 'GET' && pathname === '/questions') return { questions: questions.open() };
    const [, sessionId, answerPart, pictureIndex] = pathname.match(questionPath) ?? [];
    if (!sessionId) return null;
    if (pictureIndex !== undefined) {
      if (request.method !== 'PUT') return null;
      const { data } = await readJson(request);
      const bytes = Buffer.from(typeof data === 'string' ? data : '', 'base64');
      if (!imageType(bytes)) throw new RequestError(400, 'A picture must be a PNG or JPEG');
      if (!questions.keepPicture(sessionId, Number(pictureIndex), bytes)) {
        throw new RequestError(404, 'No such picture');
      }
      return { ok: true };
    }
    if (request.method === 'PUT' && !answerPart) {
      const asked = await readJson(request);
      if (typeof asked.id !== 'string' || !Array.isArray(asked.questions) || asked.questions.length === 0) {
        throw new RequestError(400, 'A question needs an id and a questions list');
      }
      return questions.keep(sessionId, asked);
    }
    if (request.method === 'POST' && answerPart) {
      const { id, answers } = await readJson(request);
      if (!answers || typeof answers !== 'object' || Object.values(answers).some((text) => typeof text !== 'string')) {
        throw new RequestError(400, 'answers must map each question to text');
      }
      if (!questions.answer(sessionId, id, answers)) throw new RequestError(409, 'That question is no longer open');
      return { ok: true };
    }
    if (request.method === 'DELETE' && !answerPart) {
      questions.withdraw(sessionId);
      return { ok: true };
    }
    return null;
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

    const [, pictureSession, , picture] = pathname.match(questionPath) ?? [];
    if (request.method === 'GET' && picture !== undefined) {
      const bytes = questions.picture(pictureSession, Number(picture));
      if (!bytes) return sendJson(response, 404, { error: 'No such picture' });
      response.writeHead(200, { 'Content-Type': imageType(bytes), 'Content-Length': bytes.length });
      return response.end(bytes);
    }

    const reply = await questionReply(request, pathname);
    if (reply) return sendJson(response, 200, reply);

    const [, id, part] = pathname.match(feedbackPath) ?? [];
    const action = id && `${request.method} ${part ?? ''}`;
    if (action === 'PUT ') return sendJson(response, 200, await receive(request, id));
    if (!['GET ', 'GET /screenshot', 'GET /marked-screenshot', 'GET /before-screenshot', 'GET /after-screenshot', 'POST /start', 'POST /progress', 'POST /resolve'].includes(action)) {
      throw new RequestError(404, 'Not found');
    }

    const [, fixMoment] = action.match(/^GET \/(before|after)-screenshot$/) ?? [];
    if (fixMoment) {
      const screenshot = await store.fixScreenshotOf(id, fixMoment);
      if (!screenshot) throw new RequestError(404, `No ${fixMoment} screenshot for ${id}`);
      response.writeHead(200, { 'Content-Type': 'image/png' }).end(screenshot);
      return;
    }
    if (action === 'GET /screenshot' || action === 'GET /marked-screenshot') {
      const screenshot = await (part === '/screenshot' ? store.screenshotOf(id) : store.markedScreenshotOf(id));
      if (!screenshot) throw new RequestError(404, `No screenshot for ${id}`);
      response.writeHead(200, { 'Content-Type': 'image/png' }).end(screenshot);
      return;
    }
    let feedback = await store.find(id);
    if (!feedback) throw new RequestError(404, `No feedback ${id}`);
    if (action === 'POST /start') {
      if (feedback.resolvedAt) throw new RequestError(409, 'Already resolved');
      feedback = await store.start(id);
    } else if (action === 'POST /progress') {
      const { stage, step, note } = await readJson(request);
      if (typeof step !== 'string' || (stage !== undefined && !progressStages.includes(stage))) {
        throw new RequestError(400, 'Progress needs a step, and a known stage if it names one');
      }
      if (note !== undefined && typeof note !== 'string') throw new RequestError(400, 'note must be text');
      feedback = await store.progress(id, { stage, step, note });
    } else if (action === 'POST /resolve') {
      const { resolution, beforeScreenshotPngBase64, afterScreenshotPngBase64 } = await readJson(request);
      if (typeof resolution !== 'string' || !resolution.trim()) {
        throw new RequestError(400, 'resolution must say what was done');
      }
      feedback = await store.resolve(id, resolution.trim(), {
        before: decodePng(beforeScreenshotPngBase64, 'beforeScreenshotPngBase64'),
        after: decodePng(afterScreenshotPngBase64, 'afterScreenshotPngBase64'),
      });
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
