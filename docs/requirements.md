# Requirements

What this extension must do. Manifest V3, plain JavaScript modules, no build step, no runtime dependencies. URL, grouping
and layout logic stays pure, in `src/lib/`, so it is tested with `node --test` and no browser. Only `background.js`, the
banner, the content scripts and the list page touch `chrome.*`.

Permissions: `tabs`, `tabGroups`, `storage`, `sessions` (undo), `alarms` (self-reload, bridge polling), `scripting`
(reading a selection on request, drawing the card), `clipboardRead` (Open section), `nativeMessaging` (R7), `debugger` (R8
clicks and typing only), `contextMenus` and `offscreen` (R11), and `<all_urls>` host access.

## R1. Same page: the normalizer

Two tabs are the same page when their normalized URLs match. Being conservative matters most: falsely calling two tabs
duplicates is much worse than missing a pair.

- Only `http:`, `https:` and `file:` URLs take part. Anything else has no key.
- Strip a leading `www.`, and trailing slashes on the path (the root `/` stays).
- Drop tracking params, case-insensitively: `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`,
  `utm_id`, `utm_name`, `fbclid`, `gclid`, `dclid`, `msclkid`, `yclid`, `igshid`, `mc_cid`, `mc_eid`, `wbraid`, `gbraid`,
  `ref_src`, `ref_url`, `_hsenc`, `_hsmi`.
- Sort the remaining params by key, then value, so their order does not matter. Every other param counts.
- Keep the whole `#fragment`. Apps keep state there, and nothing reliably tells that from a scroll anchor. Keeping it can
  only miss a duplicate; dropping it invents one.

**Accepted when** unit tests cover each rule, including a fragment-only difference staying distinct.

## R2. The duplicate card

When a tab finishes loading a page already open in another tab, a card asks what to do.

- It sits dead centre over a dimmed page and never times out, because its job is to stop you before you settle into the
  wrong tab.
- Each action has a one-letter key shown in its corner, and Enter takes the primary one:
  - **Jump to it** (`j`): focus the existing tab, close this duplicate.
  - **Bring here** (`b`), only when the existing tab is in another window: move it here at the duplicate's position, close
    the duplicate.
  - **Close the other** (`x` or `c`), only when an older copy exists: stay here and close the older copy, or every older
    copy. Cmd+Shift+T brings them back.
  - **Keep both** (`k`): dismiss, and stop asking about this URL for an hour.
- Escape, a click on the backdrop, or × dismiss it.
- The keys work alongside Vimium-style extensions: while the card is up, focus sits in a hidden read-only input inside it,
  so those extensions see a text field and let the letters through.
- A page cannot press the card's actions: they ignore untrusted events.
- Each action also has a Chrome command (default ⌥⇧D, ⌥⇧B, ⌥⇧X, ⌥⇧K), acting on the current tab whether or not the card
  is up. The card lists the keys actually bound, since they can be changed at `edge://extensions/shortcuts`.
- The banner script is injected fresh each time it is shown, so an edit takes effect on the next duplicate with no reload.

## R3. Alias rules: two front doors to one place

Some destinations have several URLs. An alias rule, in one data file, names the destination, its canonical URL, a regex
for URLs that already are the canonical door, and regexes for the other doors.

- Patterns match whole doors. A door must not match a longer path that merely starts the same way, a deep page on the same
  site, or another signed-in account.
- Landing on another door while a canonical tab is open gets the normal card, pointing at the canonical tab, which wins
  even when newer and even when the other tab is pinned.
- Landing on another door with no canonical tab open gets a card offering to go to the canonical URL (`j`), or **Stay
  here** (`k`), which silences it for that URL for an hour.
- Optional, and not built: a `declarativeNetRequest` redirect that skips the card for top-level loads only.

## R4. The full list page

The toolbar icon and the Options entry open one page listing every open tab. The icon focuses an existing list tab rather
than opening a second.

- **Lenses:**
  - **By window** (the default): one section per window, yours first, each with **Go there** and **Move all here**.
  - **By kind**: groups by rules in a data file, then everything else by hostname.
  - **By tab group**: see R6.
  - **Duplicates**: groups keyed by normalized URL. Each row shows its window, and its real URL when that differs from the
    key. **Close N extras, keep the original** per group, and **Close N duplicates** across all groups.
