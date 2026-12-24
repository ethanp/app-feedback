// Questions that Claude Code sessions are waiting on, one per session. Held in
// memory only: a question exists while its hook keeps asking for the answer, so
// whatever a restart loses is put back by the next ask.

/** The hook asks every few seconds; silence this long means nobody is listening. */
const listeningForMs = 30_000;

/** A session this long silent is gone, and its pictures can be let go. */
const forgottenAfterMs = 24 * 60 * 60 * 1000;

export class QuestionBoard {
  #bySession = new Map();

  constructor(now = Date.now) {
    this.now = now;
  }

  /**
   * Posts or keeps up the session's question, replacing any earlier one. The
   * reply holds its answers once there are some, else null, and which of its
   * pictures are still to be sent.
   *
   * @param pictures `[{ label, prompt, option? }]`; a picture is known by its
   *   position in the list.
   */
  keep(sessionId, { id, title, context, questions, pictures = [] }) {
    const held = this.#bySession.get(sessionId);
    const current = held?.id === id
      ? held
      : { sessionId, id, askedAt: new Date(this.now()).toISOString(), answers: null, bytes: [] };
    this.#bySession.set(sessionId, { ...current, title, context, questions, pictures, seenAt: this.now() });
    return {
      answers: current.answers,
      missingPictures: pictures.map((_, index) => index).filter((index) => !current.bytes[index]),
    };
  }

  /** False when the session has no such picture. */
  keepPicture(sessionId, index, bytes) {
    const question = this.#bySession.get(sessionId);
    if (!question?.pictures[index]) return false;
    question.bytes[index] = bytes;
    return true;
  }

  picture(sessionId, index) {
    return this.#bySession.get(sessionId)?.bytes[index] ?? null;
  }

  /** Unanswered questions someone is still waiting on, oldest first. */
  open() {
    for (const [sessionId, question] of this.#bySession) {
      if (this.now() - question.seenAt > forgottenAfterMs) this.#bySession.delete(sessionId);
    }
    return [...this.#bySession.values()]
      .filter((question) => !question.answers && this.now() - question.seenAt < listeningForMs)
      .sort((a, b) => a.askedAt.localeCompare(b.askedAt))
      .map(({ seenAt, answers, bytes, ...question }) => question);
  }
  /** False when that question is no longer open. */
  answer(sessionId, id, answers) {
    if (!this.open().some((question) => question.sessionId === sessionId && question.id === id)) return false;
    this.#bySession.get(sessionId).answers = answers;
    return true;
  }

  withdraw(sessionId) {
    this.#bySession.delete(sessionId);
  }
}
