import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { unreadFollowUps, withExchange, withMessage } from './conversation.mjs';
import { openReview } from './design_first.mjs';

/** Work cannot be handed over before the session has read what the user added. */
export class UnreadFollowUp extends Error {
  status = 409;

  constructor() {
    super('The user added a follow-up. Read it with get_feedback and do what it asks first');
  }
}

/** Said for a follow-up that is only pictures. */
const picturesOnly = 'See the pictures.';

/**
 * Feedback on disk, one folder each: `<id>/feedback.json`, plus
 * `<id>/screenshot.png` when one was sent and `<id>/marked_screenshot.png` when
 * the user marked it, `<id>/review_*` for the pictures of its reviews and
 * `<id>/message_*` for those of its conversation. A folder without feedback.json is a
 * save that never finished and does not count as feedback.
 */
export class FeedbackStore {
  // Settles when the latest change has been written.
  #changes = Promise.resolve();

  constructor(root) {
    this.root = root;
  }

  /** Keeps the first save of an id, so a sender that missed the reply can send again. */
  async save(feedback, screenshot, markedScreenshot) {
    if (await this.find(feedback.id)) return;
    await mkdir(join(this.root, feedback.id), { recursive: true });
    if (screenshot) await writeFile(this.#screenshotPath(feedback.id), screenshot);
    if (markedScreenshot) await writeFile(this.#markedScreenshotPath(feedback.id), markedScreenshot);
    await this.#write(feedback);
  }

  /** Oldest first. */
  async all() {
    const folders = await readdir(this.root, { withFileTypes: true });
    const found = await Promise.all(
      folders.filter((entry) => entry.isDirectory()).map((entry) => this.find(entry.name)),
    );
    return found.filter(Boolean).sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  }

  async find(id) {
    const json = await readOrNull(join(this.root, id, 'feedback.json'));
    return json && JSON.parse(json);
  }

  screenshotOf(id) {
    return readOrNull(this.#screenshotPath(id));
  }

  markedScreenshotOf(id) {
    return readOrNull(this.#markedScreenshotPath(id));
  }

  /**
   * A session takes it, now. `startedAt` stays when the first one did;
   * `sessionStartedAt` moves, since that session may have been abandoned.
   */
  start(id) {
    const now = new Date().toISOString();
    return this.#update(id, ({ startedAt }) => ({ startedAt: startedAt ?? now, sessionStartedAt: now, progress: undefined }));
  }

  /**
   * Hands design-first feedback to the user. `kind` is `design` or `build`;
   * asking again replaces that review, and new designs drop any build review.
   * `pictures` are `{ label, option?, bytes }`.
   */
  async askReview(id, kind, { question, context, options, pictures }) {
    const reviewId = randomUUID();
    const kept = [];
    for (const [index, { label, option, bytes }] of pictures.entries()) {
      const file = `review_${reviewId}_${index}`;
      await writeFile(join(this.root, id, file), bytes);
      kept.push({ label, option, file });
    }
    const review = { id: reviewId, askedAt: new Date().toISOString(), question, context, options, pictures: kept };
    return this.#update(id, (feedback) => {
      if (unreadFollowUps(feedback).length > 0) throw new UnreadFollowUp();
      const { designReview } = feedback;
      // Shown beside what was built, to compare them.
      const picked = designReview?.pictures.find(({ option }) => option && option === designReview.answer);
      return {
        ...(kind === 'design'
          ? { designReview: review, buildReview: undefined }
          : { buildReview: { ...review, pictures: [...(picked ? [{ label: 'The design you picked', file: picked.file }] : []), ...kept] } }),
        sessionStartedAt: undefined,
        progress: undefined,
      };
    });
  }

  /** Null when that review is no longer open. */
  async answerReview(id, reviewId, answer) {
    let isTaken = false;
    const updated = await this.#update(id, (feedback) => {
      const review = openReview(feedback);
      if (review?.id !== reviewId) return {};
      isTaken = true;
      const answeredAt = new Date().toISOString();
      return {
        ...reviewAnswered(feedback, answer, answeredAt),
        conversation: withExchange(feedback.conversation, { ...exchangeOf(feedback, answer), answer, at: answeredAt }),
      };
    });
    return isTaken ? updated : null;
  }