- A row of **kind chips** gives a count per kind and doubles as a filter.
- **Window names come from their content:** one kind when the window is nearly all that kind; else its mix
  (`Dev servers 16 · Docs 4`); else the title of its active tab, never the list page or a New Tab. Never `Window 2`, which
  renumbers whenever a window closes.
- **Window strip:** one chip per window, yours marked *here*. Click shows that window's tabs, double-click goes there, hover
  highlights its rows.
- Every tab in another window gets **Move here**.
- **Drag and drop:** drop a row on a window section, with a line showing where it lands, or on a window chip to put it at
  the end of that window. While dragging, a tray of every window sits at the bottom. Shift- or Cmd-click selects several
  rows, which move together and keep their order.
- **Undo:** every close or move made from the page can be undone from a toast, including one that only partly succeeded.
  Closed tabs come back through `chrome.sessions.restore`, whose stack means undo must restore in the right order. Undoing a
  move brings back a tab group the move emptied.
- **Keys:** `/` filters, `1`–`9` shows that window, Esc clears the filter, then the selection.
- The page updates live. **⟳ Refresh** only re-reads the tabs; it does not reload the extension.
- **Google Docs rows name the document tab:** Chrome's title is the same for every tab of a doc, so a content script reads
  the selected document tab, the worker caches it per doc and tab in `storage.local`, and the list reads only the cache.
  Drop the "- Google Docs/Sheets/Slides" suffix everywhere. A doc with one tab shows no tab name.
- The toolbar badge shows how many tabs are redundant right now.
- The top of the page has the *Ask when I open a duplicate* switch, and lists the URLs **Keep both** muted, each with
  **Resume**.
- **Load time:** list the page's whole module graph as `<link rel="modulepreload">`. A test fails when that list drifts from
  the real imports. The page shows its load time at the bottom, with the breakdown on hover.

## R5. Tab layouts

**Save layout** downloads every window, tab group and tab as JSON. **Restore layout…** rebuilds a file in new windows.
Layouts can be committed to `layouts/` to carry them between machines. [`layouts/example.json`](../layouts/example.json)
shows the format.

- Items keep their order, so ungrouped tabs before, between and after groups land where they were.
- Colours are Chrome's: grey, blue, red, yellow, green, pink, purple, cyan, orange.
- A `"url": null` tab is a placeholder: restore lists it as skipped and never guesses. A group holding only placeholders is
  not created.
- Save skips non-web pages and non-normal windows, and stores each tab's real URL, not a short link.
- Restore matches open tabs by normalized URL, never by title, and moves them into place instead of opening a second copy.
- Restore opens nothing if the file has any error, such as an unknown colour or a non-http URL. A URL must be a string. A
  test validates every file in `layouts/`.
- A tab that closes while restore runs is opened again from its URL. A tab or group that still cannot be placed is named
  in the result, and the rest carries on.

## R6. Sections: share and open one tab group

- The **By tab group** lens lists each group with **Copy** and **Save**.
- **Copy** puts the group on the clipboard as a message anyone can read and click:

  ```
  📂 Reading
  • Page title — https://…
  • Another page — https://…
  ```

- **Open section** reads the clipboard and opens it as a group at the end of this window, named by its first line. Tabs
  already open on those pages are moved in. It accepts any text with links: numbered or bulleted lists, Markdown links, a
  bare URL.
- **Save** downloads one group as a one-group layout file.

## R7. Native messaging host: the front page for other tools

Gives local tools the page in front and its selected text, without turning on the browser's *Allow JavaScript from Apple Events*.

- When the extension starts, the browser starts the host, which listens on a Unix socket readable by the user alone.
- The extension's host always has its socket. With more than one running, as for a moment when the extension reloads, the last
  one started answers. When that one stops, however it ends, one still running answers within about a second.
- A host takes the socket once the extension has spoken to it, and stops when it hears nothing for 30 seconds. The browser can
  leave one running that it dropped while starting it, and nobody would answer there.
