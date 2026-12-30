// Packed by tools/update-annotate.js from the blog's assets/js/annotate.js at 3f6f4de350cf56d7cb1833f48ca9bfaf12350199. Do not edit.
(function () {
  "use strict";
  var FLAG_KEY = "blogAnnotate";
  var TOKEN_KEY = "blogAnnotateToken";
  var BUF_KEY = "blogAnnotateBuffer";
  var SENT_KEY = "blogAnnotateSent";
  var HANDLED_KEY = "blogAnnotateHandled";
  var COCKPIT_KEY = "blogLarryCockpit";
  var DEFAULT_COCKPIT = "";
  var COCKPIT_TIMEOUT_MS = 8000;
  var DRAFT_KEY = "blogAnnotateDraft:";
  var UNSENT_KEY = "blogAnnotateUnsent:";
  var PR_CACHE_KEY = "blogAnnotateOpenPrs";
  var PR_CACHE_MS = 10 * 60 * 1000;
  var BLOG_REPO = "idvorkin/idvorkin.github.io";
  var REPO_API = "https://api.github.com/repos/" + BLOG_REPO;
  var CTX = 30;
  var SETTINGS_VERSION = 1;
  var GIVEN = window.blogAnnotateSettings || {};
  var TRANSPORT = (function (t) {
    return t && typeof t.send === "function" && typeof t.read === "function"
      ? t
      : null;
  })(window.annotateTransport);
  var TALK = (function (t) {
    return t && typeof t.open === "function" && typeof t.send === "function"
      ? t
      : null;
  })(TRANSPORT && TRANSPORT.talk);
  var ROOT = (function (r) {
    var node = r && (r.nodeType === 1 || r.nodeType === 11);
    return node && r.id !== "annotateRoot" ? r : null;
  })(window.annotateRoot);
  var SHADOW = ROOT && ROOT.host ? ROOT : null;
  var THREAD = TRANSPORT ? null : GIVEN.thread || null;
  var OWN_WAY = !!(THREAD || TRANSPORT);
  var GISTS = !OWN_WAY && GIVEN.gist !== false;
  var TRANSPORT_TIMEOUT_MS = 20000;
  var SENT_FROM_KEY = "blogAnnotateSentFrom:";
  var ENTER_SAVE_MS = 400;
  var DOUBLE_PRESS_MS = 500;
  var DOUBLE_PRESS_PX = 24;
  var home = null;
  var parts = [];
  var undo = [];
  var closed = false;
  if (ROOT) {
    home = document.createElement("div");
    if (SHADOW) {
      home.tabIndex = -1;
      home.style.outline = "none";
    }
    ROOT.appendChild(home);
  }
  function put(el, where) {
    parts.push(el);
    return (where || home || document.body).appendChild(el);
  }
  function byId(id) {
    return home ? home.querySelector("#" + id) : document.getElementById(id);
  }
  function cover() {
    return home || document.documentElement;
  }
  function on(target, type, fn, capture) {
    if (closed) return;
    target.addEventListener(type, fn, !!capture);
    undo.push(function () {
      target.removeEventListener(type, fn, !!capture);
    });
  }
  function listen(type, fn, capture) {
    if (!SHADOW) return on(document, type, fn, capture);
    on(
      document,
      type,
      function (e) {
        if (e.target !== SHADOW.host) fn(e);
      },
      capture
    );
    on(SHADOW, type, fn, capture);
  }
  if (SHADOW)
    (
      "keydown keypress keyup beforeinput input compositionstart " +
      "compositionupdate compositionend copy cut paste focusin focusout " +
      "pointerdown pointerup mousedown mouseup click dblclick touchstart " +
      "touchmove touchend touchcancel contextmenu auxclick wheel dragenter " +
      "dragover dragleave drop"
    )
      .split(" ")
      .forEach(function (type) {
        on(SHADOW, type, function (e) {
          e.stopPropagation();
        });
      });
  function addStyle(text, scope) {
    if (SHADOW && window.CSSStyleSheet && "adoptedStyleSheets" in scope) {
      try {
        var sheet = new CSSStyleSheet();
        sheet.replaceSync(text);
        scope.adoptedStyleSheets = [].slice
          .call(scope.adoptedStyleSheets)
          .concat([sheet]);
        undo.push(function () {
          scope.adoptedStyleSheets = [].filter.call(
            scope.adoptedStyleSheets,
            function (s) {
              return s !== sheet;
            }
          );
        });
        return;
      } catch (e) {
      }
    }
    var el = document.createElement("style");
    el.textContent = text;
    put(el, scope === document ? document.head : home);
  }
  function memoryStore() {
    var held = {};
    return {
      getItem: function (k) {
        return Object.prototype.hasOwnProperty.call(held, k) ? held[k] : null;
      },
      setItem: function (k, v) {
        held[k] = String(v);
      },
      removeItem: function (k) {
        delete held[k];
      },
      key: function (i) {
        return Object.keys(held)[i] || null;
      },
      get length() {
        return Object.keys(held).length;
      },
    };
  }
  if (TRANSPORT && !TRANSPORT.storage) TRANSPORT.storage = memoryStore();
  function store() {
    return TRANSPORT ? TRANSPORT.storage : localStorage;
  }
  function isDoublePress(prev, press) {
    if (!prev) return false;
    var dx = press.x - prev.x;
    var dy = press.y - prev.y;
    return (
      press.t - prev.t >= 0 &&
      press.t - prev.t <= DOUBLE_PRESS_MS &&
      dx * dx + dy * dy <= DOUBLE_PRESS_PX * DOUBLE_PRESS_PX
    );
  }
  var INTENTS = [
    "fix",
    "cut",
    "rewrite",
    "expand",
    "check",
    "question",
    "note",
  ];
  var DEFAULT_INTENT = "note";
  function noteEnterStep(prev, next, caretAtEnd, lastAt, now) {
    if (!caretAtEnd || next.slice(0, prev.length) !== prev) {
      return { save: false, lastAt: null };
    }
    var tail = /\s*$/.exec(next.slice(prev.length))[0];
    var enters = tail.split("\n").length - 1;
    var hasText = next.trim() !== "";
    if (enters >= 2) return { save: hasText, lastAt: null };
    if (enters === 0) return { save: false, lastAt: null };
    if (hasText && lastAt !== null && now - lastAt <= ENTER_SAVE_MS) {
      return { save: true, lastAt: null };
    }
    return { save: false, lastAt: now };
  }
  function enterOpensComposer(e, isLive, composerOpen, bubbleShown) {
    if (!isLive || composerOpen || !bubbleShown) return false;
    if (e.key !== "Enter" || e.repeat || e.isComposing || e.defaultPrevented)
      return false;
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
    var t = e.target;
    if (t && t.nodeType === 1) {
      if (t.isContentEditable) return false;
      if (/^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(t.tagName)) return false;
    }
    return true;
  }
  function pageSource(hostname, pathname, override) {
    var segs = String(pathname || "/")
      .split("/")
      .filter(function (s) {
        return s !== "";
      });
    var repo = String(override || "").trim();
    if (!repo) {
      var m = /^([a-z0-9-]+)\.github\.io$/i.exec(String(hostname || ""));
      if (!m || !segs.length) return { repo: "", path: "" };
      repo = m[1] + "/" + segs[0];
    }
    var rest = override ? segs : segs.slice(1);
    var path;
    if (!rest.length || /\/$/.test(pathname)) {
      path = rest.concat(["index.html"]).join("/");
    } else {
      var last = rest[rest.length - 1];
      if (last.indexOf(".") < 0) rest[rest.length - 1] = last + ".html";
      path = rest.join("/");
    }
    try {
      path = decodeURIComponent(path);
    } catch (e) {
    }
    return { repo: repo, path: path };
  }
  function meta() {
    if (TRANSPORT) return {};
    var el = document.getElementById("blog-annot-meta");
    return (el && el.dataset) || {};
  }
  function pageFile() {
    var path = String(meta().sourcePath || "").replace(/^\.?\//, "");
    if (path) return { repo: BLOG_REPO, path: path, branch: "" };
    var src = pageSource(
      window.location.hostname,
      window.location.pathname,
      GIVEN.repo
    );
    src.branch = GIVEN.branch || "";
    return src;
  }
  function prsTouchingPath(prs, path) {
    var want = String(path || "").replace(/^\.?\//, "");
    if (!want || !Array.isArray(prs)) return [];
    return prs.filter(function (pr) {
      return (pr.files || []).indexOf(want) !== -1;
    });
  }
  function chatPollDelay(fails, baseMs, maxMs) {
    var n = Math.max(0, Math.min(fails || 0, 30));
    return Math.min(baseMs * Math.pow(2, n), maxMs);
  }
  function clockTime(ms) {
    if (!ms) return "never";
    var d = new Date(ms);
    return [d.getHours(), d.getMinutes(), d.getSeconds()]
      .map(function (n) {
        return (n < 10 ? "0" : "") + n;
      })
      .join(":");
  }
  function chatFailWhat(f) {
    var what =
      f.kind === "http"
        ? "HTTP " + f.status + (f.status === 404 ? " (no page chat)" : "")
        : f.kind === "transport"
          ? f.error
          : f.kind === "timeout"
            ? "timeout"
            : "network refused";
    var told = f.kind === "http" || f.kind === "transport";
    return what + (f.error && !told ? " (" + f.error + ")" : "");
  }
  function chatFailLine(f) {
    var host = "";
    try {
      host = new URL(f.cockpit).host;
    } catch (e) {
      host = String(f.cockpit || "no Cockpit");
    }
    var parts = [
      "Can't reach Larry: " + chatFailWhat(f),
      "last ok " + clockTime(f.lastOkAt) + ", tried " + clockTime(f.lastTryAt),
    ];
    if (f.fails)
      parts.push(
        "retry " +
          f.fails +
          (f.nextMs ? " in " + Math.round(f.nextMs / 1000) + " s" : "")
      );
    if (f.kind !== "transport") parts.push(host);
    if (f.hidden) parts.push("tab was hidden");
    return parts.join(" · ");
  }
  function chatPollLogLine(p) {
    return (
      clockTime(p.at) +
      " " +
      (p.ok ? "ok " + p.status : "✗ " + chatFailWhat(p)) +
      " " +
      p.ms +
      " ms" +
      (p.hidden ? " (tab hidden)" : "")
    );
  }
  function checkGet(env, url) {
    var t0 = env.now();
    var ctl =
      typeof AbortController === "function" ? new AbortController() : null;
    var timedOut = false;
    var timer = setTimeout(function () {
      timedOut = true;
      if (ctl) ctl.abort();
    }, env.timeoutMs);
    return env
      .fetch(url, { cache: "no-store", signal: ctl ? ctl.signal : undefined })
      .then(
        function (res) {
          return res.json().then(
            function (j) {
              return { status: res.status, ok: res.ok, body: j || {} };
            },
            function () {
              return { status: res.status, ok: res.ok, body: {} };
            }
          );
        },
        function (err) {
          return {
            status: 0,
            kind: timedOut ? "timeout" : "network",
            error: String((err && err.message) || err),
          };
        }
      )
      .then(function (r) {
        clearTimeout(timer);
        r.ms = Math.round(env.now() - t0);
        return r;
      });
  }
  function checkFailText(r, timeoutMs) {
    if (r.kind === "timeout")
      return (
        "no answer in " +
        timeoutMs / 1000 +
        " s (the usual sign of being off Tailscale)"
      );
    if (r.kind === "network")
      return (
        "network error after " +
        r.ms +
        " ms: " +
        r.error +
        ". The browser does not say which: not on Tailscale, DNS, " +
        "certificate, CORS, or a Local Network Access block"
      );
    return "HTTP " + r.status + " in " + r.ms + " ms";
  }
  function localNetworkState(permissions) {
    if (!permissions || typeof permissions.query !== "function")
      return Promise.resolve("unknown");
    return Promise.resolve()
      .then(function () {
        return permissions.query({ name: "local-network-access" });
      })
      .then(
        function (p) {
          return (p && p.state) || "unknown";
        },
        function () {
          return "unknown";
        }
      );
  }
  function aliasPaths(raw) {
    var list;
    try {
      list = [].concat(JSON.parse(raw || "null"));
    } catch (e) {
      return [];
    }
    return list
      .filter(function (a) {
        return typeof a === "string" && a.trim();
      })
      .map(function (a) {
        return "/" + a.trim().replace(/^\/+/, "");
      });
  }
  function aliasQuery(aliases) {
    return (aliases || [])
      .map(function (a) {
        return "&alias=" + encodeURIComponent(a);
      })
      .join("");
  }
  var LOCAL_NETWORK = {
    granted: ["pass", "granted"],
    denied: [
      "fail",
      "denied, so this page cannot reach a tailnet address. Allow " +
        "Local network access in this site's settings (the icon left of the address)",
    ],
    prompt: [
      "info",
      "not decided yet: the browser asks on the first Cockpit request, " +
        "and a dismissed prompt fails as a network error",
    ],
    unknown: ["info", "not reported by this browser"],
  };
  function connectionCheck(env) {
    var steps = [];
    function add(name, status, detail) {
      var s = { name: name, status: status, detail: detail };
      steps.push(s);
      if (env.onStep) env.onStep(s);
    }
    var stored =
      env.stored === null || env.stored === undefined ? "" : String(env.stored);
    var valid = cockpitOrigin(stored);
    var target;
    if (env.sameHost) {
      target = "https://" + env.host;
      add(
        "Cockpit address",
        "pass",
        "this host, " +
          target +
          (stored ? " (saved address " + stored + " is not used here)" : "")
      );
    } else if (valid) {
      target = valid;
      add("Cockpit address", "pass", "saved: " + valid);
    } else {
      target = cockpitOrigin(env.fallback);
      add(
        "Cockpit address",
        "fail",
        (stored
          ? 'saved value "' +
            stored +
            '" is not a Cockpit address (https on a .ts.net name or localhost)'
          : "not paired") +
          "; testing the published address " +
          target
      );
    }
    var answered = false;
    var statusOk = false;
    var lnaBefore = "unknown";
    var lna = "unknown";
    function knownLna(state) {
      return LOCAL_NETWORK[state] ? state : "unknown";
    }
    return localNetworkState(env.permissions)
      .then(function (state) {
        lnaBefore = knownLna(state);
        return checkGet(env, target + "/larry/status");
      })
      .then(function (r) {
        return localNetworkState(env.permissions).then(function (state) {
          lna = knownLna(state);
          return r;
        });
      })
      .then(function (r) {
        answered = r.status > 0;
        statusOk = !!r.ok;
        if (r.ok) {
          add(
            "Cockpit status",
            "pass",
            "HTTP " +
              r.status +
              " in " +
              r.ms +
              " ms, Larry " +
              (r.body.state || "state unknown")
          );
        } else {
          add(
            "Cockpit status",
            "fail",
            checkFailText(r, env.timeoutMs) +
              (r.kind === "timeout" && lnaBefore === "prompt"
                ? ", or the browser's Local network access prompt was left unanswered"
                : "")
          );
        }
        var lnaRow =
          answered && (lna === "denied" || lna === "prompt")
            ? [
                "info",
                (lna === "denied" ? "denied" : "not decided yet") +
                  ", but the Cockpit answered, so it is not in the way here",
              ]
            : LOCAL_NETWORK[lna];
        add(
          "Local network access",
          lnaRow[0],
          lnaRow[1] +
            (lnaBefore !== lna && lnaBefore !== "unknown"
              ? " (was " + lnaBefore + " before this check's request)"
              : "")
        );
        if (!answered) {
          add("Page chat", "info", "skipped: the Cockpit did not answer");
          return;
        }
        return checkGet(
          env,
          target +
            "/page-chat?page=" +
            encodeURIComponent(env.page) +
            aliasQuery(env.aliases)
        ).then(function (c) {
          if (c.ok) {
            var n = (c.body.messages || []).length;
            add(
              "Page chat",
              "pass",
              "HTTP " +
                c.status +
                " in " +
                c.ms +
                " ms, " +
                (c.body.thread || n
                  ? n +
                    " message" +
                    (n === 1 ? "" : "s") +
                    " on this page's thread"
                  : "no thread for this page yet")
            );
          } else if (c.status === 404) {
            add("Page chat", "fail", "HTTP 404: this Cockpit has no page chat");
          } else {
            add("Page chat", "fail", checkFailText(c, env.timeoutMs));
          }
        });
      })
      .then(function () {
        add("Page origin", "info", env.pageOrigin);
        var st = env.storage;
        if (!st || typeof st.persisted !== "function") return "unknown";
        return Promise.resolve(st.persisted()).then(
          function (p) {
            return p
              ? "persistent"
              : "not persistent (the browser may clear the saved address)";
          },
          function () {
            return "unknown";
          }
        );
      })
      .then(function (storage) {
        add("Storage", "info", storage);
        add("Browser", "info", env.userAgent || "unknown");
        return {
          steps: steps,
          cockpit: target,
          answered: answered,
          statusOk: statusOk,
        };
      });
  }
  var CHECK_MARK = { pass: "✓", fail: "✗", info: "·" };
  function connectionReport(result, at, polls) {
    var lines = ["Connection check, " + at].concat(
      result.steps.map(function (s) {
        return (CHECK_MARK[s.status] || "·") + " " + s.name + ": " + s.detail;
      })
    );
    if (polls && polls.length)
      lines = lines
        .concat(["Recent page-chat polls (oldest first):"])
        .concat(polls.map(chatPollLogLine));
    return lines.join("\n");
  }
  var TALK_MAX_MS = 5 * 60 * 1000;
  var TALK_TIMEOUT_MS = 90000;
  var TALK_BEHIND_MS = 2500;
  var TALK_LEAD_MS = 100;
  var TALK_QUIET_MS = 3000;
  var TALK_GAIN = 4.2;
  var TALK_MOVE_MS = 250;
  var TALK_MAX_SAMPLES = 4000;
  var TALK_MAX_TARGETS = 2000;
  var TALK_BLOCKS =
    "p,li,dt,dd,h1,h2,h3,h4,h5,h6,pre,blockquote,figure,img,svg,video," +
    "canvas,td,th,table";
  var TALK_CHROME = '[id^="blog-annot-"],#dev-info-banner';
  var TALK_INLINE =
    /^(A|ABBR|B|CODE|EM|I|KBD|MARK|S|SMALL|SPAN|STRONG|SUB|SUP|U)$/;
  var TALK_WORD = /[^\s.,;:!?()"“”[\]{}<>]/;
  function talkBlock(el) {
    if (el && el.nodeType !== 1) el = el.parentElement;
    if (!el || !el.closest) return null;
    if (el.closest(TALK_CHROME)) return null;
    var block = el.closest(TALK_BLOCKS);
    if (block) return block;
    for (var n = el; n && n.nodeType === 1; n = n.parentElement) {
      if (n === document.body || n === document.documentElement) break;
      if (TALK_INLINE.test(n.tagName)) continue;
      for (var c = n.firstChild; c; c = c.nextSibling)
        if (c.nodeType === 3 && /\S/.test(c.data)) return n;
    }
    return null;
  }
  function talkClean(s, cap) {
    return String(s || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, cap);
  }
  function talkDescribe(el) {
    var tag = el.tagName.toLowerCase();
    var heading = "";
    if (!/^h[1-6]$/.test(tag)) {
      var hs = document.querySelectorAll("h1,h2,h3,h4");
      for (var i = 0; i < hs.length; i++) {
        if (hs[i].compareDocumentPosition(el) & 4) heading = hs[i];
        else break;
      }
      heading = heading ? talkClean(heading.textContent, 200) : "";
    }
    var quote;
    if (tag === "img")
      quote =
        el.getAttribute("alt") ||
        el.getAttribute("title") ||
        (TRANSPORT
          ? ""
          : String(el.getAttribute("src") || "")
              .split("/")
              .pop());
    else if (tag === "svg")
      quote =
        el.getAttribute("aria-label") ||
        (el.querySelector("title") || {}).textContent ||
        el.textContent;
    else quote = el.textContent;
    var out = { tag: tag, heading: heading, quote: talkClean(quote, 160) };
    if (el.id && !TRANSPORT) out.id = talkClean(el.id, 100);
    return out;
  }
  function talkWordAt(x, y, el) {
    if (x === null || x === undefined) return "";
    var node, off;
    try {
      if (document.caretPositionFromPoint) {
        var cp = document.caretPositionFromPoint(x, y);
        if (!cp) return "";
        node = cp.offsetNode;
        off = cp.offset;
      } else if (document.caretRangeFromPoint) {
        var r = document.caretRangeFromPoint(x, y);
        if (!r) return "";
        node = r.startContainer;
        off = r.startOffset;
      } else return "";
    } catch (e) {
      return "";
    }
    if (!node || node.nodeType !== 3) return "";
    var block = talkBlock(node);
    if (!block || block !== talkBlock(el)) return "";
    var text = node.data;
    var a = off;
    var b = off;
    while (a > 0 && TALK_WORD.test(text[a - 1])) a--;
    while (b < text.length && TALK_WORD.test(text[b])) b++;
    return text.slice(a, b).slice(0, 60);
  }
  function pointTrace() {
    var els = [];
    var targets = [];
    var samples = [];
    var last = null;
    return {
      targets: targets,
      samples: samples,
      elementOf: function (i) {
        return i === null || i === undefined ? null : els[i];
      },
      add: function (k, p, x, y, t, el, w) {
        if (samples.length >= TALK_MAX_SAMPLES) return null;
        var b = talkBlock(el);
        var i = b ? els.indexOf(b) : -1;
        if (b && i < 0 && targets.length < TALK_MAX_TARGETS) {
          i = els.push(b) - 1;
          targets.push(talkDescribe(b));
        }
        i = i < 0 ? null : i;
        w = w || "";
        if (
          (k === "move" || k === "hover" || k === "scroll") &&
          last &&
          last.i === i &&
          last.w === w &&
          t - last.t < TALK_MOVE_MS
        )
          return null;
        var s = { t: Math.round(t), k: k, p: p || "", i: i, w: w };
        if (x !== null && x !== undefined) {
          s.x = Math.round(x);
          s.y = Math.round(y);
        }
        samples.push(s);
        last = s;
        return s;
      },
    };
  }
  function readQueryFlag() {
    try {
      var v = new URLSearchParams(window.location.search).get("annotate");
      if (v === null) return null;
      return v === "1" || v === "true" || v === "on";
    } catch (e) {
      return null;
    }
  }
  function enabled() {
    if (OWN_WAY) return true;
    try {
      return store().getItem(FLAG_KEY) === "1";
    } catch (e) {
      return false;
    }
  }
  function setEnabled(on) {
    if (OWN_WAY) return;
    try {
      if (on) store().setItem(FLAG_KEY, "1");
      else store().removeItem(FLAG_KEY);
    } catch (e) {
    }
  }
  function lsGet(k) {
    try {
      return store().getItem(k);
    } catch (e) {
      return null;
    }
  }
  function lsSet(k, v) {
    try {
      store().setItem(k, v);
    } catch (e) {
    }
  }
  var OWNER_KEY = "blogAnnotateOwner";
  var TOGGLE_SEEN_KEY = "blogAnnotateToggleSeen";
  function owner() {
    if (OWN_WAY) return true;
    var h = String(window.location.hostname || "").toLowerCase();
    return (
      lsGet(OWNER_KEY) === "1" ||
      (enabled() && lsGet(TOGGLE_SEEN_KEY) === null) ||
      !!lsGet(TOKEN_KEY) ||
      !!savedCockpit() ||
      h === "localhost" ||
      /\.ts\.net$/.test(h)
    );
  }
  var q = OWN_WAY ? null : readQueryFlag();
  if (q === true) lsSet(OWNER_KEY, "1");
  if (q !== null) setEnabled(q);
  function cockpitOrigin(raw) {
    var s = String(raw || "").trim();
    if (!s) return "";
    if (s.indexOf("://") < 0) s = "https://" + s;
    var u;
    try {
      u = new URL(s);
    } catch (e) {
      return "";
    }
    var h = u.hostname.toLowerCase();
    if (u.protocol !== "https:") return "";
    if (h !== "localhost" && !/\.ts\.net$/.test(h)) return "";
    return u.origin;
  }
  function savedCockpit() {
    try {
      return cockpitOrigin(store().getItem(COCKPIT_KEY));
    } catch (e) {
      return "";
    }
  }
  function saveCockpit(origin) {
    try {
      store().setItem(COCKPIT_KEY, origin);
    } catch (e) {
    }
  }
  function askCockpit(origin, prev) {
    var dlg = document.createElement("dialog");
    dlg.id = "blog-annot-ask";
    dlg.setAttribute("aria-labelledby", "blog-annot-ask-title");
    dlg.style.cssText =
      "box-sizing:border-box;width:calc(100vw - 32px);max-width:440px;padding:16px;" +
      "border:0;border-radius:12px;text-align:left;font:15px/1.45 system-ui,sans-serif;" +
      "background:var(--annot-bg,#fff);color:var(--annot-fg,#111)";
    var button =
      "min-height:44px;padding:8px 16px;border:0;border-radius:8px;cursor:pointer;" +
      "font:600 14px/1.2 system-ui,sans-serif;";
    dlg.innerHTML =
      '<strong id="blog-annot-ask-title">Connect this browser to this address?</strong>' +
      '<p id="blog-annot-ask-origin" style="margin:10px 0;font-weight:600;overflow-wrap:anywhere"></p>' +
      '<p id="blog-annot-ask-why" style="margin:0 0 14px;overflow-wrap:anywhere"></p>' +
      '<div style="display:flex;gap:8px;justify-content:flex-end">' +
      '<button type="button" id="blog-annot-ask-yes" style="' +
      button +
      'background:var(--annot-soft,#e9ecef);color:var(--annot-fg,#212529)">Yes, connect</button>' +
      '<button type="button" id="blog-annot-ask-no" autofocus style="' +
      button +
      'background:var(--annot-accent,#0b5ed7);color:var(--annot-accent-fg,#fff)">No</button></div>';
    put(dlg);
    var by = function (id) {
      return dlg.querySelector("#blog-annot-ask-" + id);
    };
    by("origin").textContent = origin;
    by("why").textContent =
      "Your comments, chat and Talk recordings on this site would go there" +
      (prev ? " instead of " + prev : "") +
      ". The link you opened asked for this: say yes only if it is your own Cockpit.";
    var no = function () {
      dlg.remove();
    };
    dlg.addEventListener("cancel", no);
    by("no").addEventListener("click", no);
    by("yes").addEventListener("click", function () {
      dlg.remove();
      saveCockpit(origin);
      window.location.reload();
    });
    if (dlg.showModal) dlg.showModal();
    else dlg.setAttribute("open", "");
    by("no").focus();
  }
  (function readCockpitFragment() {
    var hash = String(window.location.hash || "");
    var prefix = "#larry-cockpit=";
    if (OWN_WAY || hash.indexOf(prefix) !== 0) return;
    var raw = hash.slice(prefix.length);
    try {
      raw = decodeURIComponent(raw);
    } catch (e) {
    }
    try {
      history.replaceState(
        null,
        "",
        window.location.pathname + window.location.search
      );
    } catch (e) {
    }
    if (!owner()) return;
    var origin = cockpitOrigin(raw);
    if (!origin) {
      if (enabled())
        window.alert("That is not a Cockpit address, so nothing was saved.");
      return;
    }
    var prev = savedCockpit();
    if (prev === origin) return;
    whenBody(function () {
      askCockpit(origin, prev);
    });
  })();
  listen("keydown", function (e) {
    var key = e.key || "";
    if (OWN_WAY) return;
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && key.toLowerCase() === "a") {
      e.preventDefault();
      lsSet(OWNER_KEY, "1");
      var next = !enabled();
      setEnabled(next);
      window.location.reload();
    }
  });
  var live = false;
  var started = false;
  var stop = null;
  var drawMarks = null;
  var tools = null;
  var offerAt = null;
  var keepWords = null;
  function withTools(name) {
    return function (a, b) {
      if (!started) {
        started = true;
        cover().classList.toggle("blog-annot-off", !live);
        start();
      }
      return tools[name](a, b);
    };
  }
  var api = {
    settingsVersion: SETTINGS_VERSION,
    chatFollowsPage: true,
    enabled: function () {
      return live;
    },
    INTENTS: INTENTS,
    ENTER_SAVE_MS: ENTER_SAVE_MS,
    noteEnterStep: noteEnterStep,
    enterOpensComposer: enterOpensComposer,
    DOUBLE_PRESS_MS: DOUBLE_PRESS_MS,
    DOUBLE_PRESS_PX: DOUBLE_PRESS_PX,
    isDoublePress: isDoublePress,
    prsTouchingPath: prsTouchingPath,
    pageSource: pageSource,
    cockpitOrigin: cockpitOrigin,
    connectionCheck: connectionCheck,
    connectionReport: connectionReport,
    chatPollDelay: chatPollDelay,
    chatFailLine: chatFailLine,
    chatPollLogLine: chatPollLogLine,
    pointTrace: pointTrace,
    talkDescribe: talkDescribe,
    talkWordAt: talkWordAt,
    set: function (on) {
      live = !!on;
      setEnabled(live);
      cover().classList.toggle("blog-annot-off", !live);
      renderBar();
      if (live && !started) {
        started = true;
        whenBody(start);
      } else if (live && api.refreshLarry) {
        api.refreshLarry();
      }
      if (!live && stop) stop();
      if (drawMarks) drawMarks();
    },
    close: function () {
      if (closed) return { ok: true };
      if (keepWords && !keepWords())
        return {
          error:
            "Not closed: something here is not saved or sent yet, and this " +
            "browser can't store it. Send it, copy it or discard it first.",
        };
      live = false;
      if (stop) stop();
      closed = true;
      undo.forEach(function (fn) {
        fn();
      });
      if (ROOT) home.remove();
      else {
        home = document.createElement("div");
        parts.forEach(function (el) {
          home.appendChild(el);
        });
        document.documentElement.classList.remove("blog-annot-off");
      }
      if (window.blogAnnotate === api) delete window.blogAnnotate;
      return { ok: true };
    },
    offer: function (target, x, y) {
      if (offerAt) offerAt(target, x, y);
    },
    comments: {
      version: 1,
      list: withTools("list"),
      add: withTools("add"),
      edit: withTools("edit"),
      remove: withTools("remove"),
      show: withTools("show"),
      send: withTools("send"),
      chat: withTools("chat"),
    },
  };
  window.blogAnnotate = api;
  function whenBody(fn) {
    if (document.body) fn();
    else
      on(document, "DOMContentLoaded", function () {
        fn();
      });
  }
  var bar = null;
  var GITHUB_SVG =
    '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor">' +
    '<path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0016 8c0-4.42-3.58-8-8-8z"></path></svg>';
  function sourceUrl() {
    var src = pageFile();
    if (!src.repo || !src.path) return "";
    return (
      "https://github.com/" +
      src.repo +
      "/blob/" +
      encodeURIComponent(src.branch || "main") +
      "/" +
      src.path.split("/").map(encodeURIComponent).join("/")
    );
  }
  function renderBar() {
    if (!bar) return;
    var t = byId("blog-annot-toggle");
    t.setAttribute("aria-pressed", String(live));
    t.title =
      (live
        ? "Comments on: select text to comment. Click to turn off."
        : "Comments off: click to comment on this page.") +
      "\n" +
      window.location.pathname;
  }
  function headerAt(x, y) {
    var el = document.elementFromPoint(x, y);
    var best = null;
    for (
      ;
      el && el !== document.body && el !== document.documentElement;
      el = el.parentElement
    ) {
      var pos = window.getComputedStyle(el).position;
      var band = el.tagName === "NAV" || el.tagName === "HEADER";
      if (pos !== "fixed" && pos !== "sticky" && !band) continue;
      var r = el.getBoundingClientRect();
      if (r.top <= y && r.bottom > y && r.bottom < window.innerHeight / 3)
        best = r;
    }
    return best;
  }
  function bandUnderBar(top) {
    var best = null;
    [24, 60, 96].forEach(function (fromRight) {
      [top + 12, top + 28].forEach(function (y) {
        var r = headerAt(window.innerWidth - fromRight, y);
        if (r && (!best || r.bottom > best.bottom)) best = r;
      });
    });
    return best;
  }
  function placeBar() {
    bar.style.display = "none";
    var bottom = 0;
    for (var i = 0, r; i < 3 && (r = bandUnderBar(bottom)); i++)
      bottom = r.bottom;
    bar.style.display = "";
    bar.style.top = bottom ? Math.round(bottom + 6) + "px" : "";
  }
  function mountBar() {
    if (bar || !document.body) return;
    var css = [
      "#blog-annot-bar{position:fixed;z-index:99998;display:flex;gap:6px;",
      "top:calc(8px + env(safe-area-inset-top,0px));",
      "right:calc(8px + env(safe-area-inset-right,0px));opacity:.7}",
      "#blog-annot-bar:hover,#blog-annot-bar:focus-within{opacity:1}",
      "#blog-annot-bar>*{box-sizing:border-box;width:30px;height:30px;padding:0;",
      "display:inline-flex;align-items:center;justify-content:center;",
      "border-radius:50%;border:1px solid rgba(128,128,128,.45);",
      "background:rgba(128,128,128,.18);color:inherit;cursor:pointer;",
      "font:14px/1 system-ui,sans-serif;text-decoration:none;",
      "-webkit-backdrop-filter:blur(4px);backdrop-filter:blur(4px)}",
      "#blog-annot-toggle[aria-pressed='true']{background:#0b5ed7;",
      "border-color:#0b5ed7;box-shadow:0 0 0 2px rgba(11,94,215,.35)}",
      "@media print{#blog-annot-bar{display:none}}",
      ".navbar .blog-annot-navtoggle{background:none;border:0;padding:0;",
      "font-size:22px;line-height:1;border-radius:50%;cursor:pointer}",
      ".navbar .blog-annot-navtoggle[aria-pressed='true']{background:#0b5ed7;",
      "box-shadow:0 0 0 3px #0b5ed7}",
    ].join("");
    addStyle(css, ROOT || document);
    var ghNav =
      !ROOT &&
      document.querySelector(
        '.navbar a[href*="github.com/idvorkin/idvorkin.github.io/blob/"]'
      );
    if (ghNav) {
      bar = document.createElement("button");
      bar.type = "button";
      bar.id = "blog-annot-toggle";
      bar.className = "nav-fa-icon blog-annot-navtoggle";
      bar.setAttribute("aria-label", "Comments");
      bar.textContent = "💬";
      ghNav.parentNode.insertBefore(bar, ghNav.nextSibling);
      parts.push(bar);
      bar.onclick = toggleClick;
      renderBar();
      return;
    }
    bar = document.createElement("div");
    bar.id = "blog-annot-bar";
    var href = sourceUrl();
    bar.innerHTML =
      (href
        ? '<a id="blog-annot-src" target="_blank" rel="noopener" ' +
          'aria-label="This page on GitHub" title="This page\'s source on GitHub">' +
          GITHUB_SVG +
          "</a>"
        : "") +
      '<button type="button" id="blog-annot-toggle" aria-label="Comments">💬</button>';
    if (href) bar.firstChild.href = href;
    (GIVEN.buttons || []).forEach(function (b) {
      var el = document.createElement("button");
      el.type = "button";
      el.id = b.id;
      el.setAttribute("aria-label", b.label);
      el.title = b.title || b.label;
      el.textContent = b.text;
      el.onclick = b.run;
      bar.insertBefore(el, bar.querySelector("a,#blog-annot-toggle"));
    });
    put(bar);
    placeBar();
    on(window, "resize", placeBar);
    if (document.readyState !== "complete")
      on(window, "load", placeBar);
    var again = setTimeout(placeBar, 1500);
    undo.push(function () {
      clearTimeout(again);
    });
    byId("blog-annot-toggle").onclick = toggleClick;
    renderBar();
  }
  function toggleClick() {
    if (owner()) lsSet(OWNER_KEY, "1");
    lsSet(TOGGLE_SEEN_KEY, "1");
    window.blogAnnotate.set(!live);
  }
  if (!OWN_WAY) whenBody(mountBar);
  if (enabled()) window.blogAnnotate.set(true);
  return;
  function start() {
    function permalink() {
      if (GIVEN.page) return GIVEN.page().permalink;
      return meta().permalink || window.location.pathname;
    }
    function title() {
      return (
        (GIVEN.page && GIVEN.page().title) || meta().title || document.title
      );
    }
    function onPage(a) {
      var here = permalink();
      if (TRANSPORT && a.origin && a.origin !== ORIGIN) return false;
      return (a.permalink || here) === here;
    }
    var ORIGIN =
      window.location.origin ||
      window.location.protocol + "//" + window.location.host;
    var SITE_URL = (meta().siteUrl || "").replace(/\/$/, "");
    var SRC = TRANSPORT ? { repo: "", path: "", branch: "" } : pageFile();
    var ON_BLOG = SRC.repo === BLOG_REPO;
    var ALIASES = aliasPaths(meta().aliases);
    var HOST = String(window.location.hostname || "").toLowerCase();
    var SAME_HOST = OWN_WAY || HOST === "localhost" || /\.ts\.net$/.test(HOST);
    var LARRY = OWN_WAY
      ? ORIGIN
      : SAME_HOST
        ? "https://" + HOST
        : savedCockpit();
    function loadBuffer() {
      return loadNotes(BUF_KEY);
    }
    function toSend() {
      return TRANSPORT ? loadBuffer().filter(onPage) : loadBuffer();
    }
    function loadNotes(key) {
      try {
        var raw = store().getItem(key);
        if (!raw) return [];
        var parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch (e) {
        return [];
      }
    }
    function saveNotes(key, list) {
      try {
        store().setItem(key, JSON.stringify(list));
        return true;
      } catch (e) {
        return false;
      }
    }
    function saveBuffer(list, quiet) {
      var ok = saveNotes(BUF_KEY, list);
      if (!ok && !quiet)
        alert("Could not save annotation (localStorage full or blocked).");
      return ok;
    }
    function dropNotes(gone) {
      return saveBuffer(
        loadBuffer().filter(function (b) {
          return !gone.some(function (a) {
            return noteKey(a) === noteKey(b) && a.edited === b.edited;
          });
        })
      );
    }
    var inMemory = {};
    var NO_ROOM =
      "This browser can't store it (full or blocked), so your words last only while this page is open.";
    function kept(key) {
      if (inMemory[key]) return inMemory[key];
      try {
        return JSON.parse(store().getItem(key));
      } catch (e) {
        return null;
      }
    }
    function keep(key, value) {
      delete inMemory[key];
      try {
        if (value) store().setItem(key, JSON.stringify(value));
        else store().removeItem(key);
        return true;
      } catch (e) {
        if (!value) return true;
        inMemory[key] = value;
        on(window, "beforeunload", askToStay);
        return false;
      }
    }
    function keptUnder(prefix) {
      var keys = Object.keys(inMemory);
      try {
        for (var i = 0; i < store().length; i++)
          if (!inMemory[store().key(i)]) keys.push(store().key(i));
      } catch (e) {
      }
      return keys
        .filter(function (key) {
          return key.indexOf(prefix) === 0;
        })
        .map(function (key) {
          return Object.assign({}, kept(key), { key: key });
        });
    }
    function askToStay(e) {
      if (!Object.keys(inMemory).length && !talk && !talkPending && !talkOut.length)
        return;
      e.preventDefault();
      e.returnValue = "";
    }
    function drafts() {
      return keptUnder(DRAFT_KEY).filter(function (d) {
        return d.sel && onPage(d);
      });
    }
    var rememberNote = null;
    function rememberAll() {
      if (rememberNote) rememberNote();
      chatRemember();
      talkRemember();
    }
    keepWords = function () {
      rememberAll();
      Object.keys(inMemory).forEach(function (key) {
        keep(key, inMemory[key]);
      });
      return !Object.keys(inMemory).length && !talk && !talkPending && !talkOut.length;
    };
    on(document, "visibilitychange", function () {
      if (document.hidden) rememberAll();
    });
    on(window, "pagehide", rememberAll);
    function pageBox() {
      return TRANSPORT ? null : window.TextBox;
    }
    function waitsForWords(field, go) {
      var box = pageBox();
      return !!(box && box.holdSend && box.holdSend(field, go));
    }
    function without(list, a) {
      return list.filter(function (b) {
        return noteKey(b) !== noteKey(a);
      });
    }
    function putNote(a, key) {
      return saveNotes(key, without(loadNotes(key), a).concat([a]));
    }
    function moveNote(a, from, to) {
      if (!putNote(a, to)) return false;
      saveNotes(from, without(loadNotes(from), a));
      return true;
    }
    function articleRoot() {
      return (
        document.getElementById("content-holder") ||
        document.getElementById("main-content") ||
        document.querySelector("main") ||
        document.querySelector("article") ||
        document.body
      );
    }
    function selectorFromRange(range) {
      var root = articleRoot();
      var diffView = document.getElementById("rich-diff-view");
      if (
        diffView &&
        (diffView.contains(range.startContainer) ||
          diffView.contains(range.endContainer))
      ) {
        var fn = window.blogAnnotateDiffSelector;
        return fn ? fn(range, diffView, root, CTX) : null;
      }
      var quote = range.toString();
      if (!quote.trim()) return null;
      var prefix = "";
      var suffix = "";
      try {
        var pre = range.cloneRange();
        pre.selectNodeContents(root);
        pre.setEnd(range.startContainer, range.startOffset);
        var preText = pre.toString();
        prefix = preText.slice(Math.max(0, preText.length - CTX));
        var post = range.cloneRange();
        post.selectNodeContents(root);
        post.setStart(range.endContainer, range.endOffset);
        suffix = post.toString().slice(0, CTX);
      } catch (e) {
      }
      return Object.assign(
        { quote: quote, prefix: prefix, suffix: suffix },
        placeOf(range, quote)
      );
    }
    function placeOf(range, quote) {
      var out = { selector: selectorOf(range.commonAncestorContainer) };
      var page = shownText();
      var hits = findHits(page.text, quote);
      if (hits.length < 2) return out;
      out.matches = hits.length;
      for (var i = 0, n = 0; i < hits.length; i++) {
        while (
          page.pieces[n + 1] &&
          page.pieces[n + 1].at <= hits[i][0]
        )
          n++;
        if (
          range.comparePoint(
            page.pieces[n].node,
            hits[i][0] - page.pieces[n].at
          ) >= 0
        ) {
          out.match = i + 1;
          break;
        }
      }
      return out;
    }
    function selectorOf(node) {
      var el = node.nodeType === 1 ? node : node.parentElement;
      var path = "";
      for (; el; el = el.parentElement) {
        var tag = el.localName;
        var same = [].filter.call(
          el.parentElement ? el.parentElement.children : [],
          function (c) {
            return c.localName === tag;
          }
        );
        if (!/^[a-z][a-z0-9-]*$/.test(tag)) return "";
        if (same.length > 1)
          tag += ":nth-of-type(" + (same.indexOf(el) + 1) + ")";
        path = tag + (path && " > " + path);
        if (document.querySelectorAll(path).length === 1) break;
      }
      return path.length > 400 ? "" : path;
    }
    function fnv1a(str) {
      var h = 0x811c9dc5;
      for (var i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
      }
      return ("0000000" + h.toString(16)).slice(-8);
    }
    function articleText(root) {
      var html = cover().classList;
      var hidden = root.style && root.style.display === "none";
      var off = html.contains("blog-annot-off");
      if (hidden) root.style.display = "";
      html.add("blog-annot-off");
      var text = root.innerText || root.textContent || "";
      if (!off) html.remove("blog-annot-off");
      if (hidden) root.style.display = "none";
      return text;
    }
    function pageVersion() {
      var text = articleText(articleRoot()).replace(/\s+/g, " ").trim();
      return {
        url: ORIGIN + window.location.pathname,
        capturedAt: new Date().toISOString(),
        lastModified: document.lastModified || "",
        contentLength: text.length,
        contentDigest: fnv1a(text),
      };
    }
    var ICONS = {
      more: '<g fill="currentColor"><circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/></g>',
      chat: '<path d="M4 5h16v12h-9l-5 4v-4H4z"/>',
      larry: '<path d="M4 4h16v13h-9l-5 4v-4H4zM8.5 9.5v2M12 7.5v6M15.5 9.5v2"/>',
      mic: '<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4"/>',
      send: '<path d="M21 3 10 14M21 3l-7 18-4-7-7-4z"/>',
      again: '<path d="M20 12a8 8 0 1 1-2.3-5.7L20 8.5M20 3v5.5h-5.5"/>',
      list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
      check: '<path d="M2 12h5l3-8 4 16 3-8h5"/>',
      link: '<path d="M10 14a4 4 0 0 0 5.7 0l3.5-3.5a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3.5 3.5a4 4 0 0 0 5.7 5.7l1-1"/>',
      pr: '<circle cx="6" cy="5" r="2.5"/><circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="M6 7.5v9M18 16.5V9a4 4 0 0 0-4-4h-3"/>',
      trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 11v6M14 11v6"/>',
      stop: '<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/>',
    };
    function icon(name) {
      return (
        '<svg class="ba-svg" viewBox="0 0 24 24" aria-hidden="true">' +
        ICONS[name] +
        "</svg>"
      );
    }
    function iconButton(attrs, name, text) {
      return (
        '<button type="button" ' + attrs + ' aria-label="' + text +
        '">' + icon(name) + '<span class="ba-w">' + text + "</span></button>"
      );
    }
    function setWords(el, text, say) {
      var w = el.querySelector(".ba-w");
      if (w.textContent !== text) w.textContent = text;
      el.setAttribute("aria-label", text);
      if (say) el.setAttribute("data-say", "");
      else el.removeAttribute("data-say");
    }
    var PHONE = "@media (max-width:899px),(max-height:480px)";
    var ICON_ONLY = [
      [PHONE + "{", "#blog-annot-pill .ba-ico"],
      ["", "#blog-annot-pill.ba-one .ba-ico"],
      ["", "#blog-annot-talkbox .ba-ico"],
    ];
    var MENU = [
      [PHONE + "{", "#blog-annot-pill"],
      ["", "#blog-annot-pill.ba-one"],
    ];
    var css = [
      ":is(#blog-annot-pill,#blog-annot-talkbox,#blog-annot-modal,#blog-annot-chat,#blog-annot-pop){",
      "-webkit-user-select:text;user-select:text}",
      "#blog-annot-btn{position:absolute;z-index:99999;display:none;",
      "padding:6px 12px;min-height:0;font:600 14px/1.2 system-ui,sans-serif;",
      "color:var(--annot-accent-fg,#fff);",
      "background:var(--annot-accent,#0b5ed7);border:0;border-radius:16px;cursor:pointer;",
      "box-shadow:0 2px 8px rgba(0,0,0,.3);touch-action:manipulation}",
      "#blog-annot-pill[hidden]{display:none}",
      "#blog-annot-pill{position:fixed;right:16px;bottom:14px;z-index:99999;",
      "display:flex;gap:8px;align-items:center;padding:6px;",
      "font:600 15px/20px system-ui,sans-serif;color:#fff;background:#212529;",
      "border-radius:28px;box-shadow:0 2px 10px rgba(0,0,0,.35);",
      "flex-wrap:wrap;max-width:calc(100vw - 32px);box-sizing:border-box}",
      "#blog-annot-pill [hidden]{display:none!important}",
      "#blog-annot-rest{display:contents}",
      "#blog-annot-count{padding-left:12px}",
      "#blog-annot-prs{order:1;padding:0 12px}",
      "#blog-annot-prs a{color:#a5d8ff;display:inline-block;padding:12px 4px}",
      "body:has(#rd-nav) #blog-annot-pill{bottom:70px}",
      "#blog-annot-pill button{font:inherit;display:flex;align-items:center;",
      "justify-content:center;gap:8px;min-width:44px;min-height:44px;margin:0;padding:4px 14px;",
      "border:0;border-radius:22px;cursor:pointer;touch-action:manipulation;",
      "background:#495057;color:#fff}",
      "#blog-annot-pill button:disabled{opacity:.45;cursor:default}",
      "#blog-annot-pill button:active,#blog-annot-talkbox button:active{filter:brightness(.8)}",
      ":is(#blog-annot-pill,#blog-annot-talkbox) button:focus-visible{",
      "outline:3px solid #74c0fc;outline-offset:2px}",
      "#blog-annot-pill .ba-main:enabled{",
      "background:var(--annot-accent,#0b5ed7);color:var(--annot-accent-fg,#fff)}",
      "#blog-annot-pill small,#blog-annot-pill #blog-annot-more{display:none}",
      ".ba-svg{width:24px;height:24px;flex:none;fill:none;stroke:currentColor;",
      "stroke-width:2;stroke-linecap:round;stroke-linejoin:round;pointer-events:none}",
      "#blog-annot-rest .ba-svg{display:none}",
      "#blog-annot-badge{position:absolute;top:-4px;right:-4px;min-width:18px;box-sizing:border-box;",
      "padding:0 4px;border-radius:9px;font-size:12px;line-height:18px;text-align:center;",
      "background:#fff;color:#212529}",
      "#blog-annot-report{display:none}",
      ".ba-ico{position:relative;-webkit-touch-callout:none;-webkit-user-select:none;user-select:none}",
      ICON_ONLY.map(function (at) {
        return (
          at[0] +
          at[1] +
          ":not([data-say]) .ba-w{position:absolute;width:1px;height:1px;" +
          "overflow:hidden;clip-path:inset(50%);white-space:nowrap}" +
          at[1] +
          ":not([data-say]){padding:0!important;width:44px;flex:none}" +
          at[1] +
          ":not([data-say],[aria-expanded='true']):is(.ba-named,:focus-visible)::after{content:attr(aria-label);" +
          "position:absolute;bottom:calc(100% + 8px);right:0;padding:6px 10px;border-radius:8px;" +
          "width:max-content;max-width:calc(100vw - 48px);box-sizing:border-box;text-align:left;" +
          "background:#212529;color:#fff;font:600 13px/18px system-ui,sans-serif;" +
          "box-shadow:0 0 0 1px rgba(255,255,255,.3),0 2px 8px rgba(0,0,0,.35);pointer-events:none}" +
          (at[0] ? "}" : "")
        );
      }).join(""),
      MENU.map(function (at) {
        var bar = at[1];
        var open = bar + ":has(#blog-annot-more[aria-expanded='true'])";
        var menu = bar + ".ba-menu #blog-annot-rest";
        return (
          at[0] +
          bar + " #blog-annot-more{display:flex}" +
          bar + " .ba-ico{background:none}" +
          bar + " #blog-annot-count{display:none}" +
          bar + " #blog-annot-send:disabled{display:none}" +
          menu + "," + bar + " #blog-annot-report:not(:empty){" +
          "position:absolute;right:0;bottom:calc(100% + 8px);width:max-content;" +
          "max-width:calc(100vw - 32px);box-sizing:border-box;background:#212529;color:#fff;" +
          "border-radius:16px;box-shadow:0 2px 10px rgba(0,0,0,.35)}" +
          bar + " #blog-annot-report:not(:empty){display:block;padding:12px 16px;overflow-wrap:anywhere}" +
          open + " #blog-annot-report," +
          bar + ":not(.ba-menu):has(#blog-annot-send:enabled) #blog-annot-report{display:none}" +
          menu + "{display:none;min-width:240px;padding:8px;" +
          "flex-direction:column;max-height:calc(100vh - 160px);overflow:auto}" +
          open + " #blog-annot-rest{display:flex}" +
          menu + ">:not(#blog-annot-count,#blog-annot-send:disabled){" +
          "display:flex;align-items:center;justify-content:flex-start;gap:12px;flex:none;" +
          "min-height:44px;padding:4px 12px;border-radius:8px;background:none;text-align:left}" +
          menu + " #blog-annot-prs{order:0}" +
          menu + " .ba-svg{display:block}" +
          bar + " small{display:block;font-size:13px;line-height:18px;font-weight:400;color:#ced4da}" +
          bar + " small:empty{display:none}" +
          (at[0] ? "}" : "")
        );
      }).join(""),
      "#blog-annot-pill.ba-one{padding:0;background:none;z-index:100000}",
      "#blog-annot-pill.ba-one #blog-annot-more.ba-ico{width:48px;height:48px;border-radius:24px;",
      "background:var(--annot-accent,#0b5ed7)}",
      "#blog-annot-pill.ba-one #blog-annot-check:disabled{opacity:1}",
      "#blog-annot-pill.ba-one #blog-annot-report:not(:empty){right:calc(100% + 8px);bottom:0;",
      "display:flex;align-items:center;min-height:48px;padding:4px 16px;max-width:calc(100vw - 100px)}",
      ".ba-health{flex:none;box-sizing:border-box;width:12px;height:12px;margin:0 6px;border-radius:50%;",
      "background:#868e96}",
      ".ba-health[data-state='idle']{background:#2f9e44}",
      ".ba-health[data-state='busy']{background:#f59f00}",
      ".ba-health[data-state='down']{background:#c92a2a;width:20px;height:20px;margin:0 2px;",
      "font:700 14px/20px system-ui,sans-serif;color:#fff;text-align:center}",
      ".ba-health[data-state='down']::before{content:'!'}",
      "#blog-annot-larry-dot{position:absolute;right:-1px;bottom:-1px;margin:0!important;",
      "box-shadow:0 0 0 2px #fff}",
      "@media (prefers-color-scheme:dark){#blog-annot-pill,#blog-annot-pill.ba-menu #blog-annot-rest,",
      "#blog-annot-report{outline:1px solid #495057}}",
      "#blog-annot-talkbox{position:fixed;right:14px;bottom:14px;z-index:99999;",
      "width:420px;max-width:calc(100vw - 28px);box-sizing:border-box;padding:12px;",
      "display:flex;flex-direction:column;gap:12px;text-align:left;",
      "background:var(--annot-bg,#fff);color:var(--annot-fg,#111);border:1px solid #ced4da;",
      "border-radius:12px;box-shadow:0 4px 18px rgba(0,0,0,.3);font:15px/20px system-ui,sans-serif}",
      "#blog-annot-talkbox [hidden],#blog-annot-talkbox[hidden]{display:none!important}",
      "body:has(#rd-nav) #blog-annot-talkbox{bottom:70px}",
      "body:has(#blog-annot-talkbox:not([hidden])) :is(#blog-annot-pill,#blog-annot-chat){display:none}",
      "#blog-annot-talkbox .bat-bar{display:flex;align-items:center;gap:12px;",
      "font-variant-numeric:tabular-nums}",
      "#blog-annot-talkbox .bat-level{flex:1;height:8px;border-radius:4px;overflow:hidden;",
      "background:rgba(134,142,150,.3)}",
      "#blog-annot-talkbox .bat-level i{display:block;height:100%;width:0;background:#2f9e44;",
      "transition:width .08s linear}",
      "#blog-annot-talkbox .bat-said:empty{display:none}",
      "#blog-annot-talkbox textarea{width:100%;height:92px;resize:none;padding:6px 8px;margin:0;",
      "font:17px/22px system-ui,sans-serif;border:1px solid #ced4da;border-radius:8px;",
      "background:var(--annot-bg,#fff);color:var(--annot-fg,#111);box-sizing:border-box}",
      "#blog-annot-talkbox .bat-row{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:flex-end}",
      "#blog-annot-talkbox button{display:flex;align-items:center;justify-content:center;gap:8px;",
      "min-width:44px;min-height:44px;margin:0;padding:4px 12px;border:1px solid #868e96;border-radius:22px;",
      "font:600 15px/20px system-ui,sans-serif;cursor:pointer;touch-action:manipulation;",
      "background:none;color:inherit}",
      "#blog-annot-talkbox .bat-discard{margin-right:auto;border-color:transparent;color:#c92a2a;",
      "color:color-mix(in srgb,#e03131 65%,var(--annot-fg,#111))}",
      "#blog-annot-talkbox .bat-discard.ba-ico::after{right:auto;left:0}",
      "#blog-annot-talkbox [data-say] .ba-svg{display:none}",
      "#blog-annot-talkbox .bat-discard[data-say]{width:min-content;padding:4px 0;font-size:13px;line-height:17px}",
      "#blog-annot-talkbox .bat-row .bat-next.ba-ico{width:92px}",
      "#blog-annot-talkbox[data-rec] .bat-next,#blog-annot-talkbox:not([data-rec]) .bat-send{",
      "background:var(--annot-accent,#0b5ed7);color:var(--annot-accent-fg,#fff);border-color:transparent}",
      "#blog-annot-talkbox button:disabled{opacity:.45;cursor:default}",
      "@media (prefers-color-scheme:dark){#blog-annot-talkbox{background:var(--annot-bg,#1e1f22);",
      "color:var(--annot-fg,#e9ecef);border-color:#3a3d42}#blog-annot-talkbox textarea{",
      "background:var(--annot-bg,#2c2f33);color:var(--annot-fg,#e9ecef);border-color:#495057}",
      "#blog-annot-talkbox .bat-discard{color:#ff8787;",
      "color:color-mix(in srgb,#e03131 65%,var(--annot-fg,#e9ecef))}}",
      ".blog-annot-pointing{outline:2px solid rgba(224,49,49,.55)!important;",
      "outline-offset:3px;border-radius:2px}",
      "#blog-annot-modal{position:fixed;inset:0;z-index:100000;display:none;",
      "align-items:center;justify-content:center;background:rgba(0,0,0,.45);",
      "padding:16px}",
      "#blog-annot-card{width:100%;max-width:520px;box-sizing:border-box;text-align:left;",
      "background:var(--annot-bg,#fff);color:var(--annot-fg,#111);",
      "border-radius:12px;padding:16px;font:14px/1.45 system-ui,sans-serif;",
      "max-height:85vh;overflow:auto}",
      "#blog-annot-card blockquote{margin:0 0 10px;padding:8px 10px;",
      "background:var(--annot-soft,#f1f3f5);color:inherit;border-left:3px solid var(--annot-accent,#0b5ed7);font-style:italic;",
      "max-height:9em;overflow:auto}",
      "#blog-annot-card textarea{width:100%;min-height:110px;padding:8px;",
      "font:14px/1.4 system-ui,sans-serif;border:1px solid #ced4da;",
      "border-radius:8px;box-sizing:border-box;",
      "background:var(--annot-bg,#fff);color:var(--annot-fg,#111)}",
      "#blog-annot-card .blog-annot-row{display:flex;gap:8px;justify-content:flex-end;",
      "margin-top:10px;flex-wrap:wrap;align-items:center}",
      "#blog-annot-card button{padding:8px 14px;border:0;border-radius:8px;",
      "font:600 13px/1.2 system-ui,sans-serif;cursor:pointer}",
      "#blog-annot-card .blog-annot-primary{background:var(--annot-accent,#0b5ed7);color:var(--annot-accent-fg,#fff)}",
      "#blog-annot-card .blog-annot-ghost{background:var(--annot-soft,#e9ecef);color:var(--annot-fg,#212529)}",
      "#blog-annot-card #blog-annot-cancel{display:none}",
      "@media (any-pointer:coarse){#blog-annot-card #blog-annot-send-one{min-height:44px;padding:8px 24px}",
      "#blog-annot-card #blog-annot-cancel{display:block;float:right;width:44px;height:44px;",
      "margin:-12px -12px 0 4px;padding:0;background:none;color:inherit;font-size:24px;line-height:44px}}",
      "#blog-annot-card button:disabled{opacity:.45;cursor:default}",
      "#blog-annot-list{margin:10px 0 0;padding:0;list-style:none;",
      "font-size:13px}",
      "#blog-annot-card li{padding:6px 0;border-top:1px solid #e9ecef}",
      ".blog-annot-fold{margin-top:10px;font-size:13px}",
      ".blog-annot-fold summary{cursor:pointer;font-weight:600;padding:6px 0}",
      ".blog-annot-fold ul{margin:0;padding:0;list-style:none}",
      "#blog-annot-card .blog-annot-fold button{padding:5px 10px;margin:6px 6px 0 0}",
      "#blog-annot-said{margin-top:6px;font-size:13px;color:inherit}",
      "#blog-annot-said:empty{display:none}",
      "#blog-annot-note{margin-top:10px;font-size:12px;color:#495057;",
      "word-break:break-all}",
      "#blog-annot-chat{position:fixed;right:14px;bottom:80px;z-index:99999;",
      "width:360px;max-width:calc(100vw - 28px);max-height:min(60vh,480px);",
      "display:flex;flex-direction:column;box-sizing:border-box;background:#fff;",
      "color:#111;border:1px solid #dee2e6;border-radius:12px;text-align:left;",
      "box-shadow:0 4px 18px rgba(0,0,0,.25);font:14px/1.4 system-ui,sans-serif}",
      "#blog-annot-chat[hidden]{display:none}",
      "#blog-annot-chat .bac-head{display:flex;align-items:center;",
      "justify-content:space-between;padding:8px 12px;border-bottom:1px solid #dee2e6}",
      "#blog-annot-chat .bac-head button{border:0;background:none;color:inherit;",
      "font-size:20px;line-height:1;cursor:pointer;padding:0 4px}",
      "#blog-annot-chat-log{flex:1;overflow-y:auto;padding:8px 12px;min-height:60px;",
      "display:flex;flex-direction:column;gap:6px}",
      "#blog-annot-chat-log:empty::before{content:'Larry answers here and on this page\\'s Cockpit thread.';",
      "color:#868e96;font-size:12px}",
      "#blog-annot-chat .bac-msg{max-width:85%;padding:6px 10px;border-radius:12px;",
      "white-space:pre-wrap;overflow-wrap:anywhere}",
      "#blog-annot-chat .bac-msg[data-who='igor']{align-self:flex-end;background:var(--annot-accent,#0b5ed7);color:var(--annot-accent-fg,#fff)}",
      "#blog-annot-chat .bac-msg[data-who='larry']{align-self:flex-start;background:#f1f3f5;color:#111}",
      "#blog-annot-chat .bac-msg[data-state='sending']{opacity:.6}",
      "#blog-annot-chat .bac-msg[data-state='unsent']{background:#fff3bf;color:#212529}",
      "#blog-annot-chat .bac-unsent{display:flex;gap:6px;align-items:center;",
      "margin-top:4px;font-size:12px;font-weight:600}",
      "#blog-annot-chat .bac-unsent button{min-height:40px;padding:6px 12px;border:0;",
      "border-radius:8px;background:#495057;color:#fff;font:inherit;cursor:pointer}",
      "#blog-annot-chat .bac-msg[data-mark]::after{content:attr(data-mark);display:block;",
      "text-align:right;font-size:11px;line-height:1;margin-top:3px}",
      "#blog-annot-chat .bac-day{display:flex;align-items:center;gap:8px;",
      "color:#868e96;font-size:10px}",
      "#blog-annot-chat .bac-day::before,#blog-annot-chat .bac-day::after{",
      "content:'';flex:1;border-top:1px solid #dee2e6}",
      "#blog-annot-chat-status{padding:0 12px 4px;font-size:12px;color:#868e96}",
      "#blog-annot-chat-status:empty{display:none}",
      "#blog-annot-chat-connect{align-self:flex-start;margin:0 12px 6px;",
      "padding:6px 12px;border:0;border-radius:8px;background:var(--annot-accent,#0b5ed7);color:var(--annot-accent-fg,#fff);",
      "font:600 13px/1.2 system-ui,sans-serif;cursor:pointer}",
      ":is(#blog-annot-chat-connect,#blog-annot-chat-copy)[hidden]{display:none}",
      "#blog-annot-chat .bac-row{display:flex;gap:6px;padding:8px 12px;",
      "border-top:1px solid #dee2e6}",
      "#blog-annot-chat textarea{flex:1;min-width:0;resize:none;padding:6px 8px;",
      "font:16px/1.35 system-ui,sans-serif;border:1px solid #ced4da;border-radius:8px;",
      "background:#fff;color:#111;box-sizing:border-box}",
      "#blog-annot-chat .bac-row button{padding:6px 12px;border:0;border-radius:8px;",
      "background:var(--annot-accent,#0b5ed7);color:var(--annot-accent-fg,#fff);font:600 13px/1.2 system-ui,sans-serif;cursor:pointer}",
      "#blog-annot-chat .bac-row button:disabled{opacity:.5;cursor:default}",
      "#blog-annot-chat #blog-annot-chat-copy{background:#495057}",
      "#blog-annot-chat :is(.bac-msg,.baq-answer) a{color:inherit;text-decoration:underline}",
      "#blog-annot-chat :is(.bac-msg,.baq-answer) :is(p,ul,ol,li,blockquote,pre){margin:0;font-size:inherit;line-height:inherit;color:inherit;max-width:none}",
      "#blog-annot-chat :is(.bac-msg,.baq-answer)>:is(p,ul,ol,blockquote,pre)+*{margin-top:8px}",
      "#blog-annot-chat :is(.bac-msg,.baq-answer) :is(ul,ol){padding:0 0 0 20px;white-space:normal}",
      "#blog-annot-chat :is(.bac-msg,.baq-answer) ul{list-style:disc}#blog-annot-chat :is(.bac-msg,.baq-answer) ol{list-style:decimal}",
      "#blog-annot-chat :is(.bac-msg,.baq-answer) li{white-space:pre-wrap}#blog-annot-chat :is(.bac-msg,.baq-answer) li+li{margin-top:4px}",
      "#blog-annot-chat :is(.bac-msg,.baq-answer) blockquote{border:0;border-left:3px solid currentColor;padding:0 0 0 10px;background:none}",
      "#blog-annot-chat :is(.bac-msg,.baq-answer) :is(code,pre){font:0.92em ui-monospace,Menlo,monospace;background:rgba(127,127,127,.18);color:inherit;border:0;border-radius:4px}",
      "#blog-annot-chat :is(.bac-msg,.baq-answer) code{padding:1px 4px}",
      "#blog-annot-chat :is(.bac-msg,.baq-answer) pre{padding:8px;overflow-x:auto;white-space:pre}",
      "#blog-annot-chat{--q-bg:#fff;--q-line:#ced4da;--q-dim:#495057;--q-link:#0b5ed7;--q-good:#237032;--q-warn:#8a5a00}",
      "#blog-annot-chat[data-cards]{max-height:min(75vh,640px)}",
      "#blog-annot-chat[data-cards] #blog-annot-chat-log{gap:12px;padding:12px;background:#f1f3f5}",
      "#blog-annot-chat .baq{flex:none;box-sizing:border-box;padding:16px 16px 4px;border:1px solid var(--q-line);",
      "border-radius:12px;background:var(--q-bg);overflow-wrap:anywhere;font-size:15px;line-height:20px}",
      "#blog-annot-chat .baq[data-on]{border-color:var(--q-link)}",
      "#blog-annot-chat .baq-title{font-weight:600;font-size:17px;line-height:22px}",
      "#blog-annot-chat .baq-answer{margin-top:8px;font-size:17px;line-height:24px}",
      "#blog-annot-chat .baq-clip{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}",
      "#blog-annot-chat .baq-answer.baq-clip{-webkit-line-clamp:3}",
      "#blog-annot-chat .baq-doing{margin-top:8px;color:var(--q-dim)}",
      "#blog-annot-chat .baq-then{margin-top:8px;padding-left:12px;border-left:3px solid var(--q-line)}",
      "#blog-annot-chat .baq-then>*+*{margin-top:4px}",
      "#blog-annot-chat .baq-all{display:flex;flex-direction:column;gap:8px;margin-top:12px}",
      "#blog-annot-chat .baq-foot,#blog-annot-chat .baq-about{display:flex;align-items:center;",
      "justify-content:space-between;gap:12px;min-height:44px}",
      "#blog-annot-chat .baq-foot span{font-weight:600;color:var(--q-warn)}",
      "#blog-annot-chat .baq-foot [data-state='answered']{color:var(--q-good)}",
      "#blog-annot-chat .baq-foot :is([data-state='sent'],[data-state='next'],[data-state='stopped']){color:var(--q-dim)}",
      "#blog-annot-chat .baq-link{min-width:44px;min-height:44px;margin:0;padding:0;border:0;background:none;text-align:left;",
      "color:var(--q-link);font:600 15px/20px system-ui,sans-serif;cursor:pointer;touch-action:manipulation}",
      "#blog-annot-chat .baq-link:focus-visible{outline:2px solid var(--q-link);outline-offset:2px;border-radius:4px}",
      "#blog-annot-chat .baq-more{display:block;margin:-4px 0}",
      "#blog-annot-chat .baq-about{padding:0 12px;border-top:1px solid var(--q-line);font-size:15px;color:var(--q-dim)}",
      "#blog-annot-chat .baq-about span{flex:1;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}",
      "#blog-annot-chat :is(.baq-more,.baq-about)[hidden]{display:none}",
      "@media (prefers-color-scheme:dark){#blog-annot-chat{background:#1e1f22;",
      "color:#e9ecef;border-color:#3a3d42;--q-bg:#2c2f33;--q-line:#495057;--q-dim:#adb5bd;--q-link:#8ab4f8;--q-good:#8ce99a;--q-warn:#ffc078}",
      "#blog-annot-chat[data-cards] #blog-annot-chat-log{background:#1e1f22}",
      "#blog-annot-chat .bac-head,#blog-annot-chat .bac-row{border-color:#3a3d42}",
      "#blog-annot-chat .bac-msg[data-who='larry']{background:#2c2f33;color:#e9ecef}",
      "#blog-annot-chat .baq .bac-msg[data-who='larry']{background:#1e1f22}",
      "#blog-annot-chat textarea{background:#2c2f33;color:#e9ecef;border-color:#495057}}",
      "#blog-annot-marks{position:absolute;top:0;left:0;width:0;height:0;",
      "z-index:9990;-webkit-user-select:none;user-select:none}",
      "#blog-annot-marks .bam{position:absolute;width:24px;height:24px;min-height:0;padding:0;",
      "border:0;background:none;cursor:pointer;touch-action:manipulation}",
      "#blog-annot-marks .bam::before{content:'';position:absolute;inset:3px;",
      "border-radius:9px 9px 9px 2px;background:#f59f00;",
      "box-shadow:0 0 0 1.5px #fff,0 1px 4px rgba(0,0,0,.45)}",
      "#blog-annot-marks .bam::after{content:'';position:absolute;left:8px;",
      "top:9px;width:8px;height:2px;background:#fff;box-shadow:0 4px 0 #fff}",
      "#blog-annot-marks .bam[data-sent]::before{background:#868e96}",
      "#blog-annot-marks .bam:focus-visible{outline:3px solid var(--annot-accent,#0b5ed7);border-radius:6px}",
      "#blog-annot-pop{position:absolute;box-sizing:border-box;width:300px;",
      "max-width:calc(100vw - 16px);padding:12px;background:#fff;color:#111;",
      "border:1px solid #dee2e6;border-radius:12px;text-align:left;",
      "box-shadow:0 4px 18px rgba(0,0,0,.3);font:14px/1.45 system-ui,sans-serif}",
      "#blog-annot-pop p{margin:0;color:inherit;white-space:pre-wrap;overflow-wrap:anywhere;",
      "max-height:40vh;overflow:auto}",
      "#blog-annot-pop .bap-row{display:flex;gap:8px;align-items:center;margin-top:10px}",
      "#blog-annot-pop .bap-row span{margin-right:auto;font-size:12px;color:#6c757d}",
      "#blog-annot-pop button{padding:7px 12px;border:0;border-radius:8px;",
      "background:#e9ecef;color:#212529;font:600 13px/1.2 system-ui,sans-serif;",
      "cursor:pointer}",
      "@media (prefers-color-scheme:dark){#blog-annot-pop{background:#1e1f22;",
      "color:#e9ecef;border-color:#3a3d42}#blog-annot-pop .bap-row span{color:#adb5bd}",
      "#blog-annot-pop button{background:#495057;color:#fff}}",
      "@media print{#blog-annot-marks{display:none}}",
      ".blog-annot-off #blog-annot-marks{display:none!important}",
      ".blog-annot-off #blog-annot-btn,.blog-annot-off #blog-annot-pill,",
      ".blog-annot-off #blog-annot-modal,.blog-annot-off #blog-annot-chat,",
      ".blog-annot-off #blog-annot-talkbox{display:none!important}",
      GIVEN.targets ? GIVEN.targets + "{cursor:pointer}" : "",
    ].join("");
    var markCss = [
      "::highlight(blog-annot){background-color:rgba(255,212,59,.45)}",
      "::highlight(blog-annot-sent){background-color:rgba(134,142,150,.22)}",
      "::highlight(blog-annot-open){background-color:rgba(255,169,40,.75);color:#212529}",
    ].join("");
    if (ROOT) addStyle(css, ROOT);
    addStyle(ROOT ? markCss : markCss + css, document);
    var btn = document.createElement("button");
    btn.id = "blog-annot-btn";
    btn.type = "button";
    btn.textContent = "💬 Comment";
    put(btn);
    var TALK_TITLE =
      "Talk while pointing: what you say goes to Larry with what you point at";
    var pill = document.createElement("div");
    pill.id = "blog-annot-pill";
    if (!THREAD) pill.className = "ba-menu";
    pill.innerHTML =
      '<span id="blog-annot-report" role="status"></span>' +
      '<span id="blog-annot-rest"><span id="blog-annot-count">Review (0)</span>' +
      '<button type="button" id="blog-annot-send"' +
      (THREAD ? ' class="ba-main"' : "") +
      ">" +
      icon("send") +
      '<span class="ba-w"></span></button>' +
      '<button type="button" id="blog-annot-open">' +
      icon("list") +
      '<span>Read comments<small id="blog-annot-more-count"></small></span></button>' +
      (THREAD
        ? ""
        : '<button type="button" id="blog-annot-check" title="See if this page can reach Larry">' +
          icon("check") +
          "<span>Check connection</span></button>") +
      (SAME_HOST
        ? ""
        : '<button type="button" id="blog-annot-connect"' +
          (LARRY ? " hidden" : "") +
          ">" +
          icon("link") +
          "Connect to Larry</button>") +
      '<span id="blog-annot-prs" hidden></span></span>' +
      (THREAD
        ? ""
        : iconButton(
            'id="blog-annot-more" class="ba-ico" title="More" ' +
              'aria-expanded="false" aria-controls="blog-annot-rest"',
            "more",
            "More"
          ) +
          iconButton(
            'id="blog-annot-chat-toggle" class="ba-ico" title="Chat with Larry about this page"',
            "chat",
            "Chat"
          )) +
      (OWN_WAY && !TALK
        ? ""
        : iconButton(
            'id="blog-annot-talk" class="ba-ico" hidden title="' + TALK_TITLE + '"',
            "mic",
            "Talk"
          ));
    put(pill);
    var sendBtn = byId("blog-annot-send");
    var reportEl = byId("blog-annot-report");
    var moreBtn = byId("blog-annot-more");
    function setMore(open) {
      if (moreBtn) moreBtn.setAttribute("aria-expanded", open ? "true" : "false");
    }
    function moreOpen() {
      return !!moreBtn && moreBtn.getAttribute("aria-expanded") === "true";
    }
    if (moreBtn) {
      var badge = document.createElement("span");
      badge.id = "blog-annot-badge";
      badge.setAttribute("aria-hidden", "true");
      badge.hidden = true;
      moreBtn.appendChild(badge);
      pill.addEventListener("click", function (e) {
        if (e.target.closest("[data-stay]")) return;
        setMore(moreBtn.contains(e.target) && !moreOpen());
      });
      listen("pointerdown", function (e) {
        if (!pill.contains(e.target)) setMore(false);
      });
      listen("keydown", function (e) {
        if (e.key !== "Escape" || !moreOpen()) return;
        setMore(false);
        moreBtn.focus();
      });
    }
    var countEl = byId("blog-annot-count");
    var openBtn = byId("blog-annot-open");
    var checkBtn = byId("blog-annot-check");
    var folded = false;
    var larrySays = "";
    function fold() {
      if (folded || THREAD || !LARRY) return;
      folded = true;
      pill.classList.add("ba-one");
      var rest = byId("blog-annot-rest");
      sendBtn.remove();
      countEl.remove();
      pill.insertBefore(moreBtn, rest);
      moreBtn.querySelector(".ba-svg").outerHTML = icon("larry");
      moreBtn.insertAdjacentHTML(
        "beforeend",
        '<span id="blog-annot-larry-dot" class="ba-health" aria-hidden="true"></span>'
      );
      checkBtn.innerHTML =
        '<span class="ba-health" aria-hidden="true"></span>' +
        '<span><span id="blog-annot-larry-says"></span><small></small></span>';
      openBtn.querySelector("span").firstChild.data = "Comments";
      rest.appendChild(openBtn);
      ["blog-annot-chat-toggle", "blog-annot-talk"].forEach(function (id) {
        var b = byId(id);
        if (!b) return;
        b.classList.remove("ba-ico");
        rest.appendChild(b);
      });
      if (TRANSPORT && !TRANSPORT.status) checkBtn.disabled = true;
      else if (TRANSPORT) checkBtn.setAttribute("data-stay", "");
      setDot(TRANSPORT && !TRANSPORT.status ? "untried" : "unknown");
    }
    var LARRY_TITLES = {
      unknown: "Larry: checking…",
      untried: "Larry: not tried yet",
      idle: "Larry: idle, ready",
      busy: "Larry: busy",
      down: "Larry: down",
      unreachable: "Larry: unreachable (not on the tailnet?)",
      answered: "Larry: connected",
      failed: "Larry: the last try failed",
    };
    function setDot(state, status) {
      if (!folded) return;
      var down = ["down", "unreachable", "failed"].indexOf(state) >= 0;
      larrySays = LARRY_TITLES[state] || "Larry: " + state;
      if (state === "busy" && status && status.queued)
        larrySays += ", " + status.queued + " queued";
      if (down && status && status.why) larrySays += " (" + status.why + ")";
      pill.querySelectorAll(".ba-health").forEach(function (dot) {
        dot.setAttribute(
          "data-state",
          down ? "down" : state === "answered" ? "idle" : state
        );
      });
      byId("blog-annot-larry-says").textContent = larrySays;
      checkBtn.querySelector("small").textContent =
        down && !checkBtn.disabled ? "Check connection" : "";
      paintMore();
    }
    var chatLeft = 0;
    function paintMore() {
      if (!moreBtn) return;
      var n = toSend().length;
      badge.textContent = n + chatLeft;
      badge.hidden = !(n + chatLeft);
      var talkBtn = byId("blog-annot-talk");
      var name = [
        folded ? (talkBtn && !talkBtn.hidden ? "Chat and Talk" : "Chat") : "More",
        n ? n + (n === 1 ? " comment" : " comments") + " not sent" : "",
        chatLeft
          ? chatLeft + (chatLeft === 1 ? " message" : " messages") + " not sent"
          : "",
        folded ? larrySays : "",
      ]
        .filter(Boolean)
        .join(", ");
      moreBtn.setAttribute("aria-label", name);
      if (folded) moreBtn.title = name;
    }
    function nameOnHold(root) {
      var timer = null;
      var held = null;
      function end() {
        clearTimeout(timer);
        if (held) held.classList.remove("ba-named");
      }
      root.addEventListener("pointerdown", function (e) {
        end();
        held = null;
        var b = e.target.closest(".ba-ico");
        if (!b || b.hasAttribute("data-say") || b.querySelector(".ba-w").offsetWidth > 1)
          return;
        timer = setTimeout(function () {
          held = b;
          b.classList.add("ba-named");
        }, 500);
      });
      ["pointerup", "pointercancel", "pointerleave"].forEach(function (type) {
        root.addEventListener(type, end);
      });
      root.addEventListener("contextmenu", function (e) {
        if (e.target.closest(".ba-ico")) e.preventDefault();
      });
      root.addEventListener(
        "click",
        function (e) {
          var was = held;
          held = null;
          if (!was || !e.detail || !was.contains(e.target)) return;
          e.preventDefault();
          e.stopPropagation();
        },
        true
      );
    }
    nameOnHold(pill);
    var modal = document.createElement("div");
    modal.id = "blog-annot-modal";
    modal.innerHTML = '<div id="blog-annot-card"></div>';
    put(modal);
    var card = modal.firstChild;
    function leaveNote() {
      composerKeys = null;
      if (!rememberNote) return;
      rememberNote();
      rememberNote = null;
      var ta = byId("blog-annot-text");
      var box = pageBox();
      if (box && box.dictating && box.dictating(ta)) box.stop();
    }
    function showModal(html) {
      leaveNote();
      card.innerHTML = html;
      modal.style.display = "flex";
    }
    function hideModal() {
      leaveNote();
      modal.style.display = "none";
      card.innerHTML = "";
      countNotes();
    }
    var backdropPress = false;
    modal.addEventListener("pointerdown", function (e) {
      backdropPress = e.target === modal;
    });
    modal.addEventListener("click", function (e) {
      if (e.target === modal && backdropPress) hideModal();
      backdropPress = false;
    });
    function modalOpen() {
      return modal.style.display === "flex";
    }
    var composerKeys = null;
    var IS_MAC = /Mac|iPhone|iPad|iPod/.test(navigator.platform || "");
    listen("keydown", function (e) {
      if (!composerKeys) return;
      if (e.key === "Escape" || e.key === "Esc") {
        e.preventDefault();
        composerKeys.cancel();
        return;
      }
      var isEnter = e.key === "Enter" || e.keyCode === 13;
      if (
        isEnter &&
        (e.metaKey || e.ctrlKey) &&
        (!TRANSPORT || card.contains(e.target))
      ) {
        e.preventDefault();
        composerKeys.send();
      }
    });
    listen("keydown", function (e) {
      var shown = btn.style.display === "block";
      if (!enterOpensComposer(e, live, !!composerKeys, shown)) return;
      e.preventDefault();
      if (pending) openComposer(pending);
    });
    var sending = false;
    var underWay = Promise.resolve();
    var labelTimer = null;
    var report = "";
    function sendLabel(text, ms) {
      clearTimeout(labelTimer);
      report = text || "";
      if (ms)
        labelTimer = setTimeout(function () {
          if (!sending) sendLabel();
        }, ms);
      paintSend();
      pill.hidden =
        !!THREAD && !text && !loadBuffer().length && !drafts().length;
    }
    function paintSend() {
      var n = toSend().length;
      sendBtn.querySelector(".ba-w").textContent =
        report ||
        (n ? "Send " + n + (n === 1 ? " comment" : " comments") : "Send to Larry");
      reportEl.textContent = report;
    }
    function countNotes() {
      var n = toSend().length;
      var half = drafts().length;
      var done = OWN_WAY ? 0 : loadNotes(HANDLED_KEY).filter(onPage).length;
      if (THREAD && (n || half)) pill.hidden = false;
      countEl.textContent =
        "Review (" +
        n +
        ")" +
        (half ? " · Unfinished (" + half + ")" : "") +
        (done ? " · Handled (" + done + ")" : "");
      if (folded) openBtn.hidden = !(n || half || done);
      byId("blog-annot-more-count").textContent = [
        folded && n ? n + " not sent" : "",
        half ? half + " unfinished" : "",
        done ? done + " handled" : "",
      ]
        .filter(Boolean)
        .join(", ");
      sendBtn.disabled = sending || !n;
      paintSend();
      paintMore();
    }
    function refreshPill() {
      foldHandled();
      countNotes();
      drawMarks();
    }
    var marks = document.createElement("div");
    marks.id = "blog-annot-marks";
    put(marks);
    var pop = null;
    var popKey = "";
    var sentHere = GIVEN.keepSent ? loadNotes(SENT_KEY) : [];
    function addSent(a) {
      sentHere = without(sentHere, a).concat([a]);
      if (!OWN_WAY || GIVEN.keepSent) putNote(a, SENT_KEY);
    }
    var states = {};
    var asking = Promise.resolve();
    function isClosed(s) {
      return !!s && (s.state === "handled" || s.state === "wont");
    }
    function isAfter(ts, than) {
      return Date.parse(ts) > (Date.parse(than) || 0);
    }
    function foldHandled() {
      if (OWN_WAY || sending) return false;
      var moved = false;
      [BUF_KEY, SENT_KEY].forEach(function (from) {
        loadNotes(from).forEach(function (a) {
          var s = states[noteId(a)];
          if (!isClosed(s) || !isAfter(s.ts, a.reopened)) return;
          if (isAfter(a.edited, s.ts)) return;
          a.outcome = s;
          moved = moveNote(a, from, HANDLED_KEY) || moved;
        });
      });
      loadNotes(HANDLED_KEY).forEach(function (a) {
        var s = states[noteId(a)];
        if (!s || !isAfter(s.ts, a.outcome.ts)) return;
        if (isClosed(s)) {
          a.outcome = s;
          moved = putNote(a, HANDLED_KEY) || moved;
        } else if (s.state === "open") moved = reopenNote(a) || moved;
      });
      loadNotes(HANDLED_KEY).forEach(function (a) {
        sentHere = without(sentHere, a);
      });
      return moved;
    }
    function reopenNote(a) {
      a.reopened = a.outcome.ts;
      delete a.outcome;
      delete a.toChat;
      delete a.batch;
      return moveNote(a, HANDLED_KEY, BUF_KEY);
    }
    function reopenByHand(a, change) {
      var closedAt = a.outcome.ts;
      if (change) {
        a.comment = change.comment;
        a.intent = change.intent;
        a.edited = new Date().toISOString();
      }
      if (!reopenNote(a)) {
        if (!change)
          alert("Could not reopen the comment (localStorage full or blocked).");
        return false;
      }
      refreshPill();
      if (LARRY)
        chatFetch("/page-comments", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            page: pageAddress(a.permalink),
            id: noteId(a),
            ts: closedAt,
            aliases: ALIASES,
          }),
        }).catch(function () {});
      return true;
    }
    function askStates() {
      if (OWN_WAY || !LARRY || !live) return asking;
      var kept = [BUF_KEY, SENT_KEY, HANDLED_KEY].some(function (key) {
        return loadNotes(key).some(onPage);
      });
      if (!kept) return asking;
      var init = { cache: "no-store" };
      if (window.AbortSignal && AbortSignal.timeout)
        init.signal = AbortSignal.timeout(COCKPIT_TIMEOUT_MS);
      asking = chatFetch(
        "/page-comments?page=" +
          encodeURIComponent(pageAddress(permalink())) +
          aliasQuery(ALIASES),
        init
      ).then(
        function (out) {
          var got = (out && out.states) || {};
          Object.keys(got).forEach(function (id) {
            states[id] = got[id];
          });
          var moved = foldHandled();
          refreshPill();
          if (moved && byId("blog-annot-list")) openReview();
        },
        function () {}
      );
      return asking;
    }
    on(document, "visibilitychange", function () {
      if (!document.hidden) askStates();
    });
    on(window, "focus", askStates);
    on(window, "pageshow", function (e) {
      if (e.persisted) askStates();
    });
    var HIT_STEP = 200;
    function findHits(text, quote) {
      var words = String(quote || "").match(/\S+/g) || [];
      var steps = [];
      for (var w = 0; w < words.length; w += HIT_STEP)
        steps.push(
          new RegExp(
            (w ? "\\s*" : "") +
              words
                .slice(w, w + HIT_STEP)
                .map(function (word) {
                  return word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                })
                .join("\\s*"),
            w ? "y" : "g"
          )
        );
      var hits = [];
      for (var m; steps.length && (m = steps[0].exec(text));) {
        var end = steps[0].lastIndex;
        for (var i = 1; i < steps.length && end; i++) {
          steps[i].lastIndex = end;
          end = steps[i].test(text) ? steps[i].lastIndex : 0;
        }
        if (end) hits.push([m.index, end]);
        steps[0].lastIndex = end || m.index + 1;
      }
      return hits;
    }
    function findQuote(page, a) {
      function squash(t) {
        return String(t || "").replace(/\s+/g, "");
      }
      function same(x, y, fromEnd) {
        var k = 0;
        while (
          k < x.length &&
          k < y.length &&
          x.charAt(fromEnd ? x.length - 1 - k : k) ===
            y.charAt(fromEnd ? y.length - 1 - k : k)
        )
          k++;
        return k;
      }
      var before = squash(a.prefix);
      var after = squash(a.suffix);
      var best = null;
      var bestScore = -1;
      var hits = findHits(page.text, a.quote);
      page.hits = hits.length;
      hits.forEach(function (hit, i) {
        var score =
          same(
            squash(page.text.slice(Math.max(0, hit[0] - 80), hit[0])),
            before,
            true
          ) +
          same(squash(page.text.slice(hit[1], hit[1] + 80)), after, false) +
          (a.matches === hits.length && a.match === i + 1 ? 0.5 : 0);
        if (score > bestScore) {
          bestScore = score;
          best = hit;
        }
      });
      if (!best) return null;
      var range = document.createRange();
      page.pieces.forEach(function (p) {
        var to = p.at + p.node.data.length;
        if (best[0] >= p.at && best[0] < to)
          range.setStart(p.node, best[0] - p.at);
        if (best[1] > p.at && best[1] <= to)
          range.setEnd(p.node, best[1] - p.at);
      });
      return range;
    }
    var OWN_UI = "[id^=blog-annot]" + (GIVEN.skip ? "," + GIVEN.skip : "");
    var SKIP =
      "script,style,del,.rd-removed,.rd-li-removed,.rd-note,.rd-summary," +
      "textarea,select," +
      OWN_UI;
    function shownText() {
      var root = document.getElementById("rich-diff-view") || articleRoot();
      var walker = document.createTreeWalker(root, 4 );
      var page = { text: "", pieces: [] };
      for (var n; (n = walker.nextNode());) {
        if (n.parentElement.closest(SKIP)) continue;
        page.pieces.push({ node: n, at: page.text.length });
        page.text += n.data;
      }
      return page;
    }
    function closePop(refocus) {
      if (!pop) return;
      pop.remove();
      pop = null;
      var from = refocus && marks.querySelector('[aria-expanded="true"]');
      popKey = "";
      drawMarks();
      if (from) from.focus();
    }
    function deleteNote(a, quiet) {
      var ok = saveBuffer(
        loadBuffer().filter(function (b) {
          return noteKey(b) !== noteKey(a);
        }),
        quiet
      );
      if (ok) keep(DRAFT_KEY + a.permalink + "|" + noteKey(a), null);
      closePop();
      refreshPill();
      return ok;
    }
    function openPop(a, sent, button) {
      closePop();
      popKey = noteKey(a);
      pop = document.createElement("div");
      pop.id = "blog-annot-pop";
      pop.setAttribute("role", "dialog");
      pop.setAttribute("aria-label", "Your comment");
      pop.tabIndex = -1;
      var text = document.createElement("p");
      text.textContent = a.comment || "(no comment)";
      var row = document.createElement("div");
      row.className = "bap-row";
      var kind = document.createElement("span");
      kind.textContent = [
        kindOf(a),
        sent ? "sent" : a.batch && !sending ? "not sent" : "",
      ]
        .filter(Boolean)
        .join(" · ");
      row.appendChild(kind);
      function action(label, run) {
        var b = document.createElement("button");
        b.type = "button";
        b.textContent = label;
        b.onclick = run;
        row.appendChild(b);
      }
      if (!sent) {
        action("Edit", function () {
          closePop();
          openComposer(a, a);
        });
        action("Delete", function () {
          if (window.confirm("Delete this comment?")) deleteNote(a);
        });
      }
      if (sent && GIVEN.keepSent)
        action("Remove mark", function () {
          sentHere = without(loadNotes(SENT_KEY), a);
          saveNotes(SENT_KEY, sentHere);
          closePop();
          drawMarks();
        });
      action("Close", function () {
        closePop(true);
      });
      pop.appendChild(text);
      pop.appendChild(row);
      button.after(pop);
      drawMarks();
      pop.focus({ preventScroll: true });
    }
    listen("keydown", function (e) {
      if (pop && e.key === "Escape") {
        e.preventDefault();
        closePop(true);
      }
    });
    listen("click", function (e) {
      if (pop && !marks.contains(e.target)) closePop();
    });
    var bubbles = {};
    drawMarks = function () {
      if (closed) return;
      var shown = {
        "blog-annot": [],
        "blog-annot-sent": [],
        "blog-annot-open": [],
      };
      var notes = live
        ? sentHere
            .map(function (a) {
              return { a: a, sent: true };
            })
            .concat(
              loadBuffer().map(function (a) {
                return { a: a, sent: false };
              })
            )
            .filter(function (n) {
              return onPage(n.a);
            })
        : [];
      var page = notes.length ? shownText() : null;
      var origin = marks.getBoundingClientRect();
      var width = document.documentElement.clientWidth;
      var kept = {};
      var spots = [];
      notes.forEach(function (n) {
        var spot = locate(page, n.a);
        if (!spot) return;
        var key = noteKey(n.a);
        var name =
          key === popKey
            ? "blog-annot-open"
            : n.sent
              ? "blog-annot-sent"
              : "blog-annot";
        if (spot.range) shown[name].push(spot.range);
        var rects = spot.rects;
        if (!rects.length) return;
        var r = rects[rects.length - 1];
        var b = bubbles[key];
        if (!b) {
          b = document.createElement("button");
          b.type = "button";
          b.className = "bam";
          marks.appendChild(b);
        }
        kept[key] = bubbles[key] = b;
        b.setAttribute(
          "aria-label",
          (n.sent ? "Sent comment" : "Comment") +
            " on: " +
            n.a.quote.trim().replace(/\s+/g, " ").slice(0, 80)
        );
        b.setAttribute("aria-expanded", String(key === popKey));
        b.toggleAttribute("data-sent", n.sent);
        b.onclick = function () {
          if (popKey === key) closePop(true);
          else openPop(n.a, n.sent, b);
        };
        var left = Math.min(r.right - 4, width - 26);
        var top = r.top - 13;
        while (
          spots.some(function (s) {
            return Math.abs(s[0] - left) < 22 && Math.abs(s[1] - top) < 20;
          })
        ) {
          left += 22;
          if (left > width - 26) {
            left = Math.max(2, r.left);
            top += 22;
          }
        }
        spots.push([left, top]);
        b.style.left = Math.round(left - origin.left) + "px";
        b.style.top = Math.round(top - origin.top) + "px";
        if (key === popKey && pop) {
          pop.style.left =
            Math.round(
              Math.max(8, Math.min(left, width - pop.offsetWidth - 8)) -
                origin.left
            ) + "px";
          pop.style.top = Math.round(r.bottom + 6 - origin.top) + "px";
        }
      });
      Object.keys(bubbles).forEach(function (key) {
        if (kept[key]) return;
        bubbles[key].remove();
        delete bubbles[key];
        if (key !== popKey) return;
        popKey = "";
        if (pop) pop.remove();
        pop = null;
      });
      if (!window.CSS || !CSS.highlights || !window.Highlight) return;
      Object.keys(shown).forEach(function (name) {
        var h = new Highlight();
        shown[name].forEach(function (range) {
          h.add(range);
        });
        CSS.highlights.set(name, h);
      });
    };
    var drawQueued = false;
    function drawSoon() {
      if (drawQueued) return;
      drawQueued = true;
      requestAnimationFrame(function () {
        drawQueued = false;
        drawMarks();
      });
    }
    undo.push(function () {
      if (window.CSS && CSS.highlights)
        ["blog-annot", "blog-annot-sent", "blog-annot-open"].forEach(
          function (name) {
            CSS.highlights.delete(name);
          }
        );
    });
    function stopWatching(observer) {
      undo.push(function () {
        observer.disconnect();
      });
    }
    if (window.ResizeObserver) {
      var sizes = new ResizeObserver(drawSoon);
      stopWatching(sizes);
      sizes.observe(document.body);
      sizes.observe(articleRoot());
    }
    var watched = SHADOW ? document.documentElement : articleRoot();
    var watchTimer = null;
    if (
      GIVEN.page &&
      window.MutationObserver &&
      (SHADOW || watched !== document.body)
    ) {
      var changes = new MutationObserver(function () {
        if (!SHADOW) {
          drawSoon();
          followPage();
          return;
        }
        if (watchTimer) return;
        watchTimer = setTimeout(function () {
          watchTimer = null;
          if (closed) return;
          drawSoon();
          followPage();
        }, 300);
      });
      changes.observe(watched, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      stopWatching(changes);
    }
    on(window, "resize", drawSoon);
    on(document, "toggle", drawSoon, true);
    on(window, "storage", function (e) {
      if (e.key === SENT_KEY && GIVEN.keepSent) sentHere = loadNotes(SENT_KEY);
      if ([BUF_KEY, SENT_KEY, HANDLED_KEY].indexOf(e.key) >= 0) refreshPill();
    });
    fold();
    sendLabel();
    refreshPill();
    function escapeHtml(s) {
      return String(s).replace(/[&<>"']/g, function (c) {
        return {
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        }[c];
      });
    }
    var pending = null;
    function hideBtn() {
      btn.style.display = "none";
    }
    function showBtn(x, y) {
      var maxLeft = window.scrollX + document.documentElement.clientWidth - 130;
      x = Math.max(window.scrollX + 8, Math.min(x, maxLeft));
      if (ROOT) {
        var origin = marks.getBoundingClientRect();
        x -= origin.left + window.scrollX;
        y -= origin.top + window.scrollY;
      }
      btn.style.top = y + 8 + "px";
      btn.style.left = x + "px";
      btn.style.display = "block";
    }
    function positionBtn(range) {
      var rects = range.getClientRects();
      var r = rects.length
        ? rects[rects.length - 1]
        : range.getBoundingClientRect();
      if (!r || (!r.width && !r.height)) return hideBtn();
      showBtn(r.left + window.scrollX, r.bottom + window.scrollY);
    }
    var OWN_TAP =
      "input,textarea,select,button,a,label,summary,[data-no-comment]";
    var offeredAt = 0;
    offerAt = function (target, x, y) {
      if (!live || modalOpen() || !target || !target.quote) return;
      pending = {
        kind: target.kind,
        quote: String(target.quote).replace(/\s+/g, " ").trim(),
        prefix: "",
        suffix: "",
      };
      offeredAt = Date.now();
      showBtn(x, y);
    };
    function elementTarget(el) {
      var quote = el.getAttribute("data-quote");
      return {
        kind: el.getAttribute("data-comment"),
        quote: (quote === null ? el.textContent : quote)
          .replace(/\s+/g, " ")
          .trim(),
      };
    }
    if (GIVEN.targets)
      listen("click", function (e) {
        if (!live || modalOpen() || Date.now() - offeredAt < 600) return;
        if (!e.target.closest || e.target.closest(OWN_UI)) return;
        var sel = window.getSelection();
        if (sel && sel.toString().trim()) return;
        var el = e.target.closest(GIVEN.targets);
        if (!el || e.target.closest(OWN_TAP)) return hideBtn();
        var r = el.getBoundingClientRect();
        offerAt(
          elementTarget(el),
          (e.pageX || r.left + window.scrollX) - 20,
          r.bottom + window.scrollY - 12
        );
      });
    function shows(el) {
      return !el.checkVisibility || el.checkVisibility();
    }
    function textShows(text) {
      var el = text.parentElement;
      while (window.getComputedStyle(el).display === "contents")
        el = el.parentElement;
      return !el.matches("details:not([open])") && shows(el);
    }
    function shownRects(page, range) {
      var last = page.pieces
        .filter(function (p) {
          return range.intersectsNode(p.node) && textShows(p.node);
        })
        .pop();
      if (!last || !range.getClientRects) return [];
      var shown = range.cloneRange();
      if (last.node !== range.endContainer) shown.setEndAfter(last.node);
      return shown.getClientRects();
    }
    function locate(page, a) {
      if (!a.kind) {
        var range = findQuote(page, a);
        return range && { range: range, rects: shownRects(page, range) };
      }
      var el = null;
      if (GIVEN.targets)
        el = [].filter.call(
          document.querySelectorAll(GIVEN.targets),
          function (t) {
            var is = elementTarget(t);
            return is.kind === a.kind && is.quote === a.quote;
          }
        )[0];
      var inside = null;
      if (el) {
        inside = document.createRange();
        inside.selectNodeContents(el);
      } else {
        el = document.querySelector('[data-comment-area="' + a.kind + '"]');
      }
      return (
        el && {
          range: inside,
          rects:
            el.getClientRects().length && shows(el)
              ? [el.getBoundingClientRect()]
              : [],
        }
      );
    }
    function onSelectionSettled() {
      if (!live || modalOpen()) return hideBtn();
      var sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        if (!pending || !pending.kind) hideBtn();
        return;
      }
      var range = sel.getRangeAt(0);
      if (!range.toString().trim()) return hideBtn();
      var where = range.commonAncestorContainer;
      if (where.nodeType !== 1) where = where.parentNode;
      if (where && where.closest && where.closest(OWN_UI)) return hideBtn();
      var sel_info = selectorFromRange(range);
      if (!sel_info) return hideBtn();
      pending = sel_info;
      positionBtn(range);
    }
    listen("mouseup", function () {
      setTimeout(onSelectionSettled, 10);
    });
    var selTimer = null;
    on(document, "selectionchange", function () {
      if (selTimer) clearTimeout(selTimer);
      selTimer = setTimeout(onSelectionSettled, 350);
    });
    ["click", "touchend"].forEach(function (evt) {
      btn.addEventListener(evt, function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (pending) openComposer(pending);
      });
    });
    function pointInSelection(x, y) {
      var sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
      var rects = sel.getRangeAt(0).getClientRects();
      for (var i = 0; i < rects.length; i++) {
        var r = rects[i];
        if (
          x >= r.left - 4 &&
          x <= r.right + 4 &&
          y >= r.top - 4 &&
          y <= r.bottom + 4
        )
          return true;
      }
      return false;
    }
    function caretAt(x, y) {
      if (document.caretPositionFromPoint) {
        var p = document.caretPositionFromPoint(x, y);
        return p ? { node: p.offsetNode, offset: p.offset } : null;
      }
      if (document.caretRangeFromPoint) {
        var r = document.caretRangeFromPoint(x, y);
        return r ? { node: r.startContainer, offset: r.startOffset } : null;
      }
      return null;
    }
    function savedNoteAt(x, y) {
      var caret = caretAt(x, y);
      if (!caret || document.getElementById("rich-diff-view")) return null;
      var page = shownText();
      return (
        loadBuffer()
          .reverse()
          .filter(function (a) {
            if (!onPage(a)) return false;
            var spot = locate(page, a);
            return (
              spot &&
              spot.range &&
              spot.range.comparePoint(caret.node, caret.offset) === 0
            );
          })[0] || null
      );
    }
    function ownUi(node) {
      return btn.contains(node) || pill.contains(node) || modal.contains(node);
    }
    var lastPress = null;
    listen(
      "pointerdown",
      function (e) {
        if (!live || modalOpen() || ownUi(e.target) || e.button > 0) {
          lastPress = null;
          return;
        }
        var press = { t: Date.now(), x: e.clientX, y: e.clientY, sel: null };
        if (isDoublePress(lastPress, press)) {
          var snap = lastPress.sel;
          lastPress = null;
          if (!snap) return;
          e.preventDefault();
          var saved = savedNoteAt(press.x, press.y);
          if (saved) openComposer(saved, saved);
          else openComposer(snap);
          return;
        }
        if (
          btn.style.display === "block" &&
          pointInSelection(press.x, press.y)
        ) {
          press.sel = selectorFromRange(window.getSelection().getRangeAt(0));
        }
        lastPress = press;
      },
      true
    );
    listen(
      "mousedown",
      function (e) {
        if (live && modalOpen() && !card.contains(e.target)) e.preventDefault();
      },
      true
    );
    function noteFrom(sel_info, comment, intent, on) {
      var entry = {
        permalink: on ? on.permalink : permalink(),
        origin: ORIGIN,
        title: on ? on.title : title(),
        source: SRC.path,
        quote: sel_info.quote,
        prefix: sel_info.prefix,
        suffix: sel_info.suffix,
        comment: comment,
        intent: intent,
        ts: new Date().toISOString(),
        version: pageVersion(),
      };
      if (!ON_BLOG && SRC.repo) {
        entry.source_repo = SRC.repo;
        entry.branch = SRC.branch;
      }
      if (sel_info.diff) entry.diff = sel_info.diff;
      if (sel_info.kind) entry.kind = sel_info.kind;
      if (sel_info.selector) entry.selector = sel_info.selector;
      if (sel_info.match) {
        entry.match = sel_info.match;
        entry.matches = sel_info.matches;
      }
      return entry;
    }
    function sendKept(a) {
      if (sending)
        return underWay.then(function () {
          return sendKept(a);
        });
      var now = loadBuffer().filter(function (b) {
        return noteKey(b) === noteKey(a);
      });
      if (!live || !now.length) return Promise.resolve();
      if (!LARRY)
        return sendToLarry(false, function (b) {
          return b.toChat;
        });
      return (TRANSPORT ? sendToChat(now) : flushToCockpit()).then(function (ok) {
        if (ok) return;
        sendLabel(
          (OWN_WAY ? "Not sent (" + sendBtn.title + ")" : "Chat unreachable") +
            ": saved in your comments",
          4000
        );
      });
    }
    function openComposer(sel_info, edit, key) {
      hideBtn();
      var on = { permalink: permalink(), title: title() };
      key =
        key ||
        DRAFT_KEY +
          (TRANSPORT ? ORIGIN : "") +
          on.permalink +
          "|" +
          (edit
            ? noteKey(edit)
            : fnv1a(
                [
                  sel_info.kind || "",
                  sel_info.prefix,
                  sel_info.quote,
                  sel_info.suffix,
                ].join("|")
              ));
      var draft = kept(key);
      var intent = (edit && edit.intent) || DEFAULT_INTENT;
      showModal(
        '<button type="button" id="blog-annot-cancel" aria-label="Close">×</button>' +
          "<blockquote>" +
          escapeHtml(sel_info.quote) +
          "</blockquote>" +
          '<textarea id="blog-annot-text" placeholder="What about this line?"></textarea>' +
          '<div id="blog-annot-said" role="status"></div>' +
          '<div class="blog-annot-row">' +
          '<button type="button" class="blog-annot-primary" id="blog-annot-send-one" title="' +
          (IS_MAC ? "⌘" : "Ctrl") +
          '+Enter, or Enter twice">Send</button>' +
          "</div>"
      );
      var ta = byId("blog-annot-text");
      var said = byId("blog-annot-said");
      ta.value = draft ? draft.text : (edit && edit.comment) || "";
      if (draft) said.textContent = "Unfinished from before, not sent yet.";
      var saved = false;
      rememberNote = function () {
        if (saved) return;
        var text = ta.value;
        var nothing = edit ? text === (edit.comment || "") : !text.trim();
        if (nothing) {
          keep(key, null);
          draft = null;
        } else if (!draft || draft.text !== text) {
          draft = {
            permalink: on.permalink,
            origin: TRANSPORT ? ORIGIN : undefined,
            sel: sel_info,
            edit: edit ? noteKey(edit) : "",
            text: text,
          };
          said.textContent = keep(key, draft) ? "" : NO_ROOM;
        }
        if (!ta.isConnected) countNotes();
      };
      ["input", "change", "compositionend"].forEach(function (type) {
        ta.addEventListener(type, rememberNote);
      });
      if (GIVEN.onBox) GIVEN.onBox(card);
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
      function finish() {
        saved = true;
        keep(key, null);
        hideModal();
        refreshPill();
      }
      function notSaved() {
        said.textContent =
          "Not sent: this browser's storage is full or blocked. Your words " +
          "are still here. Copy them, or make room and press Send again.";
      }
      function send() {
        if (saved || waitsForWords(ta, send)) return;
        if (!ta.value.trim()) {
          said.textContent = "Nothing to send yet: write a comment first.";
          return ta.focus();
        }
        function isIt(b) {
          return edit && noteKey(b) === noteKey(edit);
        }
        var closed = !OWN_WAY && loadNotes(HANDLED_KEY).filter(isIt)[0];
        if (
          closed &&
          !reopenByHand(closed, { comment: ta.value, intent: intent })
        )
          return notSaved();
        var list = loadBuffer();
        var a = (closed || !sending) && list.filter(isIt)[0];
        if (a) {
          a.comment = ta.value;
          a.edited = new Date().toISOString();
          delete a.batch;
        } else {
          a = noteFrom(sel_info, ta.value, intent, on);
          list.push(a);
        }
        if (!TRANSPORT) a.toChat = true;
        if (!saveBuffer(list, true)) return notSaved();
        finish();
        sendKept(a);
        var s = window.getSelection();
        if (s && s.removeAllRanges) s.removeAllRanges();
      }
      byId("blog-annot-cancel").onclick = hideModal;
      byId("blog-annot-send-one").onclick = send;
      composerKeys = { send: send, cancel: hideModal };
      var prevText = ta.value;
      var lastEnterAt = null;
      var lastPress = null;
      var pressedTwice = !TRANSPORT;
      if (TRANSPORT)
        ta.addEventListener("keydown", function (e) {
          var enter = e.key === "Enter" && !e.repeat && !e.isComposing;
          var now = Date.now();
          pressedTwice =
            enter && lastPress !== null && now - lastPress <= ENTER_SAVE_MS;
          lastPress = enter ? now : null;
        });
      ta.addEventListener("input", function (e) {
        var next = ta.value;
        if (/^insertFrom(Paste|Drop)/.test(e.inputType || "")) {
          prevText = next;
          lastEnterAt = null;
          return;
        }
        var atEnd =
          ta.selectionStart === next.length && ta.selectionEnd === next.length;
        var step = noteEnterStep(
          prevText,
          next,
          atEnd,
          lastEnterAt,
          Date.now()
        );
        prevText = next;
        lastEnterAt = step.lastAt;
        if (step.save && pressedTwice) {
          ta.value = next.replace(/\s+$/, "");
          send();
        }
      });
    }
    stop = function () {
      setMore(false);
      hideBtn();
      closePop();
      hideModal();
    };
    var OWNER = owner();
    function copyText(text) {
      function fallback() {
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        put(ta);
        ta.select();
        var ok = false;
        try {
          ok = document.execCommand("copy");
        } catch (e) {
          ok = false;
        }
        ta.remove();
        return ok
          ? Promise.resolve()
          : Promise.reject(new Error("copy failed"));
      }
      if (navigator.clipboard && navigator.clipboard.writeText)
        return navigator.clipboard.writeText(text).then(null, fallback);
      return fallback();
    }
    function readableNotes(list) {
      return reviewBatches(list)
        .map(function (batch) {
          var head =
            "Comments on " +
            batch.body.page_url +
            (batch.body.title ? " (" + batch.body.title + ")" : "");
          var lines = batch.items.map(function (a, i) {
            return (
              i +
              1 +
              ". " +
              kindTag(a) +
              '"' +
              a.quote +
              '"' +
              (a.comment ? "\n   " + a.comment : "")
            );
          });
          return head + "\n\n" + lines.join("\n");
        })
        .join("\n\n");
    }
    openBtn.onclick = openReview;
    function foldHtml(label, list) {
      if (!list.length) return "";
      return (
        '<details class="blog-annot-fold"><summary>' +
        label +
        " (" +
        list.length +
        ")</summary><ul>" +
        list
          .map(function (a) {
            var s = a.outcome;
            return (
              "<li>" +
              escapeHtml(a.quote.slice(0, 90)) +
              (a.quote.length > 90 ? "…" : "") +
              "<br><i>" +
              escapeHtml(a.comment || "(no comment)") +
              "</i>" +
              (s
                ? "<br>" +
                  (s.state === "wont" ? "<b>Won't do:</b> " : "<b>✓</b> ") +
                  escapeHtml(s.what || "") +
                  (s.commit
                    ? " <code>" + escapeHtml(s.commit.slice(0, 9)) + "</code>"
                    : "") +
                  '<br><button type="button" class="blog-annot-ghost" data-reopen="' +
                  noteId(a) +
                  '">Reopen</button><button type="button" class="blog-annot-ghost" data-edit="' +
                  noteId(a) +
                  '">Edit</button>'
                : "") +
              "</li>"
            );
          })
          .join("") +
        "</ul></details>"
      );
    }
    function draftsHtml(list) {
      if (!list.length) return "";
      return (
        '<details class="blog-annot-fold" open><summary>Unfinished (' +
        list.length +
        ")</summary><ul>" +
        list
          .map(function (d, i) {
            return (
              "<li>" +
              escapeHtml(d.sel.quote.slice(0, 90)) +
              (d.sel.quote.length > 90 ? "…" : "") +
              "<br><i>" +
              escapeHtml(d.text) +
              '</i><br><button type="button" class="blog-annot-ghost" data-draft="' +
              i +
              '">Go on</button><button type="button" class="blog-annot-ghost" data-drop="' +
              i +
              '">Discard</button></li>'
            );
          })
          .join("") +
        "</ul></details>"
      );
    }
    function wireDrafts(list) {
      list.forEach(function (d, i) {
        card.querySelector('[data-draft="' + i + '"]').onclick = function () {
          var edit = loadBuffer()
            .concat(loadNotes(HANDLED_KEY))
            .filter(function (a) {
              return d.edit && noteKey(a) === d.edit;
            })[0];
          openComposer(edit || d.sel, edit, d.key);
        };
        card.querySelector('[data-drop="' + i + '"]').onclick = function () {
          keep(d.key, null);
          countNotes();
          openReview();
        };
      });
    }
    function openReview() {
      var list = toSend();
      var half = drafts();
      var page = shownText();
      var sent = OWN_WAY ? [] : loadNotes(SENT_KEY).filter(onPage);
      var done = OWN_WAY ? [] : loadNotes(HANDLED_KEY).filter(onPage);
      var items = list.length
        ? list
            .map(function (a, i) {
              return (
                "<li><b>" +
                (i + 1) +
                ".</b> " +
                escapeHtml(kindTag(a)) +
                escapeHtml(a.quote.slice(0, 90)) +
                (a.quote.length > 90 ? "…" : "") +
                "<br><i>" +
                escapeHtml(a.comment || "(no comment)") +
                "</i>" +
                (a.batch && !sending
                  ? '<br><b>Not sent</b> <button type="button" class="blog-annot-ghost" data-retry>Retry</button>'
                  : "") +
                (onPage(a) && !locate(page, a)
                  ? "<br><small>This text is no longer on the page.</small>"
                  : "") +
                "</li>"
              );
            })
            .join("")
        : "<li>Nothing captured yet.</li>";
      var all =
        folded &&
        !sending &&
        list.some(function (a) {
          return !a.batch;
        })
          ? '<button type="button" class="blog-annot-primary" id="blog-annot-send-all">Send ' +
            list.length +
            (list.length === 1 ? " comment" : " comments") +
            "</button>"
          : "";
      showModal(
        "<b>Comments (" +
          list.length +
          ")</b>" +
          '<ul id="blog-annot-list">' +
          items +
          "</ul>" +
          draftsHtml(half) +
          foldHtml("Sent", sent) +
          foldHtml("Handled", done) +
          '<div class="blog-annot-row">' +
          '<button type="button" class="blog-annot-ghost" id="blog-annot-clear">Clear all</button>' +
          (OWNER
            ? '<button type="button" class="blog-annot-ghost" id="blog-annot-copy">Copy to clipboard</button>'
            : '<button type="button" class="blog-annot-primary" id="blog-annot-copy">Copy for Igor</button>') +
          (GISTS && (OWNER || lsGet(TOKEN_KEY))
            ? '<button type="button" class="blog-annot-' +
              (all ? "ghost" : "primary") +
              '" id="blog-annot-gist">Upload to gist</button>'
            : "") +
          '<button type="button" class="blog-annot-ghost" id="blog-annot-close">Close</button>' +
          all +
          "</div>" +
          '<div id="blog-annot-note"></div>'
      );
      var note = byId("blog-annot-note");
      byId("blog-annot-close").onclick = hideModal;
      wireDrafts(half);
      if (all)
        byId("blog-annot-send-all").onclick = function () {
          hideModal();
          sendToLarry();
        };
      card.querySelectorAll("[data-retry]").forEach(function (b) {
        b.onclick = function () {
          hideModal();
          sendToLarry(false, function (a) {
            return a.batch;
          });
        };
      });
      done.forEach(function (a) {
        card.querySelector('[data-reopen="' + noteId(a) + '"]').onclick =
          function () {
            reopenByHand(a);
            openReview();
          };
        card.querySelector('[data-edit="' + noteId(a) + '"]').onclick =
          function () {
            openComposer(a, a);
          };
      });
      byId("blog-annot-clear").onclick = function () {
        if (!confirm("Discard all " + list.length + " annotations?")) return;
        dropNotes(list);
        refreshPill();
        hideModal();
      };
      byId("blog-annot-copy").onclick = function () {
        copyText(OWNER ? payloadJson(list) : readableNotes(list)).then(
          function () {
            note.textContent = OWNER
              ? "Copied " + list.length + " annotations."
              : "Copied " +
                list.length +
                " notes with the page link. Paste them to Igor.";
          },
          function () {
            note.textContent = "Copy failed. Select the text by hand.";
          }
        );
      };
      var gistBtn = byId("blog-annot-gist");
      if (gistBtn)
        gistBtn.onclick = function () {
          if (!list.length) {
            note.textContent = "Nothing to upload.";
            return;
          }
          uploadGist(list, note);
        };
    }
    function refreshLarry() {
      if (!LARRY || !live) return Promise.resolve();
      if (TRANSPORT) return askTransport();
      if (THREAD) return flushToCockpit();
      askStates();
      return fetch(LARRY + "/larry/status", { cache: "no-store" })
        .then(function (res) {
          if (!res.ok) throw new Error("status " + res.status);
          return res.json();
        })
        .then(function (s) {
          setDot(s && s.state ? s.state : "down", s);
          offerConnect(false);
          return asking.then(flushToCockpit);
        })
        .catch(function () {
          setDot("unreachable");
          offerConnect(true);
        });
    }
    function askTransport() {
      if (!TRANSPORT.status) return Promise.resolve();
      return carried("status").then(
        function (s) {
          setDot(s.state || "answered", s);
        },
        function () {}
      );
    }
    function watchLarry() {
      refreshLarry();
      var again = setInterval(refreshLarry, 60000);
      undo.push(function () {
        clearInterval(again);
      });
      api.refreshLarry = refreshLarry;
    }
    function useCockpit(origin) {
      saveCockpit(origin);
      LARRY = origin;
      fold();
      talkRender();
      countNotes();
      watchLarry();
    }
    function reviewBatches(list) {
      var groups = {};
      var order = [];
      list.forEach(function (a) {
        var key = (a.origin || ORIGIN) + "|" + (a.permalink || permalink());
        if (a.batch) key += "|" + a.batch;
        if (OWN_WAY) key += "|" + noteKey(a);
        if (!groups[key]) {
          groups[key] = [];
          order.push(key);
        }
        groups[key].push(a);
      });
      return order.map(function (key) {
        var items = groups[key];
        var first = items[0];
        var path = first.permalink || permalink();
        var annotations = items.map(function (a) {
          return {
            id: noteId(a),
            reopened: a.reopened,
            quote: a.quote || "",
            prefix: a.prefix || "",
            suffix: a.suffix || "",
            selector: a.selector,
            match: a.match,
            matches: a.matches,
            intent: a.intent || DEFAULT_INTENT,
            note: a.comment || "",
          };
        });
        return {
          items: items,
          path: path,
          body: {
            id: first.batch || "blog-" + fnv1a(key + JSON.stringify(annotations)),
            permalink: SITE_URL ? SITE_URL + path : "",
            page_url: (first.origin || ORIGIN) + path,
            source_repo: first.source_repo,
            source_path: first.source_repo && first.source,
            branch: String(first.branch || window.__GIT_BRANCH__ || ""),
            title: first.title || "",
            annotations: annotations,
            aliases:
              path === permalink() && ALIASES.length ? ALIASES : undefined,
          },
        };
      });
    }
    function markTried(list) {
      var batches = reviewBatches(list);
      var ids = {};
      batches.forEach(function (batch) {
        batch.items.forEach(function (a) {
          ids[noteKey(a)] = a.batch = batch.body.id;
        });
      });
      saveBuffer(
        loadBuffer().map(function (a) {
          if (ids[noteKey(a)]) a.batch = ids[noteKey(a)];
          return a;
        }),
        true
      );
      return batches;
    }
    function sendToLarry(quiet, only) {
      if (sending)
        return Promise.resolve({ error: "a send is already under way" });
      var list = only ? toSend().filter(only) : toSend();
      if (!list.length) {
        sendLabel("Nothing to send", 1500);
        return Promise.resolve({ error: "there are no comments to send" });
      }
      if (!LARRY && !(GISTS && lsGet(TOKEN_KEY)) && (quiet || !OWNER)) {
        if (quiet)
          return Promise.resolve({
            error: "Larry isn't connected in this browser",
          });
        openReview();
        byId("blog-annot-note").textContent =
          "Larry isn't connected in this browser. Copy your notes and send them to Igor.";
        return Promise.resolve();
      }
      if (!LARRY && !SAME_HOST && OWNER && !quiet) {
        var typed = window.prompt(
          "Cockpit address for Send to Larry (https://…), saved in this " +
            "browser." +
            (GISTS ? " Cancel to send to a secret gist instead." : ""),
          DEFAULT_COCKPIT
        );
        if (typed && typed.trim()) {
          var origin = cockpitOrigin(typed);
          if (!origin) {
            openReview();
            byId("blog-annot-note").textContent =
              "Not a Cockpit address, so nothing was sent. Your notes are kept.";
            return Promise.resolve();
          }
          useCockpit(origin);
        }
      }
      var token = null;
      var asked = false;
      var cockpitDown = !LARRY;
      var why = "";
      function gist(batch, why) {
        if (!GISTS)
          return Promise.reject(new Error(why || "Larry isn't connected"));
        if (!asked) {
          asked = true;
          token = OWNER && !quiet ? getToken() : lsGet(TOKEN_KEY);
        }
        if (!token)
          return Promise.reject(
            new Error(
              (why ? why + ", and no" : "No") +
                " GitHub token, so nothing was sent"
            )
          );
        return postGist(token, batch.path, reviewBatchJson(batch));
      }
      var deliver = SAME_HOST
        ? deliverToCockpit
        : function (batch) {
            if (cockpitDown) return gist(batch, why);
            return deliverToCockpit(batch).catch(function (err) {
              cockpitDown = true;
              why = err.message || String(err);
              return gist(batch, why);
            });
          };
      sending = true;
      sendBtn.disabled = true;
      sendLabel("Sending…");
      var sent = [];
      var failed = [];
      var errors = [];
      underWay = markTried(list)
        .reduce(function (chain, batch) {
          return chain.then(function () {
            return deliver(batch)
              .then(function () {
                batch.items.forEach(function (a) {
                  sent.push(a);
                  addSent(a);
                });
              })
              .catch(function (err) {
                failed = failed.concat(batch.items);
                errors.push(err.message || String(err));
              });
          });
        }, Promise.resolve())
        .then(function () {
          dropNotes(sent);
          sending = false;
          refreshPill();
          sendLabel();
          refreshLarry();
          if (!failed.length) {
            sendLabel("Sent ✓", 2000);
            return { ok: true, count: list.length };
          }
          if (quiet)
            return {
              error:
                failed.length +
                " of " +
                list.length +
                " not sent, and kept: " +
                errors.join("; "),
            };
          if (composerKeys) {
            sendLabel("Not sent: kept in your comments", 4000);
            return;
          }
          openReview();
          byId("blog-annot-note").textContent =
            "Send to Larry failed (" +
            errors.join("; ") +
            "). Your notes are kept: " +
            (GISTS ? "upload a gist or copy them instead." : "send them again later.");
        });
      return underWay;
    }
    function noteKey(a) {
      return a.ts + "|" + a.quote;
    }
    function kindOf(a) {
      return a.intent && a.intent !== DEFAULT_INTENT ? a.intent : "";
    }
    function kindTag(a) {
      return kindOf(a) && "[" + kindOf(a) + "] ";
    }
    function flushToCockpit() {
      if (!LARRY || sending || !live) return Promise.resolve(false);
      var list = loadBuffer().filter(function (a) {
        return a.toChat;
      });
      if (!list.length) return Promise.resolve(true);
      return sendToChat(list);
    }
    function sendToChat(list) {
      if (sending) return Promise.resolve(false);
      sending = true;
      refreshPill();
      sendLabel("Sending…");
      var sent = [];
      var ok = true;
      var why = "";
      underWay = markTried(list)
        .reduce(function (chain, batch) {
          return chain.then(function () {
            return deliverToCockpit(batch).then(
              function () {
                batch.items.forEach(function (a) {
                  sent.push(a);
                  addSent(a);
                });
              },
              function (err) {
                ok = false;
                why = (err && err.message) || String(err);
              }
            );
          });
        }, Promise.resolve())
        .then(function () {
          dropNotes(sent);
          sending = false;
          refreshPill();
          sendBtn.title = why;
          if (ok) sendLabel("Sent to chat ✓", 2000);
          else sendLabel();
          if (!ok) {
            offerConnect(true);
            return false;
          }
          offerConnect(false);
          if (!chatPanel.hidden) chatPoll();
          return true;
        });
      return underWay;
    }
    api.flushToCockpit = flushToCockpit;
    function deliverToCockpit(batch) {
      if (THREAD) {
        var a = batch.items[0];
        return Promise.resolve(
          THREAD.send({
            id: batch.body.id,
            kind: a.kind || "text",
            quote: a.quote,
            intent: a.intent || DEFAULT_INTENT,
            note: a.comment || "",
            permalink: batch.path,
          })
        );
      }
      if (TRANSPORT) {
        var note = batch.items[0];
        return postChat({
          id: batch.body.id,
          text: noteText(note),
          page_url: batch.body.page_url,
          title: note.title,
        });
      }
      var init = {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(batch.body),
      };
      if (window.AbortSignal && AbortSignal.timeout)
        init.signal = AbortSignal.timeout(COCKPIT_TIMEOUT_MS);
      return fetch(LARRY + "/blog-review", init).then(function (res) {
        if (!res.ok) throw new Error("Cockpit returned " + res.status);
      });
    }
    function placeText(a) {
      if (!a.selector) return "";
      function words(text, cut) {
        return String(text || "")
          .replace(cut, "")
          .replace(/["“”]/g, "'")
          .replace(/\s+/g, " ")
          .trim();
      }
      var before = words(
        a.prefix,
        String(a.prefix).length < CTX ? "" : /^\S*\s/
      );
      var after = words(a.suffix, String(a.suffix).length < CTX ? "" : /\s\S*$/);
      return (
        "Place: " +
        a.selector +
        (a.match ? ", match " + a.match + " of " + a.matches : "") +
        (before ? ', after "' + before + '"' : "") +
        (after ? ', before "' + after + '"' : "")
      );
    }
    function noteText(a) {
      var quote = String(a.quote || "").replace(/\s+/g, " ").trim();
      if (quote.length > 1500) quote = quote.slice(0, 1500) + "…";
      var text =
        kindTag(a) +
        '"' +
        quote +
        '"' +
        (a.comment ? " — " + a.comment.trim() : "");
      var place = placeText(a);
      return place && text.length + place.length < 4000
        ? text + "\n" + place
        : text;
    }
    function reviewBatchJson(batch) {
      var first = batch.items[0];
      var sentAt = new Date().toISOString();
      return JSON.stringify(
        {
          schema: "blog-review-batch/1",
          batch_id: batch.body.id,
          via: "send",
          permalink: batch.path,
          origin: first.origin || ORIGIN,
          title: first.title || "",
          url: batch.body.page_url,
          page_url: batch.body.page_url,
          site_url: batch.body.permalink,
          source_repo: first.source_repo,
          source_path: first.source || "",
          branch: first.branch,
          created: sentAt,
          version: first.version || null,
          annotations: batch.items.map(withId),
        },
        null,
        2
      );
    }
    sendBtn.onclick = function () {
      sendToLarry();
    };
    api.sendToLarry = sendToLarry;
    function noteId(a) {
      return "n" + fnv1a(noteKey(a));
    }
    function withId(a) {
      return Object.assign({ id: noteId(a) }, a);
    }
    function pageAddress(path) {
      return (SITE_URL || ORIGIN) + path;
    }
    function waiting(id) {
      return loadBuffer().filter(function (a) {
        return onPage(a) && (id === undefined || noteId(a) === id);
      });
    }
    function onNote(id, act) {
      var a = waiting(String(id))[0];
      if (!a) return { error: "no waiting comment " + id + " on this page" };
      if (sending) return { error: "a send is already under way" };
      return act(a);
    }
    var NOT_SAVED = { error: "could not save: storage is full or blocked" };
    function turnOn() {
      if (live) return null;
      var queued = loadBuffer().some(function (a) {
        return a.toChat;
      });
      if (queued)
        return {
          error:
            "an earlier comment is waiting to go to the chat, and turning " +
            "Comments on would send it: turn them on by hand first",
        };
      api.set(true);
      return null;
    }
    tools = {
      list: function () {
        return waiting().map(function (a) {
          return {
            id: noteId(a),
            page: pageAddress(a.permalink || permalink()),
            quote: a.quote,
            note: a.comment || "",
            intent: a.intent || DEFAULT_INTENT,
          };
        });
      },
      add: function (want) {
        want = want || {};
        var note = typeof want.note === "string" ? want.note.trim() : "";
        if (!note) return { error: "the note is empty" };
        var intent = want.intent || DEFAULT_INTENT;
        if (INTENTS.indexOf(intent) < 0)
          return { error: "intent is one of " + INTENTS.join(", ") };
        var page = shownText();
        var range = findQuote(page, { quote: want.quote });
        if (!range) return { error: "that text is not on the page" };
        if (page.hits > 1)
          return {
            error:
              "that text is on the page " +
              page.hits +
              " times: quote more of it",
          };
        var sel_info = selectorFromRange(range);
        if (!sel_info) return { error: "that text cannot be quoted" };
        var entry = noteFrom(sel_info, note, intent);
        for (var t = Date.now(); waiting(noteId(entry)).length;)
          entry.ts = new Date(++t).toISOString();
        var off = turnOn();
        if (off) return off;
        if (!saveBuffer(loadBuffer().concat([entry]), true)) return NOT_SAVED;
        refreshPill();
        return { ok: true, id: noteId(entry) };
      },
      edit: function (id, change) {
        var note =
          change && typeof change.note === "string" ? change.note.trim() : "";
        if (!note) return { error: "the note is empty" };
        return onNote(id, function (a) {
          var list = loadBuffer();
          list.forEach(function (b) {
            if (noteKey(b) !== noteKey(a)) return;
            b.comment = note;
            b.edited = new Date().toISOString();
            delete b.batch;
          });
          if (!saveBuffer(list, true)) return NOT_SAVED;
          closePop();
          refreshPill();
          return { ok: true };
        });
      },
      remove: function (id) {
        return onNote(id, function (a) {
          return deleteNote(a, true) ? { ok: true } : NOT_SAVED;
        });
      },
      show: function (id) {
        return onNote(id, function (a) {
          var off = turnOn();
          if (off) return off;
          drawMarks();
          var b = bubbles[noteKey(a)];
          if (!b)
            return {
              error: "its text is not showing: gone, or in a folded section",
            };
          b.scrollIntoView({ block: "center" });
          openPop(a, false, b);
          return { ok: true };
        });
      },
      send: function () {
        return sendToLarry(true);
      },
      chat: function () {
        if (!LARRY)
          return Promise.resolve({
            error: "Larry isn't connected in this browser",
          });
        followPage();
        return (
          THREAD
            ? Promise.resolve(THREAD.read())
            : readChat()
        ).then(
          function (out) {
            return {
              messages: (out.messages || []).map(function (m) {
                return {
                  author: String(m.who || ""),
                  time: m.ts || null,
                  text: String(m.text || ""),
                };
              }),
            };
          },
          function (err) {
            return { error: err.message || String(err) };
          }
        );
      },
    };
    if (LARRY) watchLarry();
    function pairPost(base, path, body) {
      var ctl =
        typeof AbortController === "function" ? new AbortController() : null;
      var timer = ctl
        ? setTimeout(function () {
            ctl.abort();
          }, COCKPIT_TIMEOUT_MS)
        : null;
      return fetch(base + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        cache: "no-store",
        signal: ctl ? ctl.signal : undefined,
      })
        .then(function (res) {
          return res.json().then(
            function (j) {
              return { status: res.status, body: j || {} };
            },
            function () {
              return { status: res.status, body: {} };
            }
          );
        })
        .finally(function () {
          clearTimeout(timer);
        });
    }
    function connectNote(text) {
      var n = byId("blog-annot-note");
      if (n) n.textContent = text;
    }
    function pairInstructions(host, code) {
      return (
        "Pair " +
        host +
        " with Larry: code " +
        code +
        ". In the Cockpit, open Pair a page (footer link) and type " +
        code +
        ", then type the number it shows back on the page."
      );
    }
    function connectOpen() {
      showModal(
        "<b>Connect to Larry</b>" +
          '<div id="blog-annot-pair-addr"><p>Cockpit address:</p>' +
          '<input id="blog-annot-pair-origin" type="url" autocomplete="off" ' +
          'spellcheck="false" placeholder="https://…" style="width:100%;' +
          'box-sizing:border-box;padding:8px;font:inherit"></div>' +
          '<div id="blog-annot-pair-step" hidden><p>In the Cockpit, open Pair a page and enter:</p>' +
          '<div style="display:flex;align-items:center;gap:12px;margin:4px 0 10px">' +
          '<span id="blog-annot-pair-ch" style="font:700 28px ui-monospace,monospace;' +
          'letter-spacing:.2em"></span>' +
          '<button type="button" class="blog-annot-ghost" id="blog-annot-pair-copy" ' +
          'aria-label="Copy code with instructions">Copy</button></div>' +
          '<input id="blog-annot-pair-code" inputmode="numeric" autocomplete="one-time-code" ' +
          'pattern="[0-9 ]*" placeholder="Number from the Cockpit" style="width:100%;box-sizing:border-box;' +
          'padding:8px;font:600 20px ui-monospace,monospace;letter-spacing:.2em"></div>' +
          '<div class="blog-annot-row">' +
          '<button type="button" class="blog-annot-ghost" id="blog-annot-pair-cancel">Cancel</button>' +
          '<button type="button" class="blog-annot-primary" id="blog-annot-pair-go">Next</button>' +
          "</div>" +
          '<div id="blog-annot-note" aria-live="polite"></div>'
      );
      var base = "";
      var challenge = "";
      var busy = false;
      var go = byId("blog-annot-pair-go");
      var addr = byId("blog-annot-pair-origin");
      var codeIn = byId("blog-annot-pair-code");
      byId("blog-annot-pair-cancel").onclick = hideModal;
      byId("blog-annot-pair-copy").onclick = function () {
        var b = byId("blog-annot-pair-copy");
        copyText(pairInstructions(location.hostname, challenge)).then(
          function () {
            b.textContent = "Copied";
          },
          function () {
            connectNote("Couldn't copy. Select the code instead.");
          }
        );
      };
      function start(origin) {
        busy = true;
        connectNote("…");
        return pairPost(origin, "/pair/start", {})
          .then(function (r) {
            if (r.status !== 200 || !r.body.challenge) throw new Error();
            base = origin;
            challenge = String(r.body.challenge);
            byId("blog-annot-pair-addr").hidden = true;
            byId("blog-annot-pair-step").hidden = false;
            byId("blog-annot-pair-ch").textContent =
              challenge;
            go.textContent = "Pair";
            connectNote("");
            codeIn.focus();
          })
          .catch(function () {
            connectNote("Can't reach the Cockpit. Are you on Tailscale?");
          })
          .then(function () {
            busy = false;
          });
      }
      function redeem() {
        var code = String(codeIn.value || "").replace(/\D/g, "");
        if (code.length !== 6) {
          connectNote("Type the 6-digit number.");
          return;
        }
        busy = true;
        connectNote("…");
        pairPost(base, "/pair/redeem", { challenge: challenge, code: code })
          .then(function (r) {
            if (r.status === 200 && r.body.ok) {
              saveCockpit(base);
              lsSet(OWNER_KEY, "1");
              window.location.reload();
              return;
            }
            connectNote(
              r.status === 429
                ? "Too many tries. Wait a minute."
                : "Wrong or expired number. Connect again for a new challenge."
            );
          })
          .catch(function () {
            connectNote("Can't reach the Cockpit. Are you on Tailscale?");
          })
          .then(function () {
            busy = false;
          });
      }
      go.onclick = function () {
        if (busy) return;
        if (challenge) return redeem();
        var origin = cockpitOrigin(addr.value);
        if (!origin) {
          connectNote("Not a Cockpit address (https on a tailnet name).");
          return;
        }
        start(origin);
      };
      [addr, codeIn].forEach(function (el) {
        el.addEventListener("keydown", function (e) {
          if (e.key === "Enter" && !e.isComposing) {
            e.preventDefault();
            go.onclick();
          }
        });
      });
      var fallback = cockpitOrigin(DEFAULT_COCKPIT);
      var preset = LARRY || fallback;
      addr.value = preset;
      if (!preset) return addr.focus();
      start(preset).then(function () {
        if (challenge || preset === fallback || !fallback) return;
        addr.value = fallback;
        start(fallback);
      });
    }
    function offerConnect(on) {
      var ways = ["blog-annot-chat-copy"];
      if (!SAME_HOST) ways.push("blog-annot-connect", "blog-annot-chat-connect");
      ways.forEach(function (id) {
        var el = byId(id);
        if (el) el.hidden = !(on || !LARRY);
      });
    }
    var connectBtn = byId("blog-annot-connect");
    if (connectBtn) connectBtn.onclick = connectOpen;
    if (!TRANSPORT) api.connect = connectOpen;
    function checkOpen() {
      followPage();
      showModal(
        "<b>Connection check</b>" +
          '<ul id="blog-annot-check-list" style="margin:10px 0 0;padding:0;' +
          'list-style:none;font-size:13px;overflow-wrap:anywhere"></ul>' +
          '<div class="blog-annot-row">' +
          '<button type="button" class="blog-annot-ghost" id="blog-annot-check-copy" disabled>Copy report</button>' +
          '<button type="button" class="blog-annot-primary" id="blog-annot-check-send" disabled>Send report to Larry</button>' +
          '<button type="button" class="blog-annot-ghost" id="blog-annot-check-close">Close</button>' +
          "</div>" +
          '<div id="blog-annot-note" aria-live="polite">Checking…</div>'
      );
      var list = byId("blog-annot-check-list");
      var copyBtn = byId("blog-annot-check-copy");
      var sendBtn = byId("blog-annot-check-send");
      var note = byId("blog-annot-note");
      byId("blog-annot-check-close").onclick = hideModal;
      var report = "";
      return connectionCheck({
        stored: lsGet(COCKPIT_KEY),
        sameHost: SAME_HOST,
        host: HOST,
        fallback: DEFAULT_COCKPIT,
        page: CHAT_PAGE.permalink || CHAT_PAGE.page_url,
        aliases: ALIASES,
        pageOrigin: ORIGIN,
        userAgent: navigator.userAgent,
        storage: navigator.storage || null,
        permissions: navigator.permissions || null,
        fetch: function (url, init) {
          return fetch(url, init);
        },
        now: function () {
          return Date.now();
        },
        timeoutMs: COCKPIT_TIMEOUT_MS,
        onStep: function (s) {
          if (!list.isConnected) return;
          var li = document.createElement("li");
          li.setAttribute("data-status", s.status);
          li.style.cssText =
            "padding:5px 0;border-top:1px solid #e9ecef;color:" +
            (s.status === "fail" ? "#c92a2a" : "inherit");
          var b = document.createElement("b");
          b.textContent = CHECK_MARK[s.status] + " " + s.name + ": ";
          li.appendChild(b);
          li.appendChild(document.createTextNode(s.detail));
          list.appendChild(li);
        },
      }).then(function (result) {
        report = connectionReport(result, new Date().toISOString(), chatPolls);
        if (!list.isConnected) return result;
        if (chatPolls.length) {
          var li = document.createElement("li");
          li.id = "blog-annot-check-polls";
          li.style.cssText =
            "padding:5px 0;border-top:1px solid #e9ecef;white-space:pre-wrap;" +
            "font:12px/1.4 ui-monospace,monospace";
          var b = document.createElement("b");
          b.textContent = "· Recent page-chat polls (oldest first):\n";
          li.appendChild(b);
          li.appendChild(
            document.createTextNode(chatPolls.map(chatPollLogLine).join("\n"))
          );
          list.appendChild(li);
        }
        copyBtn.disabled = false;
        var canSend = result.statusOk && !!LARRY && result.cockpit === LARRY;
        sendBtn.disabled = !canSend;
        note.textContent = canSend
          ? ""
          : "Send needs a paired Cockpit that answers. Copy the report and paste it to Larry.";
        copyBtn.onclick = function () {
          copyText(report).then(
            function () {
              note.textContent = "Report copied.";
            },
            function () {
              note.textContent = "Copy failed. Select the lines by hand.";
            }
          );
        };
        sendBtn.onclick = function () {
          sendBtn.disabled = true;
          note.textContent = "Sending…";
          var body = {
            id:
              "pc-check-" +
              Date.now().toString(36) +
              Math.random().toString(36).slice(2, 8),
            text: report,
            page_url: CHAT_PAGE.page_url,
          };
          if (CHAT_PAGE.permalink) body.permalink = CHAT_PAGE.permalink;
          if (CHAT_PAGE.title) body.title = CHAT_PAGE.title;
          if (ALIASES.length) body.aliases = ALIASES;
          return chatFetch("/page-chat", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }).then(
            function () {
              note.textContent = "Sent to this page's thread.";
            },
            function (err) {
              sendBtn.disabled = false;
              note.textContent =
                "Not sent (" + (err.message || err) + "). Copy it instead.";
            }
          );
        };
        return result;
      });
    }
    if (checkBtn)
      checkBtn.onclick = TRANSPORT
        ? function () {
            setDot("unknown");
            askTransport();
          }
        : checkOpen;
    if (!TRANSPORT) api.check = checkOpen;
    function chatPage() {
      return {
        page_url: ORIGIN + permalink(),
        permalink: SITE_URL ? SITE_URL + permalink() : "",
        title: title(),
        source_repo: SRC.repo,
        source_path: SRC.path,
      };
    }
    var CHAT_PAGE = chatPage();
    function followPage() {
      var now = chatPage();
      if (now.page_url === CHAT_PAGE.page_url) return;
      chatRemember();
      CHAT_PAGE = now;
      chatLog.textContent = "";
      chatStatus("");
      chatSeen = {};
      chatRows = {};
      chatDayLast = "";
      chatLastId = null;
      chatFails = 0;
      chatView(null);
      chatRestore();
      countNotes();
      if (!chatPanel.hidden) chatTick();
      askStates();
    }
    var CHAT_POLL_MS = 4000;
    var CHAT_POLL_MAX_MS = 60000;
    var CHAT_POLL_GUARD_MS = COCKPIT_TIMEOUT_MS + 4000;
    var CHAT_POLL_LOG = 20;
    var chatPolls = [];
    var chatLastOkAt = 0;
    var chatLastFail = null;
    var chatFails = 0;
    var chatRound = 0;
    var chatTimer = null;
    var chatLastId = null;
    var chatSeen = {};
    var chatRows = {};
    var chatCards = null;
    var chatDrawn = {};
    var chatWhole = {};
    var chatAbout = null;
    var chatDayLast = "";
    var chatBusy = "";
    var CHAT_RECEIPT = {
      received: ["👀", "Received"],
      seen: ["🫡", "Seen by Larry"],
      done: ["🏆", "Done"],
    };
    var CHAT_RECEIPT_RANK = { received: 1, seen: 2, done: 3 };
    var chatPanel = document.createElement("div");
    chatPanel.id = "blog-annot-chat";
    chatPanel.setAttribute("role", "dialog");
    chatPanel.setAttribute("aria-label", "Chat with Larry about this page");
    chatPanel.hidden = true;
    chatPanel.innerHTML =
      '<div class="bac-head"><b></b>' +
      '<button type="button" id="blog-annot-chat-close" aria-label="Close chat">×</button></div>' +
      '<div id="blog-annot-chat-log" aria-live="polite"></div>' +
      '<div id="blog-annot-chat-status"></div>' +
      '<button type="button" id="blog-annot-chat-connect" hidden>Connect to Larry</button>' +
      '<div class="baq-about" hidden><span></span><button type="button" class="baq-link">New question</button></div>' +
      '<div class="bac-row"><textarea id="blog-annot-chat-text" rows="2"></textarea>' +
      '<button type="button" id="blog-annot-chat-copy" hidden>Copy</button>' +
      '<button type="button" id="blog-annot-chat-send">Send</button></div>';
    if (!THREAD) put(chatPanel);
    var chatLog = chatPanel.querySelector("#blog-annot-chat-log");
    var chatTa = chatPanel.querySelector("#blog-annot-chat-text");
    var chatSendBtn = chatPanel.querySelector("#blog-annot-chat-send");
    function chatStatus(text, retry) {
      var el = chatPanel.querySelector("#blog-annot-chat-status");
      el.textContent = text || "";
      if (!text || !retry) return;
      function link(id, label, onClick) {
        var a = document.createElement("a");
        a.href = "#";
        a.id = id;
        a.textContent = label;
        a.style.marginLeft = "6px";
        a.onclick = function (e) {
          e.preventDefault();
          onClick();
        };
        el.appendChild(a);
      }
      link("blog-annot-chat-retry", "Try again", function () {
        chatStatus("Trying again…");
        chatTick();
      });
      if (!TRANSPORT) link("blog-annot-chat-details", "Details", checkOpen);
    }
    function chatFetch(path, init) {
      init = init || {};
      if (window.AbortSignal && AbortSignal.timeout)
        init.signal = AbortSignal.timeout(COCKPIT_TIMEOUT_MS);
      function fail(msg, kind, status, detail) {
        var e = new Error(msg);
        e.kind = kind;
        e.status = status || 0;
        e.detail = detail || "";
        return e;
      }
      return fetch(LARRY + path, init).then(
        function (res) {
          if (res.status === 404)
            throw fail("this Cockpit has no page chat yet", "http", 404);
          if (!res.ok)
            throw fail("Cockpit returned " + res.status, "http", res.status);
          return res.json();
        },
        function (err) {
          var name = (err && err.name) || "";
          throw fail(
            "can't reach the Cockpit, or it has no page chat yet",
            name === "TimeoutError" || name === "AbortError"
              ? "timeout"
              : "network",
            0,
            String((err && err.message) || err || "")
          );
        }
      );
    }
    function readChat(after) {
      if (!TRANSPORT)
        return chatFetch(
          "/page-chat?page=" +
            encodeURIComponent(CHAT_PAGE.permalink || CHAT_PAGE.page_url) +
            aliasQuery(ALIASES) +
            (after ? "&after=" + encodeURIComponent(after) : ""),
          { cache: "no-store" }
        );
      var page = CHAT_PAGE.page_url;
      if (!sentFrom(page)) return Promise.resolve({ ok: true, messages: [] });
      return carried("read", after ? { page: page, after: after } : { page: page });
    }
    function postChat(body) {
      if (!TRANSPORT)
        return chatFetch("/page-chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      function sentIt() {
        keep(SENT_FROM_KEY + body.page_url, { at: Date.now() });
      }
      var what = {
        page_url: body.page_url,
        title: body.title || "",
        text: body.text,
        id: body.id,
      };
      if (body.reply_to) what.reply_to = body.reply_to;
      return carried("send", what).then(
        function (out) {
          sentIt();
          return out;
        },
        function (e) {
          if (!e.refused) sentIt();
          throw e;
        }
      );
    }
    function sentFrom(page) {
      return !!kept(SENT_FROM_KEY + page);
    }
    function carried(name, what) {
      return new Promise(function (done, fail) {
        function no(message, refused) {
          var e = new Error(message);
          e.kind = "transport";
          e.refused = !!refused;
          e.detail = message;
          setDot("failed", { why: message });
          fail(e);
        }
        var timer = setTimeout(function () {
          no(
            "no answer in " +
              TRANSPORT_TIMEOUT_MS / 1000 +
              " s" +
              (name === "send"
                ? ", so it may have gone. Sending it again is safe"
                : "")
          );
        }, TRANSPORT_TIMEOUT_MS);
        Promise.resolve()
          .then(function () {
            return TRANSPORT[name](what);
          })
          .then(
            function (out) {
              clearTimeout(timer);
              if (out && out.ok !== false) {
                setDot("answered");
                return done(out);
              }
              no(
                (out && out.error) || "there was no answer",
                out && !out.unknown
              );
            },
            function (err) {
              clearTimeout(timer);
              no(String((err && err.message) || err || "it failed"));
            }
          );
      });
    }
    var URL_RE = /https?:\/\/[^\s<>"']+/;
    var INLINE_RE = new RegExp(
      "`([^`\\n]+)`" +
        "|(!?)\\[([^\\]\\n]*)\\]\\(<?(https?:\\/\\/(?:[^\\s<>\"'()]|\\([^\\s<>\"'()]*\\))+)>?\\)" +
        "|\\*\\*(?=\\S)([^\\n]*?\\S)\\*\\*" +
        "|\\*(?=[^\\s*])([^*\\n]*[^\\s*])\\*(?![\\w*])" +
        "|" +
        URL_RE.source,
      "g"
    );
    function chatNode(tag, into) {
      return into.appendChild(document.createElement(tag));
    }
    function chatText(into, text) {
      if (text) into.appendChild(document.createTextNode(text));
    }
    function chatLink(into, url) {
      try {
        if (!/^https?:$/.test(new URL(url).protocol)) return false;
      } catch (e) {
        return false;
      }
      var a = chatNode("a", into);
      a.href = url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      return a;
    }
    function chatInline(into, text, plain) {
      var re = new RegExp(plain ? URL_RE.source : INLINE_RE.source, "g");
      var at = 0;
      for (var m; (m = re.exec(text)); ) {
        var end = m.index + m[0].length;
        chatText(into, text.slice(at, m.index));
        at = m.index;
        if (!plain && m[1]) {
          chatText(chatNode("code", into), m[1]);
        } else if (!plain && m[4]) {
          var named = chatLink(into, m[4]);
          if (!named) continue;
          if (m[2]) chatText(named, "Picture: " + (m[3] || "open"));
          else if (m[3]) chatInlineNoLinks(named, m[3]);
          else chatText(named, m[4]);
        } else if (!plain && m[5]) {
          chatInline(chatNode("strong", into), m[5]);
        } else if (!plain && m[6]) {
          chatInline(chatNode("em", into), m[6]);
        } else {
          var url = m[0].replace(/[.,;:!?)\]*]+$/, "");
          var a = chatLink(into, url);
          if (!a) continue;
          chatText(a, url);
          end = m.index + url.length;
        }
        at = re.lastIndex = end;
      }
      chatText(into, text.slice(at));
    }
    function chatInlineNoLinks(a, text) {
      var box = document.createElement("span");
      chatInline(box, text);
      [].slice.call(box.querySelectorAll("a")).forEach(function (x) {
        x.replaceWith(document.createTextNode(x.textContent));
      });
      while (box.firstChild) a.appendChild(box.firstChild);
    }
    function chatSetText(el, text, markdown) {
      el.textContent = "";
      if (!markdown) return chatInline(el, text, true);
      var list = null;
      var para = null;
      var code = null;
      text.split("\n").forEach(function (line) {
        if (/^\s*```/.test(line)) {
          code = code ? null : chatNode("pre", el);
          list = para = null;
          return;
        }
        if (code) return chatText(code, (code.firstChild ? "\n" : "") + line);
        if (!line.trim()) return void (para = null);
        var item = /^\s*(?:[-*+]|(\d{1,3})[.)])\s+(.*)$/.exec(line);
        var head = /^#{1,6}\s+(.*?)\s*#*$/.exec(line);
        var quote = /^\s*>\s?(.*)$/.exec(line);
        if (item) {
          var tag = item[1] ? "OL" : "UL";
          if (!list || list.tagName !== tag) {
            list = chatNode(tag, el);
            if (+item[1] > 1) list.start = +item[1];
          }
          para = chatNode("li", list);
          chatInline(para, item[2]);
        } else if (head) {
          list = para = null;
          chatInline(chatNode("strong", chatNode("p", el)), head[1]);
        } else {
          var kind = quote ? "BLOCKQUOTE" : "P";
          var goesOn = para && (para.tagName === kind || para.tagName === "LI");
          if (goesOn) chatText(para, "\n");
          else {
            list = null;
            para = chatNode(kind, el);
          }
          chatInline(para, quote ? quote[1] : line.trim());
        }
      });
    }
    function chatDaysAgo(ts) {
      var t = Date.parse(ts);
      if (!(t > 0)) return "";
      function midnight(d) {
        return new Date(d.getFullYear(), d.getMonth(), d.getDate());
      }
      var days = Math.round(
        (midnight(new Date()) - midnight(new Date(t))) / 86400000
      );
      if (!(days >= 1)) return "";
      return days === 1 ? "1 day ago" : days + " days ago";
    }
    function chatAdd(m, state) {
      var el = m.id ? chatSeen[m.id] : null;
      if (!el) {
        var day = chatDaysAgo(m.ts);
        if (day && day !== chatDayLast) {
          var line = document.createElement("div");
          line.className = "bac-day";
          line.setAttribute("role", "separator");
          line.textContent = day;
          chatLog.appendChild(line);
        }
        if (day) chatDayLast = day;
        el = document.createElement("div");
        el.className = "bac-msg";
        chatLog.appendChild(el);
        if (m.id) chatSeen[m.id] = el;
      }
      chatFill(el, m, state);
      chatLog.scrollTop = chatLog.scrollHeight;
      return el;
    }
    function chatFill(el, m, state) {
      el.setAttribute("data-who", m.who === "larry" ? "larry" : "igor");
      chatSetText(el, String(m.text || ""), m.who === "larry");
      if (state) el.setAttribute("data-state", state);
      else el.removeAttribute("data-state");
      chatMark(el, m.receipt);
    }
    function chatMark(el, receipt) {
      var mark = CHAT_RECEIPT[receipt];
      if (!mark || el.getAttribute("data-who") !== "igor") return;
      if (el.getAttribute("data-state")) return;
      var had = CHAT_RECEIPT_RANK[el.getAttribute("data-receipt")] || 0;
      if (CHAT_RECEIPT_RANK[receipt] <= had) return;
      el.setAttribute("data-receipt", receipt);
      el.setAttribute("data-mark", mark[0]);
      el.title = mark[1];
    }
    var CARD_LINES = 6;
    function chatView(cards) {
      var turned = !cards !== !chatCards;
      chatCards = cards;
      if (turned) {
        chatLog.textContent = "";
        chatSeen = {};
        chatDrawn = {};
        chatDayLast = "";
        chatPanel.toggleAttribute("data-cards", !!cards);
        if (!cards)
          Object.keys(chatRows).forEach(function (id) {
            chatAdd(chatRows[id]);
          });
      }
      chatLabel();
    }
    function chatLabel() {
      var line = chatPanel.querySelector(".baq-about");
      line.hidden = !chatAbout;
      line.firstChild.textContent = chatAbout ? "About: " + chatAbout.title : "";
      chatPanel.querySelector(".bac-head b").textContent = chatCards
        ? "Questions on this page"
        : "Larry · this page";
      chatTa.placeholder = chatAbout
        ? "Ask about this answer"
        : chatCards
          ? "Ask a new question"
          : "Talk to Larry about this page…";
    }
    function chatSetAbout(about) {
      chatAbout = about;
      chatRemember(true);
      chatLabel();
      if (chatCards) chatDrawCards(about && about.id);
      chatTa.focus({ preventScroll: true });
    }
    function chatDiv(into, cls, text) {
      var el = chatNode("div", into);
      el.className = cls;
      chatText(el, text);
      return el;
    }
    function chatButton(into, cls, text, run) {
      var b = chatNode("button", into);
      b.type = "button";
      b.className = cls;
      b.textContent = text;
      b.onclick = run;
      return b;
    }
    function chatCardsNow() {
      var filed = {};
      var cards = chatCards.map(function (c) {
        c.rows.forEach(function (id) {
          filed[id] = true;
        });
        return Object.assign({ mine: [] }, c);
      });
      function file(m, about, state) {
        var card = cards.filter(function (c) {
          return about && c.rows.indexOf(about) >= 0;
        })[0];
        if (!card) {
          var title = m.text.replace(/\s+/g, " ").trim();
          if (title.length > 140) title = title.slice(0, 139) + "…";
          card = { id: m.id, title: title, rows: [], mine: [], isNew: true };
          cards.push(card);
        }
        card.mine.push({ m: m, state: state });
        card.state = "sent";
        card.says = { sending: "Sending…", unsent: "" }[state];
        if (card.says === undefined) card.says = "Sent";
      }
      Object.keys(chatRows).forEach(function (id) {
        var m = chatRows[id];
        if (m.local && !filed[id]) file(m, m.reply_to, "");
      });
      chatUnsent().forEach(function (u) {
        var b = u.body;
        file(
          { id: b.id, who: "igor", text: b.text, unsent: u },
          b.reply_to,
          b.id === chatBusy ? "sending" : "unsent"
        );
      });
      return cards.filter(function (c) {
        return (
          c.mine.length ||
          c.rows.some(function (id) {
            return chatRows[id];
          })
        );
      });
    }
    function chatDrawCards(show) {
      var fresh = !chatLog.firstChild;
      var low =
        chatLog.scrollHeight - chatLog.scrollTop - chatLog.clientHeight < 8;
      var was = chatDrawn;
      chatDrawn = {};
      chatCardsNow().forEach(function (c, i) {
        var on =
          !!chatAbout &&
          (c.id === chatAbout.id || c.rows.indexOf(chatAbout.id) >= 0);
        var sig = JSON.stringify([
          c,
          on,
          !!chatWhole[c.id],
          c.rows.map(function (id) {
            return chatRows[id] ? chatRows[id].receipt || 1 : 0;
          }),
        ]);
        var had = was[c.id];
        delete was[c.id];
        var el = had && had.sig === sig ? had.el : chatCard(c, on);
        if (had && had.el !== el) {
          var focus = had.el.querySelector(":focus");
          had.el.replaceWith(el);
          focus = focus && el.querySelector("." + focus.className.split(" ")[1]);
          if (focus) focus.focus({ preventScroll: true });
        }
        if (chatLog.children[i] !== el)
          chatLog.insertBefore(el, chatLog.children[i] || null);
        chatDrawn[c.id] = { el: el, sig: sig };
        var more = el.querySelector(".baq-more");
        [].forEach.call(el.querySelectorAll(".baq-clip"), function (x) {
          if (x.scrollHeight > x.clientHeight + 1) more.hidden = false;
        });
      });
      Object.keys(was).forEach(function (id) {
        was[id].el.remove();
      });
      var card = show && chatDrawn[show];
      if (card) {
        var a = card.el.getBoundingClientRect();
        var b = chatLog.getBoundingClientRect();
        if (a.top < b.top || a.height > b.height)
          chatLog.scrollTop += a.top - b.top - 12;
        else if (a.bottom > b.bottom)
          chatLog.scrollTop += a.bottom - b.bottom + 12;
      } else if (fresh || low) chatLog.scrollTop = chatLog.scrollHeight;
    }
    function chatCard(c, on) {
      var el = document.createElement("div");
      var whole = !!chatWhole[c.id];
      var answer = chatRows[c.answer];
      var more = (c.more || []).filter(function (x) {
        return chatRows[x.id];
      });
      var left = Math.max(0, more.length - CARD_LINES);
      var first = answer ? answer.text.trim().split(/\n[ \t]*\n/)[0] : "";
      el.className = "baq";
      el.setAttribute("role", "article");
      el.toggleAttribute("data-on", on);
      var title = chatDiv(el, "baq-title", c.title);
      title.setAttribute("role", "heading");
      title.setAttribute("aria-level", "3");
      if (whole) {
        var all = chatDiv(el, "baq-all");
        c.rows.forEach(function (id) {
          var m = chatRows[id];
          if (!m) return;
          m = Object.assign({}, m, { who: m.who === "igor" ? "igor" : "larry" });
          chatFill(chatDiv(all, "bac-msg"), m);
        });
      } else if (answer) {
        chatSetText(chatDiv(el, "baq-answer baq-clip"), first, true);
      } else if (!c.answer && c.state !== "sent") {
        chatDiv(el, "baq-doing", c.doing || "Larry has it");
      }
      var toggle = chatButton(
        el,
        "baq-link baq-more",
        whole ? "Less" : left ? "More, with " + left + " earlier" : "More",
        function () {
          if (whole) delete chatWhole[c.id];
          else chatWhole[c.id] = true;
          chatDrawCards(c.id);
        }
      );
      toggle.setAttribute("aria-expanded", String(whole));
      toggle.hidden = !(
        whole ||
        left ||
        (answer && first !== answer.text.trim())
      );
      var mine = c.isNew ? [] : c.mine;
      if ((!whole && more.length) || mine.length) {
        var then = chatDiv(el, "baq-then");
        var line = function (who, words) {
          var p = chatDiv(then, "baq-clip");
          chatText(
            chatNode("b", p),
            { igor: "You: ", larry: "Larry: " }[who] || "Agent: "
          );
          chatText(p, words);
        };
        if (!whole)
          more.slice(left).forEach(function (x) {
            line(chatRows[x.id].who, x.words);
          });
        mine.forEach(function (x) {
          line("igor", x.m.text);
        });
      }
      if (!whole && answer && c.doing) chatDiv(el, "baq-doing", c.doing);
      c.mine.forEach(function (x) {
        if (x.state === "unsent") chatUnsentRow(el, x.m.unsent);
      });
      var foot = chatDiv(el, "baq-foot");
      var says = chatNode("span", foot);
      says.setAttribute("data-state", c.state);
      says.textContent = c.says;
      if (!c.isNew)
        chatButton(foot, "baq-link baq-ask", "Ask about this", function () {
          chatSetAbout({ id: c.id, title: c.title });
        });
      return el;
    }
    function chatPoll(fromId) {
      if (!LARRY || chatPanel.hidden || !live) return Promise.resolve();
      var t0 = Date.now();
      var hidden = !!document.hidden;
      var asked = CHAT_PAGE;
      return readChat(fromId ? null : chatLastId)
        .then(function (out) {
          if (asked !== CHAT_PAGE) return true;
          chatRecord({
            at: t0,
            ok: true,
            status: 200,
            ms: Date.now() - t0,
            hidden: hidden,
          });
          chatLastOkAt = t0;
          var msgs = out.messages || [];
          if (fromId) {
            var has = msgs.some(function (x) {
              return x.id === fromId;
            });
            if (!has) return true;
            chatLog.textContent = "";
            chatSeen = {};
            chatRows = {};
            chatDayLast = "";
            chatLastId = null;
          }
          chatView(Array.isArray(out.cards) ? out.cards : null);
          msgs.forEach(function (m) {
            if (m.id) keep(UNSENT_KEY + m.id, null);
            if (m.id) chatRows[m.id] = m;
            if (!chatCards) chatAdd(m);
            if (m.id) chatLastId = m.id;
          });
          var receipts = out.receipts || {};
          Object.keys(receipts).forEach(function (id) {
            if (chatRows[id]) chatRows[id].receipt = receipts[id];
            if (chatSeen[id]) chatMark(chatSeen[id], receipts[id]);
          });
          chatDrawUnsent();
          if (!chatBusy)
            chatStatus(
              TRANSPORT && !sentFrom(asked.page_url)
                ? "Nothing has gone to Larry from this page yet. His answers show here after your first Send."
                : ""
            );
          offerConnect(false);
          flushToCockpit();
          return true;
        })
        .catch(function (err) {
          if (asked !== CHAT_PAGE) return true;
          chatLastFail = {
            at: t0,
            ok: false,
            kind: err.kind || "network",
            status: err.status || 0,
            error: err.detail || "",
            ms: Date.now() - t0,
            hidden: hidden,
          };
          chatRecord(chatLastFail);
          chatShowFail(0);
          offerConnect(true);
          setDot("unreachable");
          return false;
        });
    }
    function chatRecord(p) {
      chatPolls.push(p);
      if (chatPolls.length > CHAT_POLL_LOG) chatPolls.shift();
    }
    function chatShowFail(nextMs) {
      var f = chatLastFail;
      if (!f) return;
      chatStatus(
        chatFailLine({
          kind: f.kind,
          status: f.status,
          error: f.error,
          lastOkAt: chatLastOkAt,
          lastTryAt: f.at,
          fails: chatFails,
          nextMs: nextMs,
          cockpit: LARRY,
          hidden: f.hidden,
        }),
        true
      );
    }
    function chatTick() {
      var round = ++chatRound;
      clearTimeout(chatTimer);
      chatTimer = null;
      if (chatPanel.hidden || !live || !LARRY) return Promise.resolve();
      if (document.hidden) {
        chatArm(round);
        return Promise.resolve();
      }
      var guard;
      var tryAt = Date.now();
      var capped = new Promise(function (res) {
        guard = setTimeout(function () {
          res(false);
        }, CHAT_POLL_GUARD_MS);
      });
      return Promise.race([chatPoll(), capped]).then(function (ok) {
        clearTimeout(guard);
        if (round !== chatRound) return;
        var wasFailing = chatFails > 0;
        if (ok === false) {
          if (!chatLastFail || chatLastFail.at < tryAt) {
            chatLastFail = {
              at: tryAt,
              ok: false,
              kind: "timeout",
              status: 0,
              error:
                "no answer in " +
                CHAT_POLL_GUARD_MS / 1000 +
                " s, request hung",
              ms: CHAT_POLL_GUARD_MS,
              hidden: !!document.hidden,
            };
            chatRecord(chatLastFail);
          }
          chatFails++;
          chatShowFail(
            chatPollDelay(chatFails, CHAT_POLL_MS, CHAT_POLL_MAX_MS)
          );
        } else {
          chatFails = 0;
          if (wasFailing) refreshLarry();
        }
        chatArm(round);
      });
    }
    function chatArm(round) {
      if (round !== chatRound || chatPanel.hidden || !live) return;
      chatTimer = setTimeout(
        chatTick,
        chatPollDelay(chatFails, CHAT_POLL_MS, CHAT_POLL_MAX_MS)
      );
    }
    function chatResume() {
      if (chatPanel.hidden || !live || !LARRY) return;
      if (document.hidden) return;
      chatTick();
    }
    on(document, "visibilitychange", chatResume);
    on(window, "pageshow", function (e) {
      if (e.persisted) chatResume();
    });
    on(window, "online", chatResume);
    function chatOpen() {
      if (!LARRY && !SAME_HOST && OWNER) {
        var origin = cockpitOrigin(
          window.prompt(
            "Cockpit address for the chat (https://…), saved in this browser.",
            DEFAULT_COCKPIT
          )
        );
        if (origin) {
          useCockpit(origin);
        }
      }
      followPage();
      chatPanel.hidden = false;
      chatDrawUnsent();
      chatSendBtn.disabled = !LARRY;
      if (!LARRY) {
        offerConnect(true);
        chatStatus(
          OWNER
            ? "No Cockpit address, so the chat is off. Open it again to set one."
            : "Larry isn't connected in this browser. Write here, then Copy and send it to Igor."
        );
        chatTa.focus();
        return Promise.resolve();
      }
      chatTa.focus();
      chatFails = 0;
      return chatTick();
    }
    function chatClose() {
      chatRemember();
      chatPanel.hidden = true;
      chatDrawUnsent();
      chatRound++;
      clearTimeout(chatTimer);
      chatTimer = null;
    }
    var chatPrev = "";
    var chatEnterAt = null;
    var chatDraft = "";
    var chatWas = null;
    function chatDraftKey(what) {
      return DRAFT_KEY + what + "|" + CHAT_PAGE.page_url;
    }
    function chatRemember(anyway) {
      var text = chatTa.value;
      if (THREAD || (text === chatDraft && !anyway)) return;
      chatDraft = text;
      var draft = text.trim()
        ? { text: text, was: chatWas, about: chatAbout || undefined }
        : null;
      if (!keep(chatDraftKey("chat"), draft)) chatStatus(NO_ROOM);
    }
    function chatRestore() {
      if (THREAD) return;
      var draft = kept(chatDraftKey("chat")) || { text: "" };
      chatTa.value = chatPrev = chatDraft = draft.text;
      chatWas = draft.was || null;
      chatAbout = draft.about || null;
      chatLabel();
      var said = !talk && !talkPending && kept(chatDraftKey("talk"));
      if (said) {
        chatPutBack(said.text);
        keep(chatDraftKey("talk"), null);
      }
      chatDrawUnsent();
    }
    function chatPutBack(text) {
      var there = chatTa.value.trim();
      chatTa.value = chatPrev = (there ? there + "\n\n" : "") + text;
      chatRemember();
    }
    function chatUnsent() {
      return keptUnder(UNSENT_KEY)
        .filter(function (m) {
          return m.body && m.body.page_url === CHAT_PAGE.page_url;
        })
        .sort(function (a, b) {
          return a.at - b.at;
        });
    }
    function chatDrawUnsent() {
      if (THREAD) return;
      var list = chatUnsent();
      if (chatCards) chatDrawCards();
      else
        list.forEach(function (m) {
          var id = m.body.id;
          var state = id === chatBusy ? "sending" : "unsent";
          if (chatSeen[id] && chatSeen[id].getAttribute("data-state") === state)
            return;
          var el = chatAdd({ id: id, who: "igor", text: m.body.text }, state);
          if (state === "sending") return;
          chatUnsentRow(el, m);
          chatLog.scrollTop = chatLog.scrollHeight;
        });
      var state = !chatPanel.hidden
        ? ""
        : list.length
          ? " · not sent"
          : chatTa.value.trim()
            ? " · draft"
            : "";
      setWords(
        byId("blog-annot-chat-toggle"),
        folded && !chatPanel.hidden ? "Close chat" : "Chat" + state,
        !!state
      );
      chatLeft = folded ? list.length : 0;
      paintMore();
    }
    function chatUnsentRow(into, m) {
      var row = chatDiv(into, "bac-unsent", "Not sent");
      chatButton(row, "", "Retry", function () {
        chatPost(m);
      });
      chatButton(row, "", "Edit", function () {
        chatEdit(m);
      });
    }
    function chatEdit(m) {
      if (chatBusy === m.body.id) return;
      chatWas = { text: m.body.text, id: m.body.id };
      chatAbout = m.about || null;
      chatPutBack(m.body.text);
      chatLabel();
      keep(m.key, null);
      if (chatCards) chatDrawCards();
      var el = chatSeen[m.body.id];
      delete chatSeen[m.body.id];
      if (el) el.remove();
      chatTa.focus();
    }
    function chatSend() {
      if (!LARRY || waitsForWords(chatTa, chatSend)) return Promise.resolve();
      var text = chatTa.value.trim();
      var waiting = chatUnsent()[0];
      if (chatBusy) {
        if (text)
          chatStatus("Still sending the last one. This one is kept in the box.");
        return Promise.resolve();
      }
      if (!text) return waiting ? chatPost(waiting) : Promise.resolve();
      var id =
        chatWas && chatWas.text === text
          ? chatWas.id
          : "pc-" +
            Date.now().toString(36) +
            Math.random().toString(36).slice(2, 10);
      if (TRANSPORT && ORIGIN + permalink() === CHAT_PAGE.page_url)
        CHAT_PAGE.title = title();
      var body = { id: id, text: text, page_url: CHAT_PAGE.page_url };
      if (CHAT_PAGE.permalink) body.permalink = CHAT_PAGE.permalink;
      if (CHAT_PAGE.title) body.title = CHAT_PAGE.title;
      if (ALIASES.length) body.aliases = ALIASES;
      if (CHAT_PAGE.source_repo) body.source_repo = CHAT_PAGE.source_repo;
      if (CHAT_PAGE.source_repo && CHAT_PAGE.source_path)
        body.source_path = CHAT_PAGE.source_path;
      if (chatAbout) body.reply_to = chatAbout.id;
      var m = { key: UNSENT_KEY + id, at: Date.now(), body: body };
      if (chatAbout) m.about = chatAbout;
      keep(m.key, m);
      chatWas = chatAbout = null;
      chatTa.value = chatPrev = "";
      chatRemember();
      chatLabel();
      return chatPost(m);
    }
    function chatPost(m) {
      if (chatBusy || !LARRY) return Promise.resolve();
      var id = m.body.id;
      var page = CHAT_PAGE;
      var fresh = chatLastId === null;
      chatBusy = id;
      chatSendBtn.disabled = true;
      chatDrawUnsent();
      if (chatCards) chatDrawCards(m.body.reply_to || id);
      return postChat(m.body)
        .then(
          function (out) {
            keep(m.key, null);
            chatBusy = "";
            if (page !== CHAT_PAGE) return;
            var sent = (out && out.messages && out.messages[0]) || {};
            var row = {
              id: id,
              who: "igor",
              text: m.body.text,
              receipt: sent.receipt,
              reply_to: m.body.reply_to,
              local: true,
            };
            if (!chatRows[id]) chatRows[id] = row;
            if (!chatCards) chatAdd(row);
            chatStatus("");
            if (fresh) return chatPoll(id);
          },
          function (err) {
            chatBusy = "";
            if (page !== CHAT_PAGE || !kept(m.key)) return;
            chatStatus(
              "Not sent (" +
                (err.message || err) +
                "). It is kept above: Retry, or Edit to change or copy it."
            );
            offerConnect(true);
          }
        )
        .then(function () {
          chatDrawUnsent();
          chatSendBtn.disabled = !LARRY;
        });
    }
    if (!THREAD)
      byId("blog-annot-chat-toggle").onclick = function () {
        if (chatPanel.hidden) chatOpen();
        else chatClose();
      };
    chatPanel.querySelector("#blog-annot-chat-close").onclick = chatClose;
    chatSendBtn.onclick = chatSend;
    chatPanel.querySelector(".baq-about button").onclick = function () {
      chatSetAbout(null);
    };
    chatPanel.querySelector("#blog-annot-chat-connect").onclick = connectOpen;
    chatPanel.querySelector("#blog-annot-chat-copy").onclick = function () {
      var text = chatTa.value.trim();
      if (!text) return;
      copyText("About " + CHAT_PAGE.page_url + "\n\n" + text).then(
        function () {
          chatStatus("Copied with the page link. Paste it to Igor.");
        },
        function () {
          chatStatus("Copy failed. Select the text by hand.");
        }
      );
    };
    chatTa.addEventListener("keydown", function (e) {
      if (e.key === "Escape" || e.key === "Esc") {
        chatClose();
        return;
      }
      if (
        (e.key === "Enter" || e.keyCode === 13) &&
        !e.shiftKey &&
        !e.isComposing
      ) {
        e.preventDefault();
        chatSend();
      }
    });
    chatTa.addEventListener("input", function () {
      var next = chatTa.value;
      var atEnd =
        chatTa.selectionStart === next.length &&
        chatTa.selectionEnd === next.length;
      var step = noteEnterStep(chatPrev, next, atEnd, chatEnterAt, Date.now());
      chatPrev = next;
      chatEnterAt = step.lastAt;
      chatRemember();
      if (step.save && !TRANSPORT) chatSend();
    });
    var stopCapture = stop;
    stop = function () {
      stopCapture();
      chatClose();
    };
    api.chat = {
      open: chatOpen,
      close: chatClose,
      send: chatSend,
      poll: chatPoll,
      tick: chatTick,
    };
    var talkBtn = byId("blog-annot-talk");
    var talk = null;
    var talkPending = null;
    var talkOut = [];
    var TALK_KEPT =
      "Listening. One before this wasn't sent. It is kept, and comes back after this one.";
    var talkSending = false;
    var talkSure = 0;
    var talkTick = null;
    var TALK_OK = OWN_WAY
      ? !!TALK
      : !!(
          window.MediaRecorder &&
          navigator.mediaDevices &&
          navigator.mediaDevices.getUserMedia
        );
    var talkBox = document.createElement("div");
    talkBox.id = "blog-annot-talkbox";
    talkBox.setAttribute("role", "dialog");
    talkBox.setAttribute("aria-label", "Talk to Larry about this page");
    talkBox.hidden = true;
    talkBox.innerHTML =
      '<div class="bat-bar">' +
      icon("mic") +
      '<span class="bat-level" aria-hidden="true"><i></i></span>' +
      '<span class="bat-clock">0:00</span>' +
      iconButton(
        'class="bat-stop ba-ico" title="Stop, and look at the words first"',
        "stop",
        "Stop"
      ) +
      "</div>" +
      '<div class="bat-said" role="status"></div>' +
      '<textarea id="blog-annot-talk-text" data-no-mic aria-label="Your words" ' +
      'placeholder="Your words show up here as you speak"></textarea>' +
      '<div class="bat-row">' +
      iconButton('class="bat-discard ba-ico" title="Discard"', "trash", "Discard") +
      iconButton('class="bat-send ba-ico" title="Stop and send"', "send", "Stop and send") +
      iconButton('class="bat-next ba-ico" title="Send + next"', "send", "Send + next") +
      "</div>";
    talkBox.querySelector(".bat-next .ba-svg").insertAdjacentHTML("afterend", icon("again"));
    nameOnHold(talkBox);
    if (talkBtn) put(talkBox);
    var talkTa = talkBox.querySelector("textarea");
    function talkPart(name) {
      return talkBox.querySelector(".bat-" + name);
    }
    function talkSay(text) {
      var el = talkPart("said");
      if (el.textContent !== text) el.textContent = text;
    }
    function talkPaint() {
      var rec = !!(talk && talk.rec);
      var it = rec ? talk : talkPending;
      talkBox.hidden = !it;
      if (!it) return;
      if (rec) talkBox.setAttribute("data-rec", "");
      else talkBox.removeAttribute("data-rec");
      talkPart("bar").hidden = !rec;
      var coming = rec && it.coming;
      talkTa.hidden = !it.live && !coming;
      talkPart("stop").hidden = !rec || (!it.live && !coming && !TALK);
      talkPart("stop").disabled = talkSending;
      var sure = Date.now() < talkSure;
      setWords(talkPart("discard"), sure ? "Really discard?" : "Discard", sure);
      talkPart("discard").disabled = talkSending;
      talkTa.readOnly = talkSending || coming;
      setWords(talkPart("send"), rec ? "Stop and send" : "Send", !rec);
      talkPart("send").title = rec ? "Stop and send" : "Send";
      talkPart("send").disabled = talkPart("next").disabled =
        talkSending || (!rec && it.live && it.whole && it.heard && !talkTa.value.trim());
    }
    var talkTold = "";
    function talkRender(state, label, why) {
      if (!talkBtn) return;
      talkBtn.hidden = !TALK_OK || !LARRY;
      state =
        state ||
        (talk
          ? "rec"
          : talkPending
            ? talkPending.failed
              ? "retry"
              : "draft"
            : "idle");
      talkBtn.setAttribute("data-state", state);
      talkBtn.setAttribute("aria-pressed", state === "rec" ? "true" : "false");
      talkBtn.disabled = state === "sending";
      var words =
        label ||
        {
          idle: "Talk",
          rec: "■ Stop",
          draft: "Send talk",
          retry: "↻ Retry talk",
          sending: "Sending…",
        }[state];
      setWords(talkBtn, words, words !== "Talk");
      talkPaint();
      if (!folded) return;
      paintMore();
      var tell = words === "Talk" || !talkBox.hidden ? "" : why || words;
      if (tell === talkTold) return;
      if (tell || report === talkTold) sendLabel(tell);
      talkTold = tell;
    }
    function talkMime() {
      var kinds = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];
      for (var i = 0; i < kinds.length; i++) {
        if (
          !MediaRecorder.isTypeSupported ||
          MediaRecorder.isTypeSupported(kinds[i])
        )
          return kinds[i];
      }
      return "";
    }
    function talkPoint(e, kind) {
      if (!talk || !talk.trace) return;
      if (kind === "cancel") {
        talk.x = talk.y = null;
        return;
      }
      var t = e.timeStamp || performance.now();
      if (e.clientX !== undefined) {
        talk.x = e.clientX;
        talk.y = e.clientY;
      }
      var el = e.target;
      if (kind === "scroll") {
        if (talk.x === null || !document.elementFromPoint) return;
        if (el && el.closest && el.closest(TALK_CHROME)) return;
        el = document.elementFromPoint(talk.x, talk.y);
      }
      var p = e.pointerType || talk.p || "";
      talk.p = p;
      if (kind === "move" && p === "pen" && !e.buttons) kind = "hover";
      var s = talk.trace.add(
        kind,
        p,
        talk.x,
        talk.y,
        t,
        el,
        talkWordAt(talk.x, talk.y, el)
      );
      if (s) talkOutline(talk.trace.elementOf(s.i));
      if (kind === "up" && p === "touch") talk.x = talk.y = null;
    }
    var talkLit = null;
    function talkOutline(el) {
      if (el === talkLit) return;
      if (talkLit) talkLit.classList.remove("blog-annot-pointing");
      talkLit = el || null;
      if (talkLit) talkLit.classList.add("blog-annot-pointing");
    }
    var TALK_EVENTS = {
      pointermove: "move",
      pointerdown: "down",
      pointerup: "up",
      pointercancel: "cancel",
    };
    var talkHandlers = {};
    Object.keys(TALK_EVENTS).forEach(function (type) {
      talkHandlers[type] = function (e) {
        talkPoint(e, TALK_EVENTS[type]);
      };
    });
    talkHandlers.scroll = function (e) {
      talkPoint(e, "scroll");
    };
    function talkListen(on) {
      Object.keys(talkHandlers).forEach(function (type) {
        var target = type === "scroll" ? window : document;
        if (on)
          target.addEventListener(type, talkHandlers[type], {
            capture: true,
            passive: true,
          });
        else target.removeEventListener(type, talkHandlers[type], true);
      });
    }
    var talkScript = null;
    function talkWords(ctx) {
      function client() {
        return window.TextBox && window.TextBox.dictate ? window.TextBox : null;
      }
      if (!ctx) return Promise.resolve(null);
      var ours = SAME_HOST || LARRY === DEFAULT_COCKPIT;
      if (!window.TextBox && !ours) return Promise.resolve(null);
      if (!talkScript && !window.TextBox)
        talkScript = new Promise(function (done) {
          var el = document.createElement("script");
          el.crossOrigin = "anonymous";
          el.onload = function () {
            done(client());
          };
          el.onerror = function () {
            talkScript = null;
            el.remove();
            done(null);
          };
          el.src = LARRY + "/assets/textbox.js";
          document.head.appendChild(el);
        });
      return Promise.resolve(window.TextBox ? client() : talkScript)
        .then(function (box) {
          return (
            box &&
            box.prepare(ctx).then(function () {
              return box;
            })
          );
        })
        .catch(function () {
          return null;
        });
    }
    function talkMeter(mine) {
      var an;
      var buf;
      if (!TALK)
        try {
          an = mine.ctx.createAnalyser();
          an.fftSize = 1024;
          mine.ctx.createMediaStreamSource(mine.stream).connect(an);
          buf = new Float32Array(an.fftSize);
        } catch (e) {
          return;
        }
      else if (!mine.rec.level) return;
      function loudness() {
        if (TALK) return mine.rec.level();
        an.getFloatTimeDomainData(buf);
        var sum = 0;
        for (var i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        return Math.sqrt(sum / buf.length);
      }
      var bar = talkPart("level").firstChild;
      var since = Date.now();
      mine.meter = setInterval(function () {
        var v = loudness();
        if (v === null) return;
        bar.style.width = Math.round(Math.min(1, v * TALK_GAIN) * 100) + "%";
        if (v > 0.003) mine.sound = true;
        else if (
          !mine.sound &&
          !mine.quiet &&
          (TALK || mine.ctx.state === "running") &&
          Date.now() - since > TALK_QUIET_MS
        ) {
          mine.quiet = true;
          talkSay("No sound yet. Is the microphone muted?");
        }
        if (mine.sound && mine.quiet) {
          mine.quiet = false;
          talkSay(mine.said);
        }
      }, 80);
    }
    function talkLine(mine) {
      try {
        var from = mine.ctx.createMediaStreamSource(mine.stream);
        var mic = mine.ctx.createGain();
        var line = mine.ctx.createDelay(TALK_BEHIND_MS / 1000);
        var to = mine.ctx.createMediaStreamDestination();
        from.connect(mic);
        mic.connect(line);
        line.connect(to);
        return {
          stream: to.stream,
          behind: function (ms) {
            line.delayTime.value = ms / 1000;
          },
          end: function () {
            mic.gain.value = 0;
          },
          close: function () {
            from.disconnect();
            line.disconnect();
          },
        };
      } catch (e) {
        return null;
      }
    }
    function talkDictate(mine, words) {
      function say(text) {
        mine.said = text;
        if (!mine.quiet) talkSay(text);
      }
      function noWords() {
        mine.live = false;
        say(
          "Recording. The words can't show up live here; they are written from the recording when you send it."
        );
        talkPaint();
      }
      var over;
      mine.wordsDone = new Promise(function (done) {
        over = done;
      });
      mine.coming = true;
      var began = performance.now();
      var line = mine.ctx && talkLine(mine);
      mine.stopWords = function () {
        if (line) line.close();
        over();
      };
      var atOnce = true;
      setTimeout(function () {
        atOnce = false;
      }, 0);
      setTimeout(function () {
        if (mine.coming && !mine.stopping)
          say("Recording. The live words are late; the recording has all you say.");
      }, TALK_BEHIND_MS);
      say(
        talkOut.some(function (o) {
          return o.failed;
        })
          ? TALK_KEPT
          : "Listening. Point at things as you talk."
      );
      words.then(function (box) {
        var behind = performance.now() - began + TALK_LEAD_MS;
        var late = !atOnce && !!line && behind <= TALK_BEHIND_MS;
        if (mine.stopping) return;
        mine.coming = false;
        if (line && !(box && late)) line.close();
        if (!box) {
          noWords();
          return over();
        }
        if (late) line.behind(behind);
        mine.missed = !atOnce && !late;
        mine.live = true;
        talkPaint();
        if (mine.missed)
          say("Listening. What you said until now is only in the recording.");
        var on = box.dictate(talkTa, {
          stream: late ? line.stream : mine.stream,
          ctx: mine.ctx,
          client: "Page talk",
          done: function (end) {
            mine.whole = !!end.whole && !!mine.stopping && !mine.missed;
            mine.heard = !!talkTa.value.trim();
            if (!mine.whole && !mine.heard) mine.live = false;
            if (!mine.stopping) {
              if (!mine.live) noWords();
              else
                say(
                  "The live words stopped. Still recording, and the recording has all of it."
                );
            }
            if (late) line.close();
            talkPaint();
            over();
          },
        });
        if (!on) {
          if (late) line.close();
          noWords();
          return over();
        }
        function stop() {
          if (box.dictating && box.dictating(talkTa)) box.stop();
        }
        mine.stopWords = function () {
          if (!late) return stop();
          line.end();
          setTimeout(stop, behind);
        };
      });
    }
    function talkKey(it) {
      return DRAFT_KEY + "talk|" + (it.page || it.body).page_url;
    }
    function talkRemember() {
      var it = talk && talk.rec ? talk : talkPending;
      if (!it) return;
      var text = talkTa.value.trim();
      keep(talkKey(it), text ? { text: text } : null);
    }
    function talkMicOff(stream) {
      if (TALK) return stream.close();
      stream.getTracks().forEach(function (tr) {
        tr.stop();
      });
    }
    function talkStart(last) {
      if (talk || talkPending || !LARRY || !TALK_OK) return Promise.resolve();
      followPage();
      talk = { starting: true };
      talkRender("sending", "Mic…");
      var ctx = last ? last.ctx : null;
      try {
        if (!last && !TALK)
          ctx = new (window.AudioContext || window.webkitAudioContext)();
        if (ctx && ctx.state === "suspended") ctx.resume();
      } catch (e) {
      }
      var words = talkWords(ctx);
      return Promise.resolve(
        TALK
          ? Promise.resolve().then(function () {
              return TALK.open();
            })
          : last
            ? last.stream
            : navigator.mediaDevices.getUserMedia({ audio: true })
      ).then(
        function (stream) {
          if (!live || !talk || !talk.starting) {
            talkMicOff(stream);
            if (ctx) ctx.close();
            talk = null;
            talkRender();
            return;
          }
          var mime = TALK ? "" : talkMime();
          var rec = TALK
            ? stream
            : mime
              ? new MediaRecorder(stream, { mimeType: mime })
              : new MediaRecorder(stream);
          talk = {
            rec: rec,
            stream: stream,
            ctx: ctx,
            mime: rec.mimeType || mime || "audio/webm",
            chunks: [],
            trace: pointTrace(),
            t0: performance.now(),
            x: null,
            y: null,
            p: "",
            coming: false,
            live: false,
            whole: false,
            missed: false,
            send: false,
            next: false,
            page: CHAT_PAGE,
          };
          var mine = talk;
          on(window, "beforeunload", askToStay);
          rec.ondataavailable = function (e) {
            if (e.data && e.data.size) mine.chunks.push(e.data);
          };
          rec.onstart = function (e) {
            mine.t0 = (e && e.timeStamp) || performance.now();
            mine.started = Date.now();
          };
          rec.onstop = function () {
            talkFinish(mine);
          };
          talkListen(true);
          rec.start(1000);
          mine.timer = setTimeout(talkStop, TALK_MAX_MS);
          talkTa.value = "";
          talkPart("clock").textContent = "0:00";
          talkDictate(mine, words);
          talkMeter(mine);
          talkRender("rec");
          talkTick = setInterval(function () {
            if (!mine.started) return;
            var s = Math.floor((Date.now() - mine.started) / 1000);
            var clock =
              Math.floor(s / 60) + ":" + ("0" + (s % 60)).slice(-2);
            talkPart("clock").textContent = clock;
            talkRender("rec", "■ Stop " + clock);
          }, 1000);
        },
        function (err) {
          if (ctx) ctx.close();
          talk = null;
          talkBtn.title = "Mic not available: " + ((err && err.message) || err);
          talkRender("idle", "No mic", talkBtn.title);
          setTimeout(function () {
            talkRender();
          }, 3000);
        }
      );
    }
    function talkNext() {
      if (talk) {
        talk.next = true;
        return talkStop();
      }
      if (!talkPending) return;
      talkHandOver();
      talkStart();
    }
    function talkStop(send) {
      if (!talk) return;
      if (talk.starting) {
        talk.starting = false;
        return;
      }
      if (send === true) talk.send = true;
      if (talk.rec.state !== "inactive") talk.rec.stop();
    }
    function talkCancel() {
      if (!talk) return;
      talk.cancelled = true;
      talkStop();
    }
    function talkDiscard() {
      if (Date.now() >= talkSure) {
        talkSure = Date.now() + 4000;
        setTimeout(talkPaint, 4050);
        return talkPaint();
      }
      talkSure = 0;
      if (talk && talk.rec) keep(talkKey(talk), null);
      if (talkPending) keep(talkKey(talkPending), null);
      if (talk) {
        talk.dropped = true;
        talkStop();
      }
      talkPending = null;
      talkRender();
      talkComeBack();
    }
    function talkFinish(mine) {
      mine.stopping = true;
      talkListen(false);
      talkOutline(null);
      clearTimeout(mine.timer);
      clearInterval(talkTick);
      clearInterval(mine.meter);
      mine.stopWords();
      function micOff() {
        talkMicOff(mine.stream);
      }
      if (!mine.next || TALK) micOff();
      var length = Math.round(mine.started ? Date.now() - mine.started : 0);
      if (!mine.dropped && mine.chunks.length) {
        talkSending = true;
        talkSay("Getting your last words…");
        talkRender("sending");
      }
      return Promise.all([
        blobBase64(new Blob(mine.chunks, { type: mine.mime })),
        mine.wordsDone,
      ]).then(function (got) {
        var next = mine.next && !mine.cancelled && !mine.dropped && mine.chunks.length;
        if (!next) {
          if (mine.next && !TALK) micOff();
          if (mine.ctx) mine.ctx.close();
        }
        talkSending = false;
        talk = null;
        if (mine.dropped || !mine.chunks.length) {
          talkRender();
          return talkComeBack();
        }
        mine.trace.samples.forEach(function (s) {
          s.t = Math.max(0, Math.round(s.t - mine.t0));
        });
        var body = {
          id:
            "pt-" +
            Date.now().toString(36) +
            Math.random().toString(36).slice(2, 10),
          page_url: mine.page.page_url,
          mime: mine.mime,
          duration_ms: length,
          targets: mine.trace.targets,
          trace: mine.trace.samples,
          audio: got[0],
        };
        if (mine.page.permalink) body.permalink = mine.page.permalink;
        if (mine.page.title) body.title = mine.page.title;
        if (ALIASES.length) body.aliases = ALIASES;
        if (mine.page.source_repo) body.source_repo = mine.page.source_repo;
        if (mine.page.source_repo && mine.page.source_path)
          body.source_path = mine.page.source_path;
        talkPending = {
          body: body,
          live: mine.live,
          whole: mine.whole,
          heard: mine.heard,
        };
        if (next) {
          talkHandOver();
          return talkStart(mine);
        }
        var toldNone = !mine.live && !mine.coming && !mine.missed && !TALK;
        if (!mine.cancelled && (mine.send || toldNone)) return talkSend();
        talkSay(
          !mine.live
            ? "Recorded, not sent."
            : !mine.whole
              ? "Some of what you said isn't here. The recording has all of it, and goes with this."
              : mine.heard
                ? "Fix anything, then Send."
                : "No words heard. Send the recording anyway?"
        );
        talkRender();
      });
    }
    function blobBase64(blob) {
      return new Promise(function (resolve, reject) {
        var r = new FileReader();
        r.onload = function () {
          resolve(String(r.result).replace(/^data:[^,]*,/, ""));
        };
        r.onerror = function () {
          reject(r.error);
        };
        r.readAsDataURL(blob);
      });
    }
    function talkPost(it, text) {
      var body = it.body;
      delete body.text;
      delete body.text_whole;
      if (text) {
        body.text = text;
        if (!it.whole) body.text_whole = false;
      }
      if (TALK) return talkHand(body);
      var init = {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      };
      if (window.AbortSignal && AbortSignal.timeout)
        init.signal = AbortSignal.timeout(TALK_TIMEOUT_MS);
      return fetch(LARRY + "/point-review", init).then(function (res) {
        return res.json().then(
          function (j) {
            if (!res.ok) throw new Error((j && j.error) || res.status);
            return j;
          },
          function () {
            throw new Error("Cockpit returned " + res.status);
          }
        );
      });
    }
    function talkHand(body) {
      var timer;
      return Promise.race([
        Promise.resolve()
          .then(function () {
            return TALK.send(body);
          })
          .then(function (out) {
            if (!out || out.ok === false)
              throw new Error((out && out.error) || "there was no answer");
            keep(SENT_FROM_KEY + body.page_url, { at: Date.now() });
            return out;
          }),
        new Promise(function (_, fail) {
          timer = setTimeout(function () {
            fail(new Error("no answer in " + TALK_TIMEOUT_MS / 1000 + " s"));
          }, TALK_TIMEOUT_MS);
        }),
      ]).finally(function () {
        clearTimeout(timer);
      });
    }
    function talkWhy(err) {
      return "Not sent (" + ((err && err.message) || err) + ").";
    }
    function talkHandOver() {
      var it = talkPending;
      it.words = it.live ? talkTa.value.trim() : "";
      it.failed = false;
      talkPending = null;
      talkOut.push(it);
      keep(talkKey(it), null);
      talkPost(it, it.words).then(
        function () {
          talkOut.splice(talkOut.indexOf(it), 1);
          if (!chatPanel.hidden) chatPoll();
        },
        function (err) {
          it.failed = true;
          it.why = talkWhy(err);
          talkComeBack();
          if (talk && talk.rec && !talk.stopping) {
            talk.said = TALK_KEPT;
            if (!talk.quiet) talkSay(TALK_KEPT);
          }
          offerConnect(true);
        }
      );
    }
    function talkComeBack() {
      if (talk || talkPending) return;
      var it = talkOut.filter(function (o) {
        return o.failed;
      })[0];
      if (!it) return;
      talkOut.splice(talkOut.indexOf(it), 1);
      talkPending = it;
      talkTa.value = it.words;
      talkRemember();
      talkSay(it.why + " It is kept here: press Send to try again.");
      talkRender("retry");
    }
    function talkSend() {
      var it = talkPending;
      var text = it.live ? talkTa.value.trim() : "";
      talkSending = true;
      talkSay("Sending…");
      talkRender("sending");
      return talkPost(it, text)
        .then(function (j) {
          talkSending = false;
          talkPending = null;
          keep(talkKey(it), null);
          var old = text && !j.text_used;
          talkBtn.title = old
            ? "Larry got the recording, not your edits"
            : TALK_TITLE;
          talkRender("idle", old ? "✓ Sent, without edits" : "✓ Sent");
          talkComeBack();
          setTimeout(
            function () {
              if (!talk && !talkPending) talkRender();
            },
            old ? 6000 : 2000
          );
          if (!chatPanel.hidden) chatPoll();
        })
        .catch(function (err) {
          talkSending = false;
          it.failed = true;
          var why = talkWhy(err);
          talkBtn.title = why + " Click to retry.";
          talkSay(why + " It is kept here: press Send to try again.");
          talkRender("retry");
          offerConnect(true);
        });
    }
    if (talkBtn) {
      talkBtn.onclick = function () {
        if (talk) return talkStop();
        if (talkPending) return talkSend();
        return talkStart();
      };
      talkPart("stop").onclick = function () {
        talkStop();
      };
      talkPart("send").onclick = function () {
        if (talk) return talkStop(true);
        if (talkPending) return talkSend();
      };
      talkPart("next").onclick = talkNext;
      talkPart("discard").onclick = talkDiscard;
      talkTa.addEventListener("input", function () {
        if (!talk || !talk.dropped) talkRemember();
        if (!talk) talkPaint();
      });
      talkRender();
    }
    chatRestore();
    var stopChat = stop;
    stop = function () {
      stopChat();
      talkCancel();
    };
    api.talk = {
      start: function () {
        return talkStart();
      },
      stop: talkStop,
      render: talkRender,
      state: function () {
        return talk;
      },
    };
    function readPrCache() {
      try {
        var c = JSON.parse(sessionStorage.getItem(PR_CACHE_KEY) || "null");
        if (c && Array.isArray(c.prs) && Date.now() - c.at < PR_CACHE_MS)
          return c.prs;
      } catch (e) {
      }
      return null;
    }
    function writePrCache(prs) {
      try {
        sessionStorage.setItem(
          PR_CACHE_KEY,
          JSON.stringify({ at: Date.now(), prs: prs })
        );
      } catch (e) {
      }
    }
    function githubJson(url) {
      return fetch(url, {
        headers: { Accept: "application/vnd.github+json" },
      }).then(function (res) {
        if (!res.ok) throw new Error("GitHub returned " + res.status);
        return res.json();
      });
    }
    var prsInFlight = null;
    function loadOpenPrs() {
      var cached = readPrCache();
      if (cached) return Promise.resolve(cached);
      if (prsInFlight) return prsInFlight;
      prsInFlight = githubJson(REPO_API + "/pulls?state=open&per_page=100")
        .then(function (pulls) {
          return Promise.all(
            pulls.map(function (p) {
              return githubJson(
                REPO_API + "/pulls/" + p.number + "/files?per_page=100"
              ).then(function (files) {
                return {
                  number: p.number,
                  title: p.title || "",
                  url: p.html_url || "",
                  files: files.map(function (f) {
                    return f.filename;
                  }),
                };
              });
            })
          );
        })
        .then(function (prs) {
          writePrCache(prs);
          return prs;
        });
      prsInFlight.then(
        function () {
          prsInFlight = null;
        },
        function () {
          prsInFlight = null;
        }
      );
      return prsInFlight;
    }
    function showOpenPrs(prs) {
      var el = byId("blog-annot-prs");
      if (!el) return;
      var mine = prsTouchingPath(prs, SRC.path);
      if (!mine.length) {
        el.hidden = true;
        el.innerHTML = "";
        return;
      }
      var links = mine.map(function (pr) {
        var n = Number(pr.number);
        var href = /^https:\/\/github\.com\//.test(pr.url)
          ? pr.url
          : "https://github.com/idvorkin/idvorkin.github.io/pull/" + n;
        return (
          '<a href="' +
          escapeHtml(href) +
          '" target="_blank" rel="noopener" title="' +
          escapeHtml(pr.title) +
          '">#' +
          n +
          "</a>"
        );
      });
      el.innerHTML =
        icon("pr") +
        "<span>This page has " +
        mine.length +
        " open PR" +
        (mine.length === 1 ? "" : "s") +
        ": " +
        links.join(" ") +
        "</span>";
      el.hidden = false;
    }
    function refreshOpenPrs() {
      if (!ON_BLOG || !OWNER) return Promise.resolve();
      return loadOpenPrs().then(showOpenPrs, function () {
        writePrCache([]);
      });
    }
    api.refreshOpenPrs = refreshOpenPrs;
    refreshOpenPrs();
    function payloadJson(list) {
      return JSON.stringify(
        {
          permalink: permalink(),
          origin: ORIGIN,
          title: title(),
          url: ORIGIN + window.location.pathname,
          created: new Date().toISOString(),
          source_repo: ON_BLOG ? undefined : SRC.repo,
          source_path: ON_BLOG ? undefined : SRC.path,
          version: pageVersion(),
          annotations: list.map(withId),
        },
        null,
        2
      );
    }
    function getToken() {
      var t;
      try {
        t = store().getItem(TOKEN_KEY);
      } catch (e) {
        t = null;
      }
      if (t) return t;
      t = window.prompt(
        "GitHub personal access token with ONLY the `gist` scope.\n" +
          "Stored in this browser's localStorage — never committed."
      );
      if (!t) return null;
      t = t.trim();
      try {
        store().setItem(TOKEN_KEY, t);
      } catch (e) {
      }
      return t;
    }
    function postGist(token, permalink, content) {
      var body = {
        public: false,
        description: "blog-review: " + permalink,
        files: { "review.json": { content: content } },
      };
      return fetch("https://api.github.com/gists", {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }).then(function (res) {
        if (res.status === 401 || res.status === 403) {
          try {
            store().removeItem(TOKEN_KEY);
          } catch (e) {
          }
          throw new Error(
            "GitHub rejected the token (" +
              res.status +
              "). It has been cleared — retry to re-enter one with `gist` scope."
          );
        }
        if (!res.ok) throw new Error("GitHub returned " + res.status);
        return res.json();
      });
    }
    function uploadGist(list, note) {
      var token = getToken();
      if (!token) {
        note.textContent = "No token — cancelled.";
        return;
      }
      note.textContent = "Uploading…";
      postGist(token, permalink(), payloadJson(list))
        .then(function (gist) {
          list.forEach(addSent);
          dropNotes(list);
          refreshPill();
          note.innerHTML =
            "Uploaded ✅ <a href='" +
            escapeHtml(gist.html_url) +
            "' target='_blank' rel='noopener'>" +
            escapeHtml(gist.html_url) +
            "</a><br>They are off the list.";
        })
        .catch(function (err) {
          note.textContent = "Upload failed: " + err.message;
        });
    }
  }
})();