  /**
   * Keeps what a session heard from the user or told them. Text of Claude's is
   * the reply it ended a turn with: kept when it answers the user or leaves the
   * feedback open, since otherwise the resolution or the review says the same.
   */
  say(id, { from, text, question }) {
    return this.#update(id, (feedback) => {
      const { conversation = [] } = feedback;
      if (question) return { conversation: withExchange(conversation, { question, answer: text }) };
      const isDue = from === 'user' || conversation.at(-1)?.from === 'user' || text.endsWith('?')
        || !(feedback.resolvedAt || openReview(feedback));
      return isDue ? { conversation: withMessage(conversation, { from, text }) } : {};
    });
  }

  /**
   * Adds what the user has to say since, with `pictures` of
   * `{ bytes, markedBytes?, markup? }`. Repeating a `messageId` changes nothing.
   * It answers an open review, and reopens resolved feedback, whose result then
   * becomes part of the conversation.
   */
  async followUp(id, messageId, { at, text, pictures }) {
    const kept = [];
    for (const [index, { bytes, markedBytes, markup }] of pictures.entries()) {
      const file = `message_${messageId}_${index}`;
      await writeFile(join(this.root, id, file), bytes);
      if (markedBytes) await writeFile(join(this.root, id, `${file}_marked`), markedBytes);
      kept.push({
        label: pictures.length === 1 ? 'Picture' : `Picture ${index + 1}`,
        file,
        ...(markedBytes ? { markedFile: `${file}_marked` } : {}),
        ...(markup ? { markup } : {}),
      });
    }
    const message = { id: messageId, at, from: 'user', kind: 'followUp', text: text || picturesOnly, ...(kept.length ? { pictures: kept } : {}) };
    return this.#update(id, async (feedback) => {
      const { conversation = [] } = feedback;
      if (conversation.some((said) => said.id === messageId)) return {};
      const review = openReview(feedback);
      if (review) {
        const { question, askedAt, pictures: shown } = exchangeOf(feedback, message.text);
        const asked = withMessage(conversation, { from: 'claude', text: question, at: askedAt, pictures: shown });
        return { ...reviewAnswered(feedback, message.text, at), conversation: withMessage(asked, message) };
      }
      if (!feedback.resolvedAt) {
        // It starts another round, so the stages begin again.
        const { progress } = feedback;
        return {
          conversation: withMessage(conversation, message),
          progress: progress && { ...progress, stage: 'reading' },
        };
      }
      const result = await this.#resultAsMessage(feedback);
      return {
        conversation: withMessage(withMessage(conversation, result), message),
        // The next fix has a result, a session and a review of its own.
        ...Object.fromEntries(
          ['resolvedAt', 'resolution', 'changeSummary', 'hasBeforeScreenshot', 'hasAfterScreenshot', 'startedAt', 'sessionStartedAt', 'progress', 'buildReview']
            .map((field) => [field, undefined]),
        ),
      };
    });
  }

  /** The next resolve writes over the fix's pictures, so the message has copies. */
  async #resultAsMessage({ id, resolvedAt, resolution, hasBeforeScreenshot, hasAfterScreenshot }) {
    const messageId = randomUUID();
    const pictures = [];
    for (const moment of [hasBeforeScreenshot && 'before', hasAfterScreenshot && 'after'].filter(Boolean)) {
      const file = `message_${messageId}_${pictures.length}`;
      await copyFile(this.#fixScreenshotPath(id, moment), join(this.root, id, file));
      pictures.push({ label: moment === 'before' ? 'Before' : 'After', file });
    }
    return { id: messageId, at: resolvedAt, from: 'claude', kind: 'result', text: resolution, ...(pictures.length ? { pictures } : {}) };
  }

  /** A session was told of these follow-ups. */
  read(id, messageIds) {
    return this.#update(id, ({ conversation = [] }) => ({
      conversation: conversation.map((message) => (messageIds.includes(message.id) ? { ...message, isRead: true } : message)),
    }));
  }

  /** `file` is as a picture of a review or of the conversation names it. */
  picture(id, file) {
    return readOrNull(join(this.root, id, file));
  }

  /** What the session on it reports. What is left out stays as it was. */
  progress(id, { stage, step, note, hasStopped }) {
    return this.#update(id, (feedback) => {
      // The session that asked for a review reports its own end after asking.
      if (openReview(feedback)) return {};
      const { progress } = feedback;
      // What shipped is verified too. Only more fixing takes it back.
      const isVerifyingShipped = progress?.stage === 'shipping' && stage === 'checking';
      return {
        progress: {
          stage: isVerifyingShipped ? 'shipping' : stage ?? progress?.stage ?? 'reading',
          step,
          note: note ?? progress?.note,
          ...(hasStopped ? { hasStopped } : {}),
          updatedAt: new Date().toISOString(),
        },
      };
    });
  }

  /**
   * Closes it with what was done. `pictures` holds optional `before` and `after`
   * PNGs of the fix. Resolving again rewrites the note, its summary and any picture
   * given, and keeps when it was first resolved.
   */
  async resolve(id, resolution, { changeSummary, before, after } = {}) {
    if (!(await this.find(id))) return null;
    if (unreadFollowUps(await this.find(id)).length > 0) throw new UnreadFollowUp();
    if (before) await writeFile(this.#fixScreenshotPath(id, 'before'), before);
    if (after) await writeFile(this.#fixScreenshotPath(id, 'after'), after);
    return this.#update(id, (feedback) => {
      // Again, for one that came while the pictures were being written.
      if (unreadFollowUps(feedback).length > 0) throw new UnreadFollowUp();
      return {
        resolvedAt: feedback.resolvedAt ?? new Date().toISOString(),
        resolution,
        // Left out, an earlier one goes: it may no longer say what was done.
        changeSummary,
        ...(before ? { hasBeforeScreenshot: true } : {}),
        ...(after ? { hasAfterScreenshot: true } : {}),
      };
    });
  }

  /** @param {'before' | 'after'} moment */
  fixScreenshotOf(id, moment) {
    return readOrNull(this.#fixScreenshotPath(id, moment));
  }

  /**
   * The feedback as changed, or null when there is none with that id. One change
   * at a time, so a progress report cannot write over a resolve.
   */
  #update(id, changesTo) {
    const change = this.#changes.then(async () => {
      const feedback = await this.find(id);
      if (!feedback) return null;
      const updated = { ...feedback, ...(await changesTo(feedback)) };
      await this.#write(updated);
      return updated;
    });
    this.#changes = change.catch(() => {});
    return change;
  }

  #screenshotPath(id) {
    return join(this.root, id, 'screenshot.png');
  }

  #markedScreenshotPath(id) {
    return join(this.root, id, 'marked_screenshot.png');
  }

  #fixScreenshotPath(id, moment) {
    return join(this.root, id, `${moment}_screenshot.png`);
  }

  async #write(feedback) {
    const path = join(this.root, feedback.id, 'feedback.json');
    // Renamed into place so a crash mid-write cannot leave half a file.
    await writeFile(`${path}.partial`, JSON.stringify(feedback, null, 2));
    await rename(`${path}.partial`, path);
  }
}

const reviewAnswered = (feedback, answer, answeredAt) => ({
  [feedback.buildReview ? 'buildReview' : 'designReview']: { ...openReview(feedback), answer, answeredAt },
});

/** The open review as Claude asked it, with the pictures `answer` was about. */
function exchangeOf(feedback, answer) {
  const { question, context, askedAt, pictures } = openReview(feedback);
  const picked = pictures.filter(({ option }) => option && option === answer);
  const designs = new Set(feedback.buildReview ? feedback.designReview.pictures.map(({ file }) => file) : []);
  return {
    question: [context, question].filter(Boolean).join('\n\n'),
    askedAt,
    pictures: (picked.length ? picked : pictures).filter(({ file }) => !designs.has(file)).map(({ label, file }) => ({ label, file })),
  };
}

async function readOrNull(path) {
  try {
    return await readFile(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
