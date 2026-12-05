/* static/js/gestureSpeechConflict.js
 *
 * Algorithm 1, Bind(A), line 30:
 *   if selecting AND sel is not inside the spoken target T  ->  "Gesture–speech conflict"
 *
 * Standalone add-on. It does not edit any other file. It:
 *   1. watches MediaPipe results to know whether a pinch is being held right now,
 *      and reads the pinched cells from the Handsontable selection
 *      (bimanualPinchSelect.js puts the pinch selection there with hot.selectCell);
 *   2. checks locally parsed commands by wrapping VoiceActions.execute;
 *   3. checks GPT-parsed commands by looking at the /api/voice-command reply
 *      before voicechat.js / voiceHotword.js act on it.
 * On a conflict it shows "Gesture–speech conflict." and the command is not run.
 * Commands without an explicit cell target (undo, zoom, "this", "here", ...) are never touched.
 */
(function (global) {
  "use strict";

  var MSG = "⚠️ Gesture–speech conflict.";
  var CONFLICT_ACTION = "__gesture_speech_conflict";
  var PINCH_FRESH_MS = 300;      // a pinch counts as "held" if seen in the last 300 ms

  var lastPinchAt = 0;

  function say(msg) {
    if (typeof global.addToChatLog === "function") global.addToChatLog("bot", msg);
    console.info("[Conflict] " + msg);
  }

  // ---------- 1. Is a pinch held? Which cells does it hold? ----------
  function pinchHeld() {
    return (performance.now() - lastPinchAt) < PINCH_FRESH_MS;
  }

  function heldCells() {
    var hot = global.hot;
    if (!hot || !pinchHeld()) return null;
    var s = hot.getSelectedLast && hot.getSelectedLast();
    if (!s) return null;
    return {
      r1: Math.min(s[0], s[2]), c1: Math.min(s[1], s[3]),
      r2: Math.max(s[0], s[2]), c2: Math.max(s[1], s[3])
    };
  }

  function hookHands() {
    var hands = global.hands || (global.GestureActions && global.GestureActions._hands);
    var GU = global.GestureUtils;
    if (!hands || !GU || typeof GU.isPinching !== "function") return false;
    // Only subscribe through the existing multiplexer, so no other handler is replaced.
    if (!hands.__muxInstalled) return false;
    hands.onResults(function (res) {
      var list = (res && res.multiHandLandmarks) || [];
      for (var i = 0; i < list.length; i++) {
        if (GU.isPinching(list[i])) { lastPinchAt = performance.now(); return; }
      }
    });
    return true;
  }

  // ---------- 2. Spoken target -> cell rectangle ----------
  var DEICTIC = /^(this|these|here|there|that|those|selection|it)$/i;

  function colIndex(letters) {
    var n = 0;
    for (var i = 0; i < letters.length; i++) n = n * 26 + (letters.charCodeAt(i) - 64);
    return n - 1;
  }

  // Accepts "C5", "C5:C12", "C5 to C12", "C:C", "C", "column C"
  function parseTarget(raw) {
    if (raw == null) return null;
    var s = String(raw).trim().toUpperCase()
      .replace(/^COL(UMN)?\s+/, "")
      .replace(/\s+(TO|THROUGH|THRU)\s+/g, ":")
      .replace(/\s+/g, "");
    if (!s || DEICTIC.test(s)) return null;
    var m;
    if ((m = s.match(/^([A-Z]{1,3})(\d+)(?::([A-Z]{1,3})(\d+))?$/))) {
      var r1 = +m[2] - 1, c1 = colIndex(m[1]);
      var r2 = m[3] ? +m[4] - 1 : r1, c2 = m[3] ? colIndex(m[3]) : c1;
      return { r1: Math.min(r1, r2), c1: Math.min(c1, c2), r2: Math.max(r1, r2), c2: Math.max(c1, c2) };
    }
    if ((m = s.match(/^([A-Z]{1,3})(?::([A-Z]{1,3}))?$/))) {   // whole column(s)
      var a = colIndex(m[1]), b = m[2] ? colIndex(m[2]) : a;
      return { r1: 0, c1: Math.min(a, b), r2: Infinity, c2: Math.max(a, b) };
    }
    return null;
  }

  function spokenTarget(cmd) {
    if (!cmd) return null;
    var raw = cmd.range || cmd.target || cmd.at || cmd.cell || cmd.column;
    return parseTarget(raw);
  }

  function contains(T, sel) {
    return sel.r1 >= T.r1 && sel.r2 <= T.r2 && sel.c1 >= T.c1 && sel.c2 <= T.c2;
  }

  // true -> conflict (pinch held, explicit target, pinched cells not inside it)
  function isConflict(cmd, sel) {
    if (!cmd || !sel) return false;
    var T = spokenTarget(cmd);
    return !!T && !contains(T, sel);
  }

  // ---------- 3a. Local commands: wrap VoiceActions.execute ----------
  function hookVoiceActions() {
    var VA = global.VoiceActions;
    if (!VA || typeof VA.execute !== "function" || VA.__conflictHooked) return !!(VA && VA.__conflictHooked);
    var orig = VA.execute;
    VA.execute = function (cmd) {
      if (cmd && cmd.action === CONFLICT_ACTION) return true;         // already reported
      if (isConflict(cmd, heldCells())) { say(MSG); return true; }      // handled: do not run
      return orig.apply(this, arguments);
    };
    VA.__conflictHooked = true;
    return true;
  }

  // ---------- 3b. GPT commands: check the /api/voice-command reply ----------
  function hookFetch() {
    if (!global.fetch || global.fetch.__conflictHooked) return;
    var origFetch = global.fetch;
    var wrapped = function (input, init) {
      var url = typeof input === "string" ? input : (input && input.url) || "";
      if (url.indexOf("/api/voice-command") === -1) return origFetch.apply(this, arguments);

      var selAtSpeech = heldCells();   // pinch state when the command was spoken
      return origFetch.apply(this, arguments).then(function (res) {
        if (!res.ok) return res;
        return res.clone().json().then(function (body) {
          var cmd = body && body.result ? body.result : body;
          var sel = selAtSpeech || heldCells();
          if (!isConflict(cmd, sel)) return res;
          say(MSG);
          // Hand the caller a command that VoiceActions (hooked above) swallows silently.
          return new Response(JSON.stringify({ action: CONFLICT_ACTION, confidence: 1 }), {
            status: 200, headers: { "Content-Type": "application/json" }
          });
        }, function () { return res; });
      });
    };
    wrapped.__conflictHooked = true;
    global.fetch = wrapped;
  }

  // ---------- install ----------
  hookFetch();
  var tries = 0, handsOk = false, vaOk = false;
  (function install() {
    if (!vaOk) vaOk = hookVoiceActions();
    if (!handsOk) handsOk = hookHands();
    if ((!vaOk || !handsOk) && ++tries < 40) return setTimeout(install, 250);  // up to 10 s
    if (!handsOk) console.warn("[Conflict] MediaPipe hands not found; conflict check inactive.");
    if (!vaOk) console.warn("[Conflict] VoiceActions not found; local commands not checked.");
  })();

  // exposed for testing in the console
  global.GestureSpeechConflict = { isConflict: isConflict, parseTarget: parseTarget, heldCells: heldCells };
})(window);