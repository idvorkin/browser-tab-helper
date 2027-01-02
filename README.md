# IG Web Helper

A Microsoft Edge extension (Manifest V3, plain JavaScript modules, no build step, no runtime dependencies) that:

- stops you settling into a duplicate tab, with a card over the page,
- lists every open tab on one page, by window, kind or tab group, with drag and drop and undo,
- saves and restores tab layouts as JSON,
- shares a tab group as a message, and opens one from the clipboard,
- tells local tools which page is in front, through a native messaging host, and
- lets local tools drive the browser through an opt-in bridge.

What it must do is in [docs/requirements.md](docs/requirements.md).

**macOS only.** The native host, its manifest and the event log use macOS paths, and the tools say so and stop elsewhere.
Node 22 or later.

## Install

1. Open `edge://extensions`, switch on **Developer mode**, click **Load unpacked** and choose this checkout.
2. Optional, for tools that want the front page:

   ```bash
   node tools/host.js install            # allows the id Edge gives an unpacked extension loaded from this checkout
   node tools/host.js install <id>       # or a specific extension id
   ```

   Then reload the extension. `--dir <directory>` writes the manifest somewhere else, for testing or for Chrome
   (`~/Library/Application Support/Google/Chrome/NativeMessagingHosts`). Run the extension in one browser at a time:
   the last host started takes the socket, and another gets it only when that one stops.

To run it from a folder that no branch switch or clean-up touches, load a copy instead, and install the host from that
copy too. The same line updates it later; with Developer mode on, the extension then reloads itself within a minute, and
its host with it:

```bash
D="$HOME/Applications/Edge extensions/browser-tab-helper"; mkdir -p "$D" && git archive HEAD | tar -x -C "$D"
```

The id comes from the folder's path, so a copy is a new extension to the browser, with settings of its own. Remove the
one loaded from the checkout.

### Updates by themselves

With a git checkout loaded and Developer mode on, this Mac can keep that checkout at the newest tested version:

```bash
node tools/update.js on        # look every 5 minutes, from login on; `off` stops it
node tools/update.js status    # what the last look found
node tools/update.js back      # the version before the last move; the one left is not taken again, a newer one is
node tools/update.js hotfix    # take main at once, and test it after that
node tools/update.js again     # test a version that failed, or was left, once more
```

Each look compares the checkout with this repo's main. A new version is first tested in a scratch copy (`npm run
test-release`, about 2 minutes), and the checkout moves only when it passes. When a version fails twice, or this Mac cannot
test, the checkout stays and a notification says so. A checkout with changes or commits of its own is left alone.

The tests need a Chromium: Playwright's (`npx playwright install chromium`), or the one `$CHROMIUM` names when you run `on`.
Run `on` again after moving the checkout. The log is `~/Library/Logs/browser-tab-helper/update.log`; the output of the last
tests is in `~/Library/Application Support/browser-tab-helper/update/`.

The toolbar icon (or the extension's Options entry) opens the list page. The red badge counts tabs that could close
with nothing lost.

## What counts as the same page

Two tabs are the same page when their normalized URLs match. Falsely calling two tabs duplicates is much worse than
missing a pair, so the normalizer is conservative. Only `http:`, `https:` and `file:` URLs take part. It strips a leading
`www.` and trailing slashes, drops tracking params (`utm_*`, `fbclid`, `gclid` and friends; the list is in
[`src/lib/normalize.js`](src/lib/normalize.js)) and sorts what remains. It keeps the whole `#fragment`, because apps keep
state there.

## The duplicate card

| Key        | Default command | Action |
| ---------- | --------------- | ------ |
| `j`, Enter | ⌥⇧D | **Jump to it**: focus the existing tab, close this duplicate |
| `b`        | ⌥⇧B | **Bring here**: move the existing tab here and close this duplicate (only when it is in another window) |
| `x`, `c`   | ⌥⇧X | **Close the other**: stay here, close every older copy (only when there is one; Cmd+Shift+T brings them back) |
| `k`        | ⌥⇧K | **Keep both**: dismiss, and stop asking about this URL for an hour |
| Esc        |     | Dismiss, as do a click on the backdrop and × |

The commands work whether or not a card is up, and can be changed at `edge://extensions/shortcuts`; the card lists the
keys actually bound. While the card is up, focus sits in a hidden read-only input, so Vimium-style extensions see a text
field and let the letters through.

