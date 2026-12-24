// Short-lived HS256 tokens, signed with a key each app shares with the service.
// The audience keeps uses apart: a token the app signed with the same key for
// another service is no good here, and one for sending feedback cannot read it.
import { createHmac, timingSafeEqual } from 'node:crypto';

export const sendAudience = 'app-feedback';
export const readAudience = 'app-feedback-reader';

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const signatureOf = (signedText, key) => createHmac('sha256', key).update(signedText).digest();

/** @param {Buffer} key */
export function signToken({ key, audience, lifetimeSeconds = 600 }) {
  const expiresAt = Math.floor(Date.now() / 1000) + lifetimeSeconds;
  const signedText = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ aud: audience, exp: expiresAt })}`;
  return `${signedText}.${signatureOf(signedText, key).toString('base64url')}`;
}

/**
 * The app whose key signed `token`, or null when the token is malformed,
 * expired, for another audience, or signed by none of them.
 * @param {Map<string, Buffer>} keysByApp
 */
export function appThatSigned({ token, audience, keysByApp }) {
  const [header, claims, signature, ...extra] = (token ?? '').split('.');
  if (!signature || extra.length > 0) return null;
  const given = Buffer.from(signature, 'base64url');
  for (const [app, key] of keysByApp) {
    const expected = signatureOf(`${header}.${claims}`, key);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) continue;
    const { aud, exp } = JSON.parse(Buffer.from(claims, 'base64url').toString());
    return aud === audience && exp > Date.now() / 1000 ? app : null;
  }
  return null;
}
