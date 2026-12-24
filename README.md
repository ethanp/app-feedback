# app-feedback

Send feedback from inside your own apps, and have Claude Code work through it.

- `server.mjs` receives a message, a screenshot, or both from each app and keeps
  them on disk.
- `feedback_mcp.mjs` is an MCP server that gives Claude Code the queue: list it,
  look at a screenshot, mark an item in progress, resolve it with a sentence on
  what was done.

Node 20 or later, no npm dependencies.

## Run the service

Pick one password. Your apps and Claude Code all use it.

```bash
export FEEDBACK_PASSWORD="$(openssl rand -hex 32)"
FEEDBACK_ROOT=./data node server.mjs
```

| Variable | Means |
|---|---|
| `FEEDBACK_PASSWORD` | Required. Whoever has it can send, read and resolve feedback |
| `FEEDBACK_ROOT` | Folder the feedback is kept in. Default `/data` |
| `PORT` | Default `3005` |

Or with Docker: `docker build -t app-feedback .`, with a volume on `/data`.

The service speaks plain HTTP, so the password and the screenshots cross the
network unencrypted. Keep it on a home network or a VPN, or put it behind a TLS
proxy. An app you give to other people would give them the password too.

## Connect Claude Code

```bash
claude mcp add feedback \
  --env FEEDBACK_URLS="http://localhost:3005" \
  --env FEEDBACK_PASSWORD="$FEEDBACK_PASSWORD" \
  -- node /path/to/app-feedback/feedback_mcp.mjs
```

`FEEDBACK_URLS` can hold several addresses separated by spaces. The first that
answers is used, so a laptop can move between a LAN and a VPN.

Then ask Claude Code to look at the feedback. New feedback does not start a
session by itself.

## Send feedback from an app

```
PUT /feedback/<uuid>
Authorization: Bearer <password>

{
  "app": "notes",
  "message": "The timer covers the last row",
  "sentAt": "2026-01-31T18:00:00Z",
  "platform": "iOS 430x932",
  "screenshotPngBase64": "..."
}
```

Make the UUID once per piece of feedback. Sending the same one again changes
nothing, so an app can retry until it gets a 200.

The other routes are listed at the top of `server.mjs`.

## Test

```bash
node --test
```