**Alias rules** in [`src/data/aliases.js`](src/data/aliases.js) name destinations with several front doors. Landing on
another door with a canonical tab open gets the normal card, pointing at the canonical tab, which wins even if newer and
even if the other tab is pinned. With none open, the card offers to go to the canonical URL (`j`), or **Stay here** (`k`)
silences it for that URL for an hour.

## The list page

**Lenses:** by window, by kind (rules in [`src/data/kinds.js`](src/data/kinds.js)), by tab group, and duplicates.

| Key | Does |
| --- | ---- |
| `/` | Filter |
| `1`–`9` | Show that window |
| Esc | Clear the filter, then the selection |

Cmd-click selects a row, Shift-click selects a range. Selected rows move together and keep their order. Drag rows onto a
window section, a window chip, or the tray that appears at the bottom while dragging. Every close and move can be undone
from its toast. Double-click a window chip to go there.

### Layouts

**Save layout** downloads every window, tab group and tab as JSON. **Restore layout…** rebuilds a file in new windows.
Commit them to [`layouts/`](layouts/) to carry them between machines, where a test validates every file. Nothing here may
be private: this repo is public, so keep personal layouts elsewhere. [`layouts/example.json`](layouts/example.json) shows
the format.

A `"url": null` tab is a placeholder: restore lists it as skipped and never guesses. Open tabs are matched by normalized
URL, never title, and moved into place instead of opened again. A file with any error opens nothing.

### Sections

In the **By tab group** lens, **Copy** puts a group on the clipboard as a readable message, and **Save** downloads it as a
one-group layout. **Open section** opens whatever links are on the clipboard (numbered or bulleted lists, Markdown links,
bare URLs) as a group at the end of this window, named by the first line.

## The call page's links open beside it

A link on the call-larry skill's call page opens
in the window furthest to the right, so the call page stays in view. The rule is in [`src/lib/beside.js`](src/lib/beside.js).

## The native host: the front page for other tools

Gives local tools the page in front and its selected text without turning on the browser's *Allow JavaScript from Apple
Events*. When the extension starts, the browser starts the host, which listens on a Unix socket.

### The contract

- **Socket:** `~/Library/Caches/browser-tab-helper/host.sock`, mode 0600 in a 0700 directory.
- **Request:** the client sends one line of JSON: `{"type":"front"}\n`
- **Response:** the host answers one line of JSON, then closes:
  - `{"title":str,"url":str,"selection":str|null}`, or
  - `{"error":str}`
- **Install:** `host install [extension id]`, which is `node tools/host.js install [extension id]` from a checkout. By
  default it allows the id Edge gives an unpacked extension loaded from the checkout.

```bash
printf '{"type":"front"}\n' | nc -U ~/Library/Caches/browser-tab-helper/host.sock
```

`{"type":"place"}` answers the same, plus where you are on the page: `"place":{...}`, or `null` on a page that refuses
scripts. It also says which window that page is in: `"window":{"incognito":bool,"left":int,"top":int,"width":int,"height":int}`.

- `headings`: `[{"level":int,"text":str}]`, the headings above the pointer, outermost first. With the pointer off the
  page or over a large block, the headings above the top third of the window.
- `pointed`: `{"tag","id","role","label","text"}` of the element under the pointer, or `null`.
- `visible`: the text on screen, one piece a line, and `truncated`, true when it was cut.

It reads the top frame only, and never what is typed in a field.

- `window` is missing when any part of it could not be read. Treat that as possibly private.
- The browser hides private windows from an extension that is not allowed in them. With one in front, the answer may be
  about the normal window behind it, so match the bounds to the window on screen.
- When the front tab or window changes during the read, the answer is an error.

No `error` holds a page's address, title or own words. When a page refuses a comment, only an HTTP status is passed on.

#### Comments on a page

`{"type":"comments","action":str,"url":str,...}` works the comments of the page in front, when that page has its own
comments (`window.blogAnnotate`). It answers `{"ok":true,...}` or `{"error":str}`.

| Action | Takes | Answers with |
| ------ | ----- | ------------ |
| `list` | | `comments`: `[{"id","quote","note","intent"}]`, those not yet sent; `page` too when left on another page |
| `add` | `note`, optional `quote` | `id`, and `quote`, the text it is on |
| `edit` | `id`, `note` | `id` |
| `remove`, `show` | `id` | `id` |
| `send` | | `count` |
| `chat` | | `messages`: `[{"author","time","text"}]` |

