// What the user and Claude said about a piece of feedback after it was sent,
// kept with it, oldest first:
//
//   { id, at, from: 'user' | 'claude', text, kind?, isRead?, pictures? }
//
// `kind` is `followUp` for what the user sent from Workbench, which a session
// has to be told of and which has `isRead` once one was; and `result` for what
// an earlier session did, before a follow-up reopened the feedback. `pictures`
// are `{ label, file, markedFile?, markup? }`, with files as
// FeedbackStore.picture takes them.
import { randomUUID } from 'node:crypto';

/** An answer given in Workbench is also reported by the session it reached. */
const sameAnswerWithinMs = 2 * 60 * 1000;

const withoutPictureLinks = (text) => text.replace(/!\[[^\]]*\]\([^)\n]*\)/g, '').trim();

export function withMessage(conversation = [], { id = randomUUID(), at = new Date().toISOString(), text, ...rest }) {
  return [...conversation, { id, at, text: withoutPictureLinks(text), ...rest }].sort((a, b) => a.at.localeCompare(b.at));
}

/** Leaves out a question Claude's last message already asked, and an exchange told twice. */
export function withExchange(conversation = [], { question, askedAt, pictures, answer, at = new Date().toISOString() }) {
  const asked = withoutPictureLinks(question);
  const isKept = conversation.some((message, index) =>
    message.from === 'user' && message.text === answer.trim()
    && Math.abs(Date.parse(at) - Date.parse(message.at)) < sameAnswerWithinMs
    && conversation.slice(0, index).some(({ from, text }) => from === 'claude' && text.includes(asked)));
  if (isKept) return conversation;
  const last = conversation.at(-1);
  const isAsked = last?.from === 'claude' && last.text.endsWith(asked);
  return withMessage(
    isAsked ? conversation : withMessage(conversation, { from: 'claude', text: question, at: askedAt ?? at, pictures }),
    { from: 'user', text: answer, at },
  );
}

/** What the user added that no session has been told of yet. */
export const unreadFollowUps = ({ conversation = [] }) =>
  conversation.filter(({ kind, isRead }) => kind === 'followUp' && !isRead);

/** A question as listed under /questions, as Claude would say it. */
export function spokenQuestion({ header, question }) {
  const requestStart = question.indexOf('\n\n');
  if (!['Permission', 'Plan'].includes(header) || requestStart < 0) return question;
  return `${header === 'Plan' ? 'Proposed this plan:' : 'Asked for permission:'}${question.slice(requestStart)}`;
}
