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
//   POST /feedback/<uuid>/progress     { stage?, step, note?, hasStopped? } what
//                                      the session on it is doing
//   POST /feedback/<uuid>/resolve      { resolution, changeSummary?,
//                                      beforeScreenshotPngBase64?,
//                                      afterScreenshotPngBase64? } what was done,
//                                      in full and in one short sentence for
//                                      lists, with PNGs of the fix when it shows
//   POST /feedback/<uuid>/review       { kind: design | build, question, context?,
//                                      options: [{ label, description? }],
//                                      pictures: [{ label, option?, data }] }
//                                      asks the user about design-first feedback;
//                                      listed and answered under /questions, by
//                                      the feedback's own id
//   PUT  /feedback/<uuid>/follow-ups/<uuid>
//                                      { text, sentAt, pictures: [{ pngBase64,
//                                      markedPngBase64?, markup? }] } the user
//                                      adds to it, at any time; reopens it when
//                                      resolved. Repeating it is harmless
//   POST /feedback/<uuid>/read         { messageIds } a session was told of these
//   POST /feedback/<uuid>/conversation { from: user | claude, text, question? }
//                                      what was said in its session
//   GET  /feedback/<uuid>/pictures/<file>
//                                      one of its reviews or conversation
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
import { spokenQuestion, unreadFollowUps } from './conversation.mjs';
import { designCount, designFirstStep, openReview, questionOfReview, queuedBehind, shipIt } from './design_first.mjs';
import { FeedbackStore } from './feedback_store.mjs';
import { QuestionBoard } from './question_board.mjs';

// Marked-up pictures arrive twice, clean and marked, and a follow-up can have several.
const maxBodyBytes = 100 * 1024 * 1024;
const maxMessageLength = 10_000;
const maxAppNameLength = 100;
// What a phone's list shows whole, in two lines.
const maxChangeSummaryLength = 90;
const maxFollowUpPictures = 6;
const progressStages = ['reading', 'fixing', 'checking', 'shipping'];
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const feedbackPath =
  /^\/feedback\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\/screenshot|\/marked-screenshot|\/start|\/progress|\/resolve|\/review|\/read|\/conversation|\/before-screenshot|\/after-screenshot)?$/;

const picturePath = /^\/feedback\/([0-9a-f-]{36})\/pictures\/((?:review|message)_[0-9a-f-]{36}_\d{1,2}(?:_marked)?)$/;

