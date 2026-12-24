# app-feedback

Send feedback from inside your own apps, and have Claude Code work through it.

- `server.mjs` receives a message, a screenshot, or both from each app and keeps
  them on disk.
- `feedback_mcp.mjs` is an MCP server that gives Claude Code the queue: list it,
  look at a screenshot, mark an item in progress, resolve it with a sentence on
  what was done and, when the fix shows on screen, screenshots from before and
  after it.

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

## Start a session for each new item

`start_sessions.mjs` checks the queue once and, for the oldest item nobody has
begun, starts a background Claude Code session and marks the item started. Run it
on a timer (cron, launchd) on the machine that holds your code. While one item is
in progress it starts nothing, so two sessions never edit the same checkout; an
item started over two hours ago no longer holds the others back.

| Variable | Means |
|---|---|
| `FEEDBACK_URLS`, `FEEDBACK_PASSWORD` | As above |
| `FEEDBACK_SESSION_DIR` | Folder the session works in |
| `FEEDBACK_SESSION_PROMPT` | File with the session's instructions. The item's id is added |
| `FEEDBACK_SESSION_SETTINGS` | Optional file of Claude Code settings (JSON) for these sessions only, such as `autoMode` rules |
| `CLAUDE_BIN` | The `claude` command, signed in. Default `claude` |

Run `claude` in that folder once first, to sign in and accept the folder and its
MCP servers; a background session cannot answer those prompts.

The session runs unattended on text that came from your apps. Anyone who has the
password can put text in front of it, so give your instructions and its
permissions with that in mind.

## Answer a session's questions from elsewhere

Each session starts with Remote Control on, so it is listed in the Claude app on
your other devices.

`progress_hook.mjs` reports what a feedback session is doing (the stage, its
current step and the last thing it said) to `POST /feedback/<id>/progress`,
which Workbench shows while you wait. `start_sessions.mjs` registers it with
`--settings` on the sessions it starts and no others; `FEEDBACK_PROGRESS_HOOK`
names the command, which gets the feedback id as its argument.

`question_hook.mjs` is a Claude Code hook. While a session waits on an
`AskUserQuestion` dialog, or ends a reply with a question, the question is also
listed at `GET /questions`, and an answer posted there reaches the session. The
dialog and prompt in the session keep working. Permission prompts are not shared.

To show pictures with a question, name the files as Markdown images,
`![Before](/absolute/path.png)`: in an option's `preview` for that option, in
the question text for all of them, or anywhere in a reply that ends in a
question. PNG or JPEG, up to 10 MB each.

Register it for `PermissionRequest` (matcher `AskUserQuestion`), `Stop` (with
`"asyncRewake": true`), `PostToolUse` (same matcher), `UserPromptSubmit` and
`SessionEnd`, with `FEEDBACK_URLS` and `FEEDBACK_PASSWORD` set. Give the first
two a long `timeout`: the answer can take hours.

## Send feedback from an app

```
PUT /feedback/<uuid>
Authorization: Bearer <password>

{
  "app": "notes",
  "message": "The timer covers the last row",
  "sentAt": "2026-01-31T18:00:00Z",
  "platform": "iOS 430x932",
  "screenshotPngBase64": "...",
  "markedScreenshotPngBase64": "...",
  "screenshotMarkup": {
    "imageWidth": 800,
    "imageHeight": 600,
    "croppedFrom": { "x": 0, "y": 120, "width": 860, "height": 1864 },
    "marks": [{ "number": 1, "kind": "box", "x": 20, "y": 40, "width": 200, "height": 60, "note": "Too small" }]
  }
}
```

The last two are optional. Send the screenshot already cropped, the marked copy
with the marks drawn on it, and each mark's place in pixels of the cropped image.
A mark is a `box` (`x`, `y`, `width`, `height`), a `point` (`x`, `y`) or an
`arrow` (`fromX`, `fromY`, `toX`, `toY`), with an optional `note`.

Make the UUID once per piece of feedback. Sending the same one again changes
nothing, so an app can retry until it gets a 200.

The other routes are listed at the top of `server.mjs`.

## Test

```bash
node --test
```