- `url` is the page the request is for; the fragment does not matter. With another page in front, nothing happens.
- Without `quote`, `add` puts the note on the selected text, else on the paragraph under the pointer. Text that is on the
  page more than once is refused: choose more of it.
- **`send` is only for when the user asks to send.** It sends every comment listed, those left on other pages included.
  Nothing else sends. It can take 30 s. An answer that starts `outcome unknown` means it may have been sent: look at the
  page, and do not just send again.
- `add`, `edit`, `remove`, `show` and `chat` need a page with `window.blogAnnotate.comments`, version 1. On an older page they
  answer with an error, as `send` does where the page might ask a question or use another service.
- `{"type":"comment","note":str,"url":str,"quote":str}` is a short name for `add`, and answers `{"ok":true,"quote":str}`.
- All of it is off until you list the origins it may work on, in
  `~/Library/Application Support/browser-tab-helper/comment-origins.json`: `["https://example.com"]`. Any local program
  running as you can then change and send comments there.

From the command line, on the page in front, printing JSON:

```bash
node tools/comments.js list
node tools/comments.js add --quote "some text" "needs an example"
node tools/comments.js edit <id> "needs two examples"      # also: remove <id>, show <id>, chat
node tools/comments.js send                                # only when the user asks
```

`selection` is `null` when nothing is selected, on pages that refuse scripts (`chrome://`, canvas-drawn pages such as
Google Docs), and when focus is in a masked field, whose selection is never read: `type=password`, `autocomplete`
containing `password`, or computed `-webkit-text-security` other than `none`. A field masked with CSS for some other
reason therefore answers `null` too, which is the safe way to be wrong. The selection is read only when asked.

**When the socket is missing**, the host is not installed or Edge is not running. Callers should fall back to
AppleScript for the title and URL, and say to run `node tools/host.js install`.

## Comment on any page

Right-click the page, or the toolbar icon, and choose **Comment on this page**. Or highlight words, right-click them and
choose **Comment on “…”** to start with those. Or highlight words and click on them. Write, press **Send**, and the comment
goes to your agent's chat, on that page's own thread. The tool is one icon in the corner. Its dot says how the agent is: green is idle, amber busy,
red down or not reached. Press it for **Chat**, with the answers, one card per question, and **Talk**. Choose the entry again to
take the tool away; what you typed is kept. **Talk** records what you say while you point at things in the page, and **Send**
sends it. The first time, a tab asks for the microphone: it is for the extension, never for a site. It has no default key: set one at `edge://extensions/shortcuts`.

It needs the native host (above), on a Mac where the `larry` command is set up. The host reads the chat's address and
credential from that command's settings at each request, and gives them to nobody.

A click on highlighted words counts only as a plain one: not on a link, button or field, not in text you can edit, and not on a
page with its own comment tool. Where the tool may not start, such a click just clears the selection and says nothing. Switch
it off at the bottom of the list page.

It starts only when you choose it, so it needs no block list. To keep it off some sites whatever you press, name them in
`~/Library/Application Support/browser-tab-helper/comment-block.json`, which is not in this repo. Each name covers its
subdomains:

```json
["work.example", "bank.example"]
```

A list with a mistake in it turns comments off everywhere until you correct or delete it, and the list page says so.

