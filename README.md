# app-feedback

Send feedback from inside your own apps, and have Claude Code work through it.

- `server.mjs` receives a message, a screenshot, or both from each app and keeps
  them on disk.
- `feedback_mcp.mjs` is an MCP server that gives Claude Code the queue: list it,
  look at a screenshot, mark an item in progress, resolve it with a sentence on
  what was done.

Node 20 or later, no npm dependencies.

## Run the service

Give each app a random key, and name the one app whose key may also read.

```bash
export APP_KEY_NOTES="$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
export READER_APP=notes
FEEDBACK_ROOT=./data node server.mjs
```

| Variable | Means |
|---|---|
| `APP_KEY_<APP>` | An app's base64url key. The key that signed a request says which app sent it |
| `READER_APP` | The app, in lowercase, whose key may read and resolve. Every other key can only send |
| `FEEDBACK_ROOT` | Folder the feedback is kept in. Default `/data` |
| `PORT` | Default `3005` |

Or with Docker: `docker build -t app-feedback .`, with a volume on `/data`.

The service speaks plain HTTP. Keep it on a home network or a VPN, or put it
behind a TLS proxy.

## Connect Claude Code

```bash
claude mcp add feedback \
  --env FEEDBACK_URLS="http://localhost:3005" \
  --env FEEDBACK_READER_KEY="$APP_KEY_NOTES" \
  -- node /path/to/app-feedback/feedback_mcp.mjs
```

`FEEDBACK_URLS` can hold several addresses separated by spaces. The first that
answers is used, so a laptop can move between a LAN and a VPN.

Then ask Claude Code to look at the feedback. New feedback does not start a
session by itself.

## Send feedback from an app

```
PUT /feedback/<uuid>
Authorization: Bearer <token>

{
  "message": "The timer covers the last row",
  "sentAt": "2026-01-31T18:00:00Z",
  "platform": "iOS 430x932",
  "screenshotPngBase64": "..."
}
```

The token is an HS256 JWT signed with the app's key, with `aud` set to
`app-feedback` and an `exp`. Sending the same UUID again changes nothing, so an
app can retry until it gets a 200.

Reading uses the reader app's key and `aud` set to `app-feedback-reader`. The
routes are listed at the top of `server.mjs`.

## Test

```bash
node --test
```