const followUpPath =
  /^\/feedback\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/follow-ups\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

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
    const { app, message, sentAt, platform, screenshotPngBase64, markedScreenshotPngBase64, screenshotMarkup, designFirst } =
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
        ...(designFirst === true ? { designFirst } : {}),
      },
      screenshot,
      markedScreenshot,
    );
    console.log(`[${app}] feedback ${id} from ${platform}`);
    return { ok: true };
  }

  async function receiveFollowUp(request, id, messageId) {
    const { text, sentAt, pictures = [] } = await readJson(request);
    if (typeof text !== 'string' || text.length > maxMessageLength) {
      throw new RequestError(400, `text must be text of at most ${maxMessageLength} characters`);
    }
    if (typeof sentAt !== 'string' || Number.isNaN(Date.parse(sentAt))) {
      throw new RequestError(400, 'sentAt must be an ISO 8601 time');
    }
    if (!Array.isArray(pictures) || pictures.length > maxFollowUpPictures) {
      throw new RequestError(400, `pictures must be a list of at most ${maxFollowUpPictures}`);
    }
    if (!text.trim() && pictures.length === 0) throw new RequestError(400, 'Send text, pictures, or both');
    const decoded = pictures.map(({ pngBase64, markedPngBase64, markup }) => {
      const bytes = decodePng(pngBase64, 'pngBase64');
      if (!bytes) throw new RequestError(400, 'Each picture needs its pngBase64');
      return { bytes, markedBytes: decodePng(markedPngBase64, 'markedPngBase64'), markup };
    });
    if (!(await store.find(id))) throw new RequestError(404, `No feedback ${id}`);
    await store.followUp(id, messageId, { at: new Date(sentAt).toISOString(), text: text.trim(), pictures: decoded });
    return { ok: true };
  }

  /** Keeps an answer given here with the feedback its session is on, if it is on one. */
  async function keepAnswers({ title, questions: asked }, answers) {
    const [, idStart] = title?.match(/^Feedback ([0-9a-f]{8})$/) ?? [];
    const feedback = idStart && (await store.all()).find(({ id }) => id.startsWith(idStart));
    if (!feedback) return;
    for (const prompt of asked) {
      const text = answers[prompt.question]?.trim();
      if (text) await store.say(feedback.id, { from: 'user', text, question: spokenQuestion(prompt) });
    }
  }

  async function list(query) {
    const status = query.get('status') ?? 'open';
    const app = query.get('app');
    const feedback = await store.all();
    // Of everything unresolved: another app's feedback can hold this one up.
    const queued = queuedBehind(feedback.filter(({ resolvedAt }) => !resolvedAt), { now: Date.now() });
    return {
      feedback: feedback.filter(
        (item) =>
          (!app || item.app === app) &&
          (status === 'all' || (status === 'resolved') === Boolean(item.resolvedAt)),
      ).map((item) => ({ ...withStep(item), queuedBehind: queued.get(item.id) })),
    };
  }

  /** What a session shows the user, checked. */
  async function reviewIn(request) {
    const { kind, question, context = '', options, pictures } = await readJson(request);
    const isText = (value) => typeof value === 'string' && value.trim() !== '';
    if (!['design', 'build'].includes(kind) || !isText(question) || typeof context !== 'string') {
      throw new RequestError(400, 'A review needs a kind (design or build) and a question');
    }
    if (!Array.isArray(options) || !options.every((option) => isText(option?.label)) || !Array.isArray(pictures)) {
      throw new RequestError(400, 'A review needs options with labels, and a pictures list');
    }
    const labels = new Set(options.map(({ label }) => label));
    if (kind === 'design' && (labels.size !== designCount || pictures.length !== designCount
      || !pictures.every(({ option }) => labels.delete(option)))) {
      throw new RequestError(400, `A design review needs ${designCount} designs with different names, and one picture of each`);
    }
    if (kind === 'build' && !labels.has(shipIt)) throw new RequestError(400, `A build review needs the option "${shipIt}"`);
    return {
      kind,
      question,
      context,
      options: options.map(({ label, description = '' }) => ({ label, description })),
      pictures: pictures.map(({ label, option, data }) => {
        const bytes = Buffer.from(typeof data === 'string' ? data : '', 'base64');
        if (!isText(label) || !imageType(bytes)) throw new RequestError(400, 'Each picture needs a label and a PNG or JPEG');
        return { label, option, bytes };
      }),
    };
  }

  /** The feedback with this id whose review the user has yet to answer. */
  async function inReview(id) {
    const feedback = await store.find(id);
    return feedback && openReview(feedback) ? feedback : null;
  }

  async function allQuestions() {
    const reviews = (await store.all()).filter(openReview).map(questionOfReview);
    return [...questions.open(), ...reviews].sort((a, b) => a.askedAt.localeCompare(b.askedAt));
  }

  async function questionPicture(sessionId, index) {
    const feedback = await inReview(sessionId);
    if (!feedback) return questions.picture(sessionId, index);
    const picture = openReview(feedback).pictures[index];
    return picture ? store.picture(sessionId, picture.file) : null;
  }

  /** The reply to a request under /questions, or null when there is no such route. */
  async function questionReply(request, pathname) {
    if (request.method === 'GET' && pathname === '/questions') return { questions: await allQuestions() };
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
      const reviewed = await inReview(sessionId);
      if (reviewed) {
        const answer = answers[openReview(reviewed).question]?.trim();
        if (!answer) throw new RequestError(400, 'The answer is empty');
        if (await store.answerReview(sessionId, id, answer)) return { ok: true };
      }
      const question = questions.open().find((open) => open.sessionId === sessionId);
      if (!questions.answer(sessionId, id, answers)) throw new RequestError(409, 'That question is no longer open');
      await keepAnswers(question, answers);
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
      const bytes = await questionPicture(pictureSession, Number(picture));
      if (!bytes) return sendJson(response, 404, { error: 'No such picture' });
      response.writeHead(200, { 'Content-Type': imageType(bytes), 'Content-Length': bytes.length });
      return response.end(bytes);
    }

    const reply = await questionReply(request, pathname);
    if (reply) return sendJson(response, 200, reply);

    const [, followedUpId, messageId] = pathname.match(followUpPath) ?? [];
    if (request.method === 'PUT' && messageId) {
      return sendJson(response, 200, await receiveFollowUp(request, followedUpId, messageId));
    }

    const [, picturedId, pictureFile] = pathname.match(picturePath) ?? [];
    if (request.method === 'GET' && pictureFile) {
      const bytes = await store.picture(picturedId, pictureFile);
      if (!bytes) throw new RequestError(404, 'No such picture');
      response.writeHead(200, { 'Content-Type': imageType(bytes) }).end(bytes);
      return;
    }

    const [, id, part] = pathname.match(feedbackPath) ?? [];
    const action = id && `${request.method} ${part ?? ''}`;
    if (action === 'PUT ') return sendJson(response, 200, await receive(request, id));
    if (!['GET ', 'GET /screenshot', 'GET /marked-screenshot', 'GET /before-screenshot', 'GET /after-screenshot', 'POST /start', 'POST /progress', 'POST /resolve', 'POST /review', 'POST /read', 'POST /conversation'].includes(action)) {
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
      if (openReview(feedback)) throw new RequestError(409, 'It waits for the user to answer its review');
      feedback = await store.start(id);
    } else if (action === 'POST /progress') {
      const { stage, step, note, hasStopped } = await readJson(request);
      if (typeof step !== 'string' || (stage !== undefined && !progressStages.includes(stage))) {
        throw new RequestError(400, 'Progress needs a step, and a known stage if it names one');
      }
      if (note !== undefined && typeof note !== 'string') throw new RequestError(400, 'note must be text');
      feedback = await store.progress(id, { stage, step, note, hasStopped: hasStopped === true });
    } else if (action === 'POST /read') {
      const { messageIds } = await readJson(request);
      if (!Array.isArray(messageIds)) throw new RequestError(400, 'messageIds must be a list');
      feedback = await store.read(id, messageIds);
    } else if (action === 'POST /conversation') {
      const { from, text, question } = await readJson(request);
      if (!['user', 'claude'].includes(from) || typeof text !== 'string' || !text.trim()) {
        throw new RequestError(400, 'A message needs from (user or claude) and text');
      }
      if (question !== undefined && (typeof question !== 'string' || from !== 'user')) {
        throw new RequestError(400, 'question must be text that the user answered');
      }
      feedback = await store.say(id, { from, text: text.trim().slice(0, maxMessageLength), question });
    } else if (action === 'POST /review') {
      const { kind, ...review } = await reviewIn(request);
      if (feedback.resolvedAt) throw new RequestError(409, 'Already resolved');
      if (!feedback.designFirst) throw new RequestError(409, 'The user did not ask to see designs first');
      if (kind === 'build' && !feedback.designReview?.answeredAt) throw new RequestError(409, 'The user has not picked a design yet');
      feedback = await store.askReview(id, kind, review);
    } else if (action === 'POST /resolve') {
      const { resolution, changeSummary, isDropped, beforeScreenshotPngBase64, afterScreenshotPngBase64 } = await readJson(request);
      if (typeof resolution !== 'string' || !resolution.trim()) {
        throw new RequestError(400, 'resolution must say what was done');
      }
      if (changeSummary !== undefined && (typeof changeSummary !== 'string' || !changeSummary.trim() || changeSummary.trim().length > maxChangeSummaryLength)) {
        throw new RequestError(400, `changeSummary must be one sentence of at most ${maxChangeSummaryLength} characters`);
      }
      if (!feedback.resolvedAt && !isDropped && ![null, 'ship'].includes(designFirstStep(feedback))) {
        throw new RequestError(409, 'The user has not approved what was built yet. Ask with review_build first');
      }
      feedback = await store.resolve(id, resolution.trim(), {
        changeSummary: changeSummary?.trim(),
        before: decodePng(beforeScreenshotPngBase64, 'beforeScreenshotPngBase64'),
        after: decodePng(afterScreenshotPngBase64, 'afterScreenshotPngBase64'),
      });
    }
    sendJson(response, 200, withStep(feedback));
  }

  return createServer(async (request, response) => {
    try {
      await answer(request, response);
    } catch (error) {
      if (!error.status) console.error(error);
      // The rest of a refused body is never read, so the connection cannot be reused.
      response.setHeader('Connection', 'close');
      sendJson(response, error.status ?? 500, { error: error.status ? error.message : 'Server error' });
    }
  });
}

/** What is read of design-first feedback says where it stands. */
function withStep(feedback) {
  const step = designFirstStep(feedback);
  return step ? { ...feedback, designFirstStep: step } : feedback;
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
