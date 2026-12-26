// Feedback the user asked to see designed before it is built. It passes two
// reviews: the user picks one of several designs, then says whether what was
// built may ship. No session has to stay alive while a review is open: the
// answer is kept with the feedback, and the watcher starts a new session on it.

import { unreadFollowUps } from './conversation.mjs';

export const designCount = 5;
export const shipIt = 'Ship it';

/**
 * Where design-first feedback stands, or null for any other. `design`, `build`
 * and `ship` are a session's to do; `pick` and `review` wait for the user.
 */
export function designFirstStep({ designFirst, designReview, buildReview }) {
  if (!designFirst) return null;
  if (buildReview) {
    if (!buildReview.answeredAt) return 'review';
    return buildReview.answer === shipIt ? 'ship' : 'build';
  }
  if (!designReview) return 'design';
  return designReview.answeredAt ? 'build' : 'pick';
}

const waitsForUser = (feedback) => ['pick', 'review'].includes(designFirstStep(feedback));

/** The review the user has yet to answer, or null. */
export function openReview(feedback) {
  if (feedback.resolvedAt || !waitsForUser(feedback)) return null;
  return feedback.buildReview ?? feedback.designReview;
}

/** A session told of a follow-up as it stops has reported going on by then. */
const stoppedForGoodAfterMs = 2 * 60 * 1000;

/**
 * When the session that has it took it. Undefined when none has: it was handed to
 * the user, or its session stopped and the user has written since.
 */
function takenAt(feedback, now) {
  const { designFirst, sessionStartedAt, startedAt, progress } = feedback;
  if (progress?.hasStopped && unreadFollowUps(feedback).length > 0
    && now - Date.parse(progress.updatedAt) > stoppedForGoodAfterMs) return undefined;
  return sessionStartedAt ?? (designFirst ? undefined : startedAt);
}

/** A session older than this is taken to have been abandoned. */
const sessionHoldsQueueMs = 2 * 60 * 60 * 1000;

/**
 * Who is at the head of the queue of `open`, the unresolved feedback oldest
 * first. `holder` is what keeps any new session from starting, or undefined.
 * `startable` is what waits for a session, in the order it will get one.
 *
 * Work that waits for its build review sits uncommitted in the checkout, so
 * nothing else may start until it has shipped. A design waiting to be picked
 * has changed nothing and holds up nothing.
 */
function queueOf(open, { now, abandonedAfterMs }) {
  const isAtWork = (feedback) => takenAt(feedback, now) && now - Date.parse(takenAt(feedback, now)) < abandonedAfterMs;
  const startable = open.filter((feedback) => !takenAt(feedback, now) && !waitsForUser(feedback));
  return {
    holder: open.find((feedback) => designFirstStep(feedback) === 'review') ?? open.find(isAtWork),
    startable: [...startable.filter(({ buildReview }) => buildReview), ...startable.filter(({ buildReview }) => !buildReview)],
  };
}

/** The feedback a new session should take, or null when there is none or another one holds the queue. */
export function nextForSession(open, { now, abandonedAfterMs = sessionHoldsQueueMs }) {
  const { holder, startable } = queueOf(open, { now, abandonedAfterMs });
  return holder ? null : startable[0] ?? null;
}

/**
 * By id, what each held-up item of `open` waits behind:
 * `{ id, isAwaitingReview, aheadCount }`, where `id` is the one holding the
 * queue, `isAwaitingReview` says it is the user it waits for, and `aheadCount`
 * is how many other held-up items get a session first.
 */
export function queuedBehind(open, { now, abandonedAfterMs = sessionHoldsQueueMs }) {
  const { holder, startable } = queueOf(open, { now, abandonedAfterMs });
  if (!holder) return new Map();
  const isAwaitingReview = designFirstStep(holder) === 'review';
  return new Map(startable.map(({ id }, aheadCount) => [id, { id: holder.id, isAwaitingReview, aheadCount }]));
}

/** An open review in the shape `GET /questions` lists a session's question. */
export function questionOfReview(feedback) {
  const review = openReview(feedback);
  return {
    // Filed under the feedback's own id, which no session shares.
    sessionId: feedback.id,
    id: review.id,
    // The name its sessions have, by which Workbench finds the feedback.
    title: `Feedback ${feedback.id.slice(0, 8)}`,
    askedAt: review.askedAt,
    context: review.context,
    questions: [{
      question: review.question,
      header: feedback.buildReview ? 'Review' : 'Design',
      multiSelect: false,
      options: review.options,
      stepsHeldUp: feedback.buildReview ? 1 : 3,
    }],
    pictures: review.pictures.map(({ label, option }) => ({ label, prompt: 0, ...(option ? { option } : {}) })),
  };
}