Nothing about the page or your words leaves before you press Send. While the tool is open it asks the chat's server once a minute
how the agent is, for the dot, and that names no page. The tool's boxes also turn off Edge's text prediction and spelling check, which
would send your words to Microsoft as you type. Then it is the quote, the note, where in the page the quote is, the page's title and its address, without the `#`
part and without its query, except the names listed in `src/data/page-query.js` (a video's `v`). In a feed reader a comment
belongs to the article you are reading, and carries its feed and original address, and on X to the post you are on;
`src/data/article-sites.js` has the rule for each such site, The Old Reader and X for now. It never starts in a
private window. A page set on it can read what you type into the tool while you type it, and can test guesses
at the text the tool shows, so put every site that must not know on the block list.

It also never starts on a page with a password field, hidden ones and those in frames included, and sends nothing from one.
The line it shows there says when the field is one you cannot see.
If a login form appears later, the next Send does not go out: the tool closes, says why, and keeps your words.

**When a press opens nothing**, a line in the corner of the page says why, and so does the icon. After a second without the
tool it says what it is waiting for, and no step waits longer than about 5 s. Where neither the page nor a pinned icon can show
it, the list page does. Each press is also in a log on this Mac, `~/Library/Logs/browser-tab-helper/comment-clicks.jsonl`:

```bash
tail -n 4 ~/Library/Logs/browser-tab-helper/comment-clicks.jsonl
```

There is a line when a press starts and one when it ends, with the site's name, each step and its milliseconds, and how it ended.
A start with no end is a press that hung. It never holds the rest of the address, the title, or any words. At about 1 MB it
becomes `comment-clicks.jsonl.1`, and the one before that goes.

The tool is the blog's own, packed in `src/vendor/annotate.js`. `npm run update-annotate` takes the newest one from the
blog's main branch, and `npm test` fails when the copy is behind it. To try one that is not on main yet:
`node tools/update-annotate.js <blog checkout> <commit>`.

## The bridge: local tools drive the browser

Off unless switched on at the bottom of the list page. A service worker cannot listen on a port, so the extension is the
client: it long-polls a loopback server, runs the command and posts the result back.

```bash
node tools/bridge.js                      # port 8787 by default; or: node tools/bridge.js 9000
node tools/ask.js tabs
node tools/ask.js read --tab 123          # page text plus numbered controls, every frame
node tools/ask.js click 4 --tab 123       # by index, or by label: click "Sign in"
node tools/ask.js type "hello" --tab 123
node tools/ask.js key Enter --tab 123
node tools/ask.js screenshot --out a.png
node tools/ask.js '{"cmd":"navigate","tab":123,"url":"https://example.com/"}'   # anything as raw JSON
```

All commands: `diag`, `tabs`, `duplicates`, `activate`, `close`, `open`, `navigate`, `reload`, `layout`,
`restore-layout`, `read`, `click`, `type`, `key`, `screenshot`.

> **Stop the server when you are done.** While it runs, any local process can drive your browser through it: read pages,
> click, type. It listens on loopback only. It refuses a browser `Origin` or a non-loopback `Host` on commands, and the
> extension's endpoints need a header a page cannot send without a preflight, which it also refuses. So web pages cannot
> reach it. Other programs on your machine can.

Polling rides the alarm, about every 30 s, and the server waits about 95 s for an answer, so a command landing between
polls is not lost, but the first one can take up to 30 s. A dead server costs one failed fetch. Clicks and typing use
`chrome.debugger`, attached only for the action and detached right after, so Chrome's "started debugging" bar flashes.
Extension events are appended to `~/Library/Caches/browser-tab-helper/events.jsonl`.

Switching the bridge off takes effect at once: the held poll is dropped and no further command runs. A command that does
not finish in 60 s, as on a hung page, answers with an error and lets go of the debugger. It cannot be cancelled, only
abandoned, so a slow `restore-layout` may still finish afterwards.

A click on a background tab lands, but took about 5 s in headless Chromium, against about 20 ms on the active tab of any
window. `activate` first if that matters. `type` and `key` are not affected.

## Development

```bash
npm test             # every unit test, no dependencies and no browser
npm run test:e2e     # the extension in a throwaway headless Chromium; about 75 seconds
npm run test-release # what a version must pass before a Mac takes it by itself: both of the above
npm run test:webkit  # optional: the comment tool in the Mac's own WebKit, with no window; needs bun 1.4 and nothing else
```

`test:e2e` uses Playwright's cached Chromium or `$CHROMIUM`, never an installed Chrome, with a temp profile and temp paths.

Pure logic goes in `src/lib/`. Only `background.js`, the banner, the Docs content script and the page touch `chrome.*`;
a test enforces that for `src/lib` and `src/data`. A new file must also go in
[`src/lib/watched-files.js`](src/lib/watched-files.js), and a new module the page imports in the `modulepreload` list in
[`src/page/list.html`](src/page/list.html). Tests fail when either drifts.

The extension reloads itself within about 30 s of any change to a watched file, the manifest included. The switch is at
the bottom of the list page. The native host's files are watched too, since only a reload starts a new host. A reload waits
while the comment tool holds a recording or words typed in the last 10 minutes. The banner is injected fresh each time, so an edit to it takes effect on the next duplicate
even with that switched off.

The watcher runs in the worker, so a syntax error in `background.js` or anything it imports stops the watcher too. Fix the
error and press reload at `edge://extensions`. A reload also resets the list page's filter, lens and undo toasts.