- It answers one read-only request, the front tab's title, URL and selection, in a few milliseconds. The contract is in the
  [README](../README.md#the-contract).
- A second read-only request, `place`, adds where you are on the page, for a tool following along while you talk: the
  headings above you, the element under the pointer, and the text on screen, cut when long. What is typed in a field is
  never read, only the field's label. A page that refuses scripts answers with no place.
  - It also says which window the page is in, its bounds and whether it is private, so a reader can match it to what is on
    screen. When any of that is unknown the whole field is left out, never guessed.
  - Title, address, window and text are always of one tab. When the front tab or window changes during the read, the answer
    is an error.
- No error text holds a page's address, title or own words: an error may be logged where the page may not.
- A third family, `comments`, works a page's own comment system (`window.blogAnnotate`), so comments can be handled by
  talking: list, add, edit, remove, show (scroll to it), send, and chat (read the replies). `comment` is a short name for
  add. These are the only requests that change a page.
  - Off by default: they work only on the origins listed in a local file, which is not in this repo.
  - Every request names the page it is for. When another page is in front, nothing happens.
  - Adding puts the note on the text the request quotes, else the selected text, else the paragraph under the pointer. It
    looks and edits like a typed one, and is plain text, never markup. Text that is on the page more than once is
    refused, with how many times it is there.
  - Only `send` sends. Adding never does, so it never uses the page's own box, whose one button sends.
  - `send` is never retried. When no answer comes in time, the answer says the outcome is unknown.
  - A comment being typed is never disturbed.
  - They use the page's own way in (`window.blogAnnotate.comments`, version 1) when it has one. On an older page, list
    and send still work, and the rest say they cannot be done there. So does send where the page might ask a question or
    fall back to another service.
  - `node tools/comments.js` does the same from the command line, on the page in front.
- The worker reads the selection only when asked. Pages that refuse scripts answer with no selection.
- A masked field's selection is never read: `type=password`, `autocomplete` containing `password`, or computed
  `-webkit-text-security` other than `none`.
- Only Node installs and runs the host. Another runtime is refused: one may send requests, and so the chat's credential,
  through a proxy named in the environment. The host itself never uses such a proxy.
- `host install [extension id]` writes Edge's host manifest. By default it allows the id Edge gives an unpacked extension
  loaded from the checkout. macOS only: elsewhere it fails clearly unless given a directory.
- When the host is missing, callers fall back to AppleScript for the title and URL, and say how to install the host.

## R8. The bridge: local tools drive the browser

Off unless switched on from the list page. A service worker cannot listen on a port, so the extension is the client.

- It long-polls a loopback-only server (`tools/bridge.js`, default port 8787) for a command, runs it, and posts the result.
- Polling rides the alarm, about every 30 s, and the server waits about 95 s for an answer, so a command landing between polls
  is not lost.
- Switching it off takes effect at once: the held poll is dropped and no further command runs.
- A command that never finishes times out, lets go of the debugger, and does not block the next one.
- A dead server costs one failed fetch.
- `tools/ask.js` sends commands: `diag`, `tabs`, `duplicates`, `activate`, `close`, `open`, `navigate`, `reload`, `layout`,
  `restore-layout`, `read` (page text plus numbered controls, every frame), `click` (by index or label), `type`, `key`,
  `screenshot`. Anything else can be sent as raw JSON.
- Clicks and typing use `chrome.debugger`, attached only for the action and detached right after.
- While the server runs, any local process can drive the browser through it, so the docs must say to stop it when done.
- The bridge also appends extension events to a local JSONL log, since the worker cannot write files.

## R9. Development comfort

- The extension reloads itself within about 30 s of any change to its files, the manifest included. It can be switched off at
  the bottom of the list page.
- A change to the native host's files counts too. The browser starts a new host with each reload, and only then.
- The reload waits while it would cost something: a page's comment tool has a recording not sent, words the storage refused,
  or words typed in the last 10 minutes. It comes at the first look after.
- `npm test` runs every unit test with no dependencies.

## R10. The call page: links open beside it

- A link clicked on the call page (the call-larry skill's `CallLarry/board/index.html`) opens in the normal window furthest
  to the right, and that window comes to the front. The call page stays in view.
- If that window already has the page open, or is still loading it, it shows that tab again.
- With no second window, or only minimized, popup or private ones, the link opens as usual. No other page is affected.

## R11. Comment on any page

Highlight words on any web page, write a comment, press Send, and it lands in the chat with your agent, on that page's
own thread. The answers show beside the page.

**What you see**

- **Comment on this page** in the toolbar icon's right-click menu puts the comment tool on the page in front. Choosing
  it again takes the tool away. A plain click on the icon still opens the list (R4).
- The same entry is in the page's own right-click menu. On selected text it is **Comment on “…”** instead, which opens the
  tool if it is not open and starts a comment on that text. All the limits below hold for both, and what stops them shows
  in the page and on the icon. Neither needs a new permission.
- **A click on the selected words** starts a comment on them too, as on the blog, where it takes a double-click. Here one
  click or two do the same.
  - Not a click that ends a drag, makes a selection or has a key held; not on a link, button, field or editable text; not one
    that the page uses or makes itself. Those do what they always did. So does a click beside the selection.
  - Not on a page with its own comment tool, and not in a frame.
  - People also click a selection to be rid of it. So where the tool may not start, such a click only clears the
    selection, and the reason is in the log alone. A tool that fails or hangs still says so.
  - It needs a small script in every web page. That script reads nothing until a press, tells the worker only that there
    was such a click, and sends nothing of the page. It needs no new permission.
  - The list page has a switch for it, on by default.
- The same is a command with no default key, since a browser gives an extension four default keys at most and the card
  has them. Set one at `edge://extensions/shortcuts`. "A press" below is any of these.
- The tool never comes by itself: not on a page load, not after a reload, not in another tab.
- With the tool on, selecting text shows a **Comment** bubble. It opens a box with the quote, one text field and **Send**,
  which sends that one comment at once. On a touch screen it also has a × to close it.
  - ⌘ or Ctrl with Enter sends too, and so does pressing Enter twice. Line breaks that dictation puts in never send.
  - A comment that could not go stays. The icon shows how many there are, and **Comments** in its menu has **Retry** for them.
- The tool is one icon in the corner. A press on it opens a menu: how the agent is, **Chat** and **Talk**. The dot on the icon
  is green while the agent is idle, amber while busy, and red with a ! when it is down or the last request failed. It is asked as the
  tool opens and once a minute after that, and a press on its line in the menu asks again.
- **Chat** opens the page's conversation: answers, and a box to write without a quote. There Enter is
  Send. Line breaks never send, unlike on the blog: dictation often pastes its text, and pasted text must not send
  itself.
  - Each question is a card with its short answer, and follow-ups stay inside it. **Ask about this** on a card makes the
    next message a follow-up. The server decides which message belongs to which card. When it sends no cards, or too many
    for one message from the host, the panel shows the messages one after another.
- **Talk** records what you say while you point at things in the page. **Stop** keeps the recording and sends
  nothing, and a recording stops by itself after 5 minutes. **Send** sends it, and the words are written down on the
  server, each beside what you pointed at. They do not show while you speak, unlike on the blog.
  - The microphone is the extension's. The first press opens a tab that asks for it, once. No site is ever asked or
    given one.
  - Recording starts as soon as the microphone is open, and waits for nothing else. The hidden page that records is open
    from the browser's start, and within 30 seconds again if the browser closes it. It lists the microphones when it
    opens, which opens none.
- Escape closes the box in front and keeps its words. It does not also reach the page.
- It is the same tool the blog uses (`annotate.js`), packed with the extension. There is no second one. The packed copy
  names the commit it came from. Its comments and its default server address are taken out, and nothing else is changed.
  One command takes the newest from the blog's main branch, and a test fails while the copy is behind it.
- A page that brings its own (`window.blogAnnotate`) keeps its own. The press puts nothing there and says so.

**Words are never lost**

- Taking the tool away, Escape, a reload or closing the tab keeps what was typed. It is there when the tool next opens
  on that page, marked unfinished.
- A comment that could not be sent stays, says why, and has **Retry**. It is never sent again by itself. A retry after
  an answer that got lost makes no second message.
- If the words cannot be kept, the tool says so at once, does not close, and the browser asks before the tab closes. It
  keeps trying, and the message goes when they are saved.
- After Back, the earlier page's tool still works. A press takes away only the tool of the page in front.

**Privacy**

- Nothing about the page or your words goes out before you press Send: no address, and no reading of the page's thread.
  Reading starts once something was sent from that page.
- One request does go before that: how the agent is, for the dot, once a minute while the tool is open. It names no page and
  holds no credential unless the server wants one for reading, and pages asking at once share it. So the server can tell that the
  tool is open somewhere, not where.
- That holds for the browser's own help too. Edge sends what is typed in any text box to Microsoft while you type, for its
  text prediction, and a browser may do the same for spelling. The tool's boxes say no to both, so they have no
  predictions and no red lines under words.
- A message holds the quote, the note, the page's title and its
  address, and an id of its own so a retry is recognised. A follow-up also names the card it is about. Its last line says where the quote is: the path to its element
  in tag names and counts, which match it is when the words are there more than once, and up to 30 characters of the page
  on each side. Never an id, a class or another attribute, which can be private. On a feed reader the article's original
  address comes after that. Nothing else.
- A recording holds the sound, the page's title and address, and the trace: for each thing the pointer was over, its tag,
  the heading above it and the first 160 characters of its text. So text you only passed over goes too. No id and no
  file name does. On a feed reader the article's original address is in the title.
- The microphone is on only between Talk and Stop, though the hidden page that records is always open. It goes off when the
  tool, the tab or the page goes, and nothing of that recording is sent.
- The address goes without its `#` part, a user name or password, and its whole query. The only exception is a short
  list of sites whose query says which page it is, such as a video's id, and there only the listed names stay. Anything
  not on the list is dropped, so nobody has to guess what looks like a login. A secret in the path or the title cannot
  be recognised: such sites belong on the block list.
- Sending and reading go through the native host. The page never holds the chat server's address or credential, and
  neither does the extension: the host reads both when needed, from where the `larry` command keeps them.
- **What a page set on it can still read:** everything typed, dictated or pasted into a text box of the tool, and a
  draft that is in the box, while the cursor is there. It can also put words of its own into that box, as late as the
  moment you send. It cannot press Send. **The block list is the real protection:** list every site that must not
  know what you write about it.
- **It can also search what the tool shows.** `window.find` looks inside a closed shadow root in Chromium, though not in
  WebKit. A match is selected, and a page can stretch a selection and read it. So a page set on it can read everything an open
  box shows, answers and kept comments included, with nothing selected by you. It finds nothing in a closed box.
- Otherwise the page finds nothing: not the comments still kept, not a closed draft, not the answers. The tool draws in a
  closed shadow root and keeps its words in the extension's own storage, never the site's. That storage is on this Mac,
  in the browser's profile, until the comment is sent or discarded.
- The tool's text selects and copies like any other text, so a page can read what you select there too. That is accepted.
- For each page something was sent from, a marker with that page's address is kept, so that its answers can be read
  later. It ends 30 days after the last Send from there, and the answers then show again after the next Send. Words not
  yet sent never expire.
- What any page can notice: that something was added to it, and which words are highlighted.
- Never in a private window, even when the extension is allowed there.

**The block list**

- It is optional. Comments start only at your own press, so with no file, or an empty one, no site is blocked.
- A local file, not in this repo, names the sites where the tool never starts and from which nothing is ever sent or
  read: `~/Library/Application Support/browser-tab-helper/comment-block.json`, such as `["example.com"]`. A name covers
  its subdomains too. An IPv6 address goes in its brackets, and an IPv4 address also covers its form inside IPv6.
- It is read at every press and at every send, so a change counts at once.
- The extension checks it before it puts anything of the tool in the page, and the host checks it again before it sends or reads.
- On a feed reader the article's own site counts too: nothing is sent about an article from a blocked site.
- **A broken list turns the tool off everywhere**, and a press opens the list page, which says what is wrong. Broken is a
  file that cannot be read, is not a JSON list, or has an entry that is not a site's name: a typo must not open the sites
  it was to keep out.
- On a blocked site a press puts no tool in the page and reads nothing there. A line in the corner says why (see below).

**A press always shows something**

- A press that does not open the tool says why, in one red line in the corner of the page, for 12 seconds. The icon has the same
  words in its tooltip. Where the page shows no line (it refuses scripts, or is stuck) and the icon is not on the toolbar, the list
  page opens with them.
- The line is in a closed shadow root. It holds only the extension's own words and goes on any page, a blocked site
  too. The page can notice that something was added, not what it says.
- After 1 second without the tool, a grey line says what it is waiting for. A second press meanwhile says it again.
- Each step has a limit: 5 seconds for the helper and 3 for each step in the page. The line then names the step. A helper that is
  only slow gets this line too; one that is missing opens the list page with how to set it up.
- A page still arriving gets the tool too. The press waits about a second at most for the rest of it.

**The log of presses**

- `~/Library/Logs/browser-tab-helper/comment-clicks.jsonl`, for this user only. The native host writes it. While the host is away the
  extension keeps the entries, 500 at most, and hands them over later. Handed over twice, an entry is still written once.
- A line when a press starts, so that one that hangs leaves a trace, and one when it ends: the time, the press's number, the
  version, the site's name, page, selection or click, each step with its milliseconds, how many frames were asked for a password field,
  how it ended with a fixed reason, and the total.
- Never the path, the query, the title, selected or typed words, or the browser's own error texts, which can quote the address.
  The host drops anything not on its list of fields. A private window has no site in it.
- At about 1 MB the file becomes the one older file.

**A page with a password field**

- The tool never starts on a page that has a password field, and nothing is recorded, sent or read from one. The block list needs
  your upkeep; this does not.
- A password field is what R7 calls a masked field: `type=password`, `autocomplete` containing `password`, or a field masked
  with `-webkit-text-security`. One is enough, in the page, in an open shadow root, or in any frame the extension may look
  into, another site's included. It asks for no new permission.
- **A hidden one counts too.** A login form that is closed now can open without anything else changing, and a page can hide
  one in more ways than a check can know. The price: a site that keeps a closed login form in every page gets no tool.
- It is checked at the press, before the tool is put in the page, and again just before each send and each reading of the
  answers, since a login form can come later. Between those, a tool that is open stays. Asking how the agent is does not
  check, since it holds nothing of the page.
- At a press, a line in the corner says so, as on a blocked site, and says when the field is one you cannot see.
- On a page still arriving, it is checked once more when the page is in. If a field came, the tool closes.
- With the tool open, that send or reading does not go out, and the tool closes. A notice in the corner says why for some
  seconds, and so does the icon. Words not sent are kept, and are there when the tool next opens on that page. When they
  cannot be kept, the tool stays open and sends nothing.
- When the page cannot be checked in 3 seconds, nothing starts and nothing is sent. The tool stays, and says to try again.
- The check runs in the extension's own script world, so the page's scripts cannot change its answer. They can still draw a
  field that is none of the three.
- **Not covered:** a closed shadow root; a frame the browser keeps extensions out of, such as a `data:` address or another
  extension's; a password field shown as plain text without `autocomplete`; a login that asks for the name first and the
  password on the next page; a one-time code or card number. The host cannot check any of this, unlike the block list.

**One of many on a page: an article in a feed reader, a post on X**

- The address of a feed or a list of posts does not say which one is meant. There a comment, a recording and the chat
  belong to the article or the post: its own thread, and a title of its own.
- The rules are a few lines a site, in `src/data/article-sites.js`. On it now: The Old Reader and X. No other site gets
  `src/content/articles.js`, which reads them.
- Which one: the one you last clicked, selected in or moved to with the site's own keys, until you scroll past it.
  Otherwise the one a quarter of the way down. The open chat follows. A note box stays with the one it was opened on.
- In a feed reader:
  - The title is the article's title and its feed's name.
  - In a list of titles, the article is the one that is open.
  - A comment also ends with the article's original address, cut down like any other. It is left out when the message has
    no room for it. The thread has the reader's own address of the article, since cut-down original addresses can be the
    same for two articles.
  - A recording has the original address at the end of its title, since the server passes on nothing else that could hold
    it. The title is shortened for it, but the address is left out where under 40 characters of the title would remain.
  - The original address is stored with words not sent yet, so it still goes with them, and still counts for the block
    list, after a reload when the article is not on the page. It is deleted once no such words are left.
- On X:
  - The address is the post's own, and the title is its first words and its author's name.
  - Words in no post, such as a profile's, belong to the page. So does the chat while the first post is still low in the
    window, and a comment on an ad.
  - On a post's own page the chat is about that post, however far down the replies you are. A comment on a reply belongs
    to the reply.
  - A quoted post belongs to the post that quotes it.

**Edge cases**

- Only `http:` and `https:` pages. The browser's own pages, the add-on store, PDFs and `file:` pages say it cannot work
  there. Text drawn on a canvas (Google Docs) or inside a frame cannot be selected for a comment; Chat still works.
- One thread per page address, the query left out. On a site that is not on the list above and names its pages in the
  query, all those pages share one thread, and the agent is not told which one it was. Adding the site to the list fixes
  that. On it now: YouTube (`v`) and Hacker News (`id`).
- A page that changes in place (a video site's next video): the comments, the chat and the address follow it. A note box
  already open stays with the page it was opened on.
- A page's own open dialog may keep the focus or cover the tool. Close it first.
- Vimium-style extensions cannot see the text field in a closed root (R2 uses an open one for that reason). So while a box
  of the tool has the focus, the tool's host element says it is editable: letters all arrive, and Vimium does nothing. With
  the focus anywhere else its keys work as ever, with the tool open too. Vimium keeps Escape and only takes the focus away.
  The tool sees that and closes the box, as Escape does.
- A recording not sent is kept only until the page goes, and the browser asks before that. If the recorder ends by itself,
  what was said until then is kept, and the tool says so.
- When the extension reloads (R9) with the tool open, that tool is cut off: at the next word or Send it says so in the
  corner, and to reload the page.
  The words typed until then are kept.
- With the host missing the tool does not start, and says how to install it. If it stops later, Send says so and keeps
  the comment.
- A conversation too long for one answer shows its newest part.

**Accepted when**

- Unit tests cover: the address rules, with a token in the query sent neither when sending nor when reading; the block
  list missing, broken, empty, exact, subdomain and look-alike (`notexample.com`); both checks, each with the other left
  out; the host's requests against a stand-in server, redirects refused, a credential file others can read refused, and
  no address, credential or message text in any error or log.
- In a headless browser (Chromium when there is one, else WebKit with a stand-in for the browser's own calls), on a page
  with a strict content policy and its own single-key shortcuts:
  - a press shows the tool and a second one leaves nothing behind, three times in a row,
  - no request but the one for the dot leaves before Send, and then exactly one,
  - the dot follows the agent from idle to busy to down, and what asks for it holds nothing of the page,
  - in Edge itself, which Chromium cannot stand in for: no typed word is in anything Edge sends, its own services included,
  - a click in the note box puts the cursor there, text inserted as dictation does lands in it, Escape closes it, and
    the page hears none of those keys,
  - words typed and not sent are there after a second press, and after a reload,
  - a script in the page finds neither a saved note nor an answer in the document, the site's storage or `window` (what is
    in the box with the cursor, what is selected in the tool, and what `window.find` reaches are the exceptions named
    under Privacy),
  - a double click in an answer selects the word,
  - nothing is put into a blocked site, a private window, a page with its own tool, or a page with a password field: plain,
    hidden, in an open shadow root, in a frame of the same site and of another,
  - Talk with a pretend microphone: the recorder's page is there before any press and again after it was closed, the
    microphone opens at the press and not before, recording starts before the meter, the first press opens the tab that
    asks, Stop sends nothing, Send sends one recording with no query and no element's id, and the site itself has been granted no microphone,
  - a password field that comes while the tool is open: Send sends nothing, the tool goes and says why, and the words are
    there once the field is gone.
- A marker older than 30 days goes, and a newer one and every unsent word stay.
- By hand in Edge: Talk with the real microphone, dictation into the note box and the chat box, Escape after dictation, and one real comment and answer.

**Open:** a frame served by the extension, with the text boxes and the answers in it, would keep the page from hearing
what is typed, from adding words and from searching the answers. Worth doing if the block list proves too little.

**Not here:** commenting from a phone, other people's comments, and the `comments` requests of R7, which still work only
on a page's own tool. Sites that load the comment tool themselves keep doing so.

## R12. Updates by themselves

A Mac can keep the folder its browser loads at the newest version of main that passed its tests (`tools/update.js`). Off
until `node tools/update.js on`.

- It looks every five minutes. A new main is tested in a scratch copy with `npm run test-release`: the browser checks, then
  the unit tests. The folder moves only when they pass, and only forward.
- **A failing main leaves the folder alone.** A second try may pass, since a busy Mac can fail a browser check; the first
  try's output is kept. A version that failed is not tested again by itself, and the next one is.
- The release tests leave out one unit test, that the packed comment tool is the blog's newest. It fails when the blog
  changes, which says nothing about the version.
- When main cannot be reached, the tests cannot run (no Chromium), or its own notes cannot be read, nothing moves.
- A folder with changes or commits of its own is left as it is.
- Each round takes the newest main, one round at a time. One over 30 minutes is stopped and counts as failed.
- A notification says when it moved, when a version failed and when it cannot test, once each.
- `back` restores the version before the last move. The one left is not taken again; a newer one is.
- `hotfix` moves first and says it is not fully tested. The tests follow, and a failure says how to go back.
- It restarts nothing. The extension reloads itself and its host (R9), after a recording or unsent words.

**Accepted when** `test/update.test.js` passes, and in a real browser an edit to the native host alone starts a new one.
