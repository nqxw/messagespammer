/**
 * MessageSpammer 2.2.0 by sy — Endcord only.
 * Shape: fade cogs/general.py spam / spamstop
 *   8 attempts per message; MessageActions → RestAPI → fetch → XHR
 *   429 retry_after (global/ra>=10 stop); 401/403/404 stop
 *   gap ms on success only; abort flag per channel; runId guard
 * Fixes: MessageActions arg shape ({channelId,message}), nonce generation,
 *        action error surfacing (not 500-swallowed), RestAPI overloads,
 *        token resolve from AuthorizationStore, channel-id validation,
 *        unload teardown, double-start, 2000-char, progress, safe storage.
 */

var storage = vendetta.plugin.storage;
var logger  = vendetta.logger;
var metro   = vendetta.metro;
var ui      = vendetta.ui || {};

function log() {
  try {
    var a = ["[MessageSpammer]"];
    for (var i = 0; i < arguments.length; i++) a.push(arguments[i]);
    if (logger && logger.log) logger.log.apply(logger, a);
  } catch (_e) {}
}

function toast(m) {
  try { if (ui.toasts && ui.toasts.showToast) ui.toasts.showToast(String(m)); } catch (_e) {}
  log("toast:", m);
}

function fbp() { try { return metro.findByProps ? metro.findByProps.apply(metro, arguments) : null; } catch (_e) { return null; } }
function fbs(n) { try { return metro.findByStoreName ? metro.findByStoreName(n) : null; } catch (_e) { return null; } }

var abortFlags = {};
var running = false;
var runId = 0;
var activeChannel = "";
var sent = 0;
var targetN = 0;
var lastError = "";
var lastStatus = "";
var M = { React:null, RN:null, Forms:null, Auth:null, MessageActions:null, Rest:null, SelectedChannel:null, Flux:null };

/* Discord snowflake: 17-20 digits currently, allow 5-32 for legacy/test guilds. */
var SNOWFLAKE_RE = /^\d{5,32}$/;
/* Discord nonce: 1-25 digits, usually snowflake-ish or Date.now()*1000 + rand. */
function makeNonce() {
  var base = String(Date.now());
  var pad = String(Math.floor(Math.random() * 1e6)).padStart(6, "0");
  return (base + pad).slice(0, 25);
}

function ensure() {
  try {
    if (typeof storage.channelId !== "string") storage.channelId = "";
    if (typeof storage.message !== "string") storage.message = "";
    if (typeof storage.count !== "number" || !(storage.count > 0) || storage.count !== Math.floor(storage.count)) storage.count = 5;
    if (typeof storage.delayMs !== "number" || !(storage.delayMs >= 0) || isNaN(storage.delayMs)) storage.delayMs = 0;
  } catch (_e) {}
}

function resolveMods() {
  try { M.React = (metro.common && metro.common.React) || fbp("useState","useEffect","createElement"); } catch (_e) {}
  try { M.RN = (ui.components && ui.components.General) || (metro.common && metro.common.ReactNative) || fbp("View","Text","ScrollView","TextInput"); } catch (_e2) {}
  try { M.Forms = (ui.components && ui.components.Forms) || fbp("FormSection","FormRow","FormInput") || fbp("FormRow","FormSwitch"); } catch (_e3) {}
  try { M.Auth = fbs("AuthenticationStore") || fbp("getToken") || fbp("getToken","getId"); } catch (_e4) {}
  try { M.MessageActions = fbp("sendMessage","editMessage") || fbp("sendMessage","receiveMessage") || fbp("sendMessage"); } catch (_e5) {}
  try { M.Rest = fbp("getAPIBaseURL","get") || fbp("post","get","put","patch","del") || fbp("post","get"); } catch (_e6) {}
  try { M.SelectedChannel = fbs("SelectedChannelStore") || fbp("getChannelId","getLastSelectedChannelId") || fbp("getChannelId"); } catch (_e7) {}
  try { M.Flux = fbs("FluxDispatcher") || fbp("dispatch","subscribe"); } catch (_e8) {}
  log("mods Auth=" + !!(M.Auth && M.Auth.getToken) + " Msg=" + !!(M.MessageActions && M.MessageActions.sendMessage) + " Rest=" + !!M.Rest);
}

function getToken() {
  try {
    if (M.Auth && typeof M.Auth.getToken === "function") {
      var t = M.Auth.getToken();
      if (t && String(t).length > 20) return String(t);
    }
  } catch (_e) {}
  try {
    var m = fbp("getToken");
    if (m && typeof m.getToken === "function") {
      var t2 = m.getToken();
      if (t2 && String(t2).length > 20) return String(t2);
    }
  } catch (_e2) {}
  try {
    var authStore = fbs("AuthenticationStore");
    if (authStore && typeof authStore.getAuthToken === "function") {
      var t3 = authStore.getAuthToken();
      if (t3 && String(t3).length > 20) return String(t3);
    }
  } catch (_e3) {}
  return "";
}

function currentChannelId() {
  try {
    if (M.SelectedChannel) {
      if (typeof M.SelectedChannel.getChannelId === "function") {
        var c = M.SelectedChannel.getChannelId();
        if (c) return String(c);
      }
      if (typeof M.SelectedChannel.getLastSelectedChannelId === "function") {
        var c2 = M.SelectedChannel.getLastSelectedChannelId();
        if (c2) return String(c2);
      }
    }
  } catch (_e) {}
  return "";
}

function sleep(ms) { return new Promise(function (r) { setTimeout(r, Math.max(0, ms | 0)); }); }

/**
 * Normalize an error from MessageActions/Rest into {status,data,error}.
 * The old code mapped every unknown to 500, which is why a TypeError
 * about `nonce` looked like an HTTP 500.
 */
function normalizeError(err, via) {
  var st = 0, data = null, msg = String((err && (err.message || err)) || err);
  try {
    if (err && typeof err.status === "number") st = err.status;
    else if (err && typeof err.statusCode === "number") st = err.statusCode;
    else if (err && err.response && typeof err.response.status === "number") st = err.response.status;
    if (err && err.body) data = err.body;
    else if (err && err.data) data = err.data;
    else if (err && err.bodyText) { try { data = JSON.parse(err.bodyText); } catch (_e) {} }
  } catch (_e2) {}
  if (!st) {
    if (/429/.test(msg)) st = 429;
    else if (/403|Forbidden/i.test(msg)) st = 403;
    else if (/401|Unauthorized/i.test(msg)) st = 401;
    else if (/404/.test(msg)) st = 404;
    else st = 0; /* unknown / client error — not HTTP */
  }
  return { status: st, data: data, via: via, error: msg };
}

/**
 * Unified send.
 * MessageActions.sendMessage contract in discord clients:
 *   sendMessage(channelId: string, message: {content, nonce?, tts?})
 * but some builds export the raw action taking an object:
 *   sendMessage({channelId, message: {content, nonce}})
 * Try the object form first if the action signature suggests it; fall back.
 */
function sendOnce(channelId, content, token) {
  var nonce = makeNonce();

  /* 1) MessageActions.sendMessage — try the canonical shape first */
  try {
    if (M.MessageActions && typeof M.MessageActions.sendMessage === "function") {
      var payload = { content: String(content), nonce: nonce, tts: false };
      var ret;
      try {
        ret = M.MessageActions.sendMessage(String(channelId), payload);
      } catch (argErr) {
        /* Some builds want the wrapped object; the `nonce` TypeError lands here. */
        log("actions arg-shape fallback:", String(argErr && argErr.message || argErr));
        ret = M.MessageActions.sendMessage({ channelId: String(channelId), message: payload });
      }
      if (ret && typeof ret.then === "function") {
        return ret.then(function () {
          return { status: 200, data: null, via: "actions" };
        }).catch(function (err) {
          return normalizeError(err, "actions");
        });
      }
      /* synchronous return (older builds): treat as success */
      return Promise.resolve({ status: 200, data: null, via: "actions" });
    }
  } catch (e) { log("actions throw", String(e)); }

  /* 2) RestAPI post */
  try {
    if (M.Rest && typeof M.Rest.post === "function") {
      var path = "/channels/" + String(channelId) + "/messages";
      var body = { content: String(content), nonce: nonce, tts: false };
      var p = null;
      try { p = M.Rest.post({ url: path, body: body }); } catch (_eA) {
        try { p = M.Rest.post(path, body); } catch (_eB) { p = null; }
      }
      if (p && typeof p.then === "function") {
        return p.then(function (res) {
          var st = 200;
          try { if (res && typeof res.status === "number") st = res.status; } catch (_eC) {}
          return { status: st, data: res, via: "rest" };
        }).catch(function (err) {
          return normalizeError(err, "rest");
        });
      }
    }
  } catch (e2) { log("rest throw", String(e2)); }

  /* 3) raw fetch — general.py shape */
  var url = "https://discord.com/api/v9/channels/" + String(channelId).trim() + "/messages";
  var headers = {
    "Authorization": token || "",
    "Content-Type": "application/json",
    "User-Agent": "Mozilla/5.0"
  };
  var raw = JSON.stringify({ content: String(content), nonce: nonce, tts: false });
  if (typeof fetch === "function") {
    return fetch(url, { method: "POST", headers: headers, body: raw }).then(function (r) {
      return r.text().then(function (txt) {
        var data = null;
        try { data = txt ? JSON.parse(txt) : null; } catch (_e) {}
        return { status: r.status, data: data, via: "fetch" };
      });
    }).catch(function (e) { return { status: 0, data: null, via: "fetch", error: String(e) }; });
  }
  return new Promise(function (resolve) {
    try {
      var x = new XMLHttpRequest();
      x.open("POST", url, true);
      x.setRequestHeader("Authorization", token || "");
      x.setRequestHeader("Content-Type", "application/json");
      x.onload = function () {
        var data = null;
        try { data = x.responseText ? JSON.parse(x.responseText) : null; } catch (_e) {}
        resolve({ status: x.status, data: data, via: "xhr" });
      };
      x.onerror = function () { resolve({ status: 0, data: null, via: "xhr", error: "network" }); };
      x.send(raw);
    } catch (e) { resolve({ status: 0, data: null, via: "xhr", error: String(e) }); }
  });
}

function spamStop(reason) {
  var cid = activeChannel || String(storage.channelId || "").trim();
  if (cid) abortFlags[cid] = true;
  running = false;
  lastStatus = "stopped";
  log("spamstop", reason || "", "sent=" + sent + "/" + targetN);
  toast("spam abort · " + sent + "/" + (targetN || "?") + (reason ? " · " + reason : ""));
}

function spamStart() {
  ensure();
  resolveMods();
  if (running) { toast("Already running — spamstop first"); return; }

  var channelId = String(storage.channelId || "").trim();
  if (!channelId) {
    channelId = currentChannelId();
    if (channelId) { try { storage.channelId = channelId; } catch (_e) {} }
  }
  var text = String(storage.message || "");
  var n = Number(storage.count);
  var gapMs = Number(storage.delayMs) || 0;

  if (!channelId || !SNOWFLAKE_RE.test(channelId)) { toast("set channel id (or open a channel)"); return; }
  if (!text) { toast("usage: spam <count> <text>"); return; }
  if (text.length > 2000) { toast("text max 2000 chars"); return; }
  if (!(n > 0) || n !== Math.floor(n) || isNaN(n)) { toast("usage: spam <count> <text>"); return; }
  if (n > 1e9) { toast("count too large"); return; }

  var token = getToken();
  if (!token && !(M.MessageActions && M.MessageActions.sendMessage) && !(M.Rest && M.Rest.post)) {
    toast("no token / no send module");
    return;
  }

  abortFlags[channelId] = false;
  activeChannel = channelId;
  running = true;
  sent = 0;
  targetN = n;
  lastError = "";
  lastStatus = "running";
  var myRun = ++runId;
  toast("spam " + n + "× → " + channelId + (gapMs ? " · gap " + gapMs + "ms" : " · 0-delay"));
  log("spam start n=" + n + " gap=" + gapMs + " ch=" + channelId + " token=" + (token ? "yes" : "no"));

  (async function run() {
    var stop = false;
    for (var i = 0; i < n; i++) {
      if (myRun !== runId) return;
      if (stop || abortFlags[channelId] || !running) break;

      var ok = false;
      for (var attempt = 0; attempt < 8; attempt++) {
        if (myRun !== runId) return;
        if (stop || abortFlags[channelId] || !running) break;
        try {
          var res = await sendOnce(channelId, text, token);
          var st = res && res.status;
          if (st === 200 || st === 201) {
            sent++;
            ok = true;
            lastStatus = "ok via " + (res.via || "?");
            if (sent % 25 === 0 || sent === n) toast("spam " + sent + "/" + n);
            if (gapMs > 0) await sleep(gapMs);
            break;
          }
          if (st === 429) {
            var ra = 1.25, isGlobal = false;
            try {
              if (res.data) {
                if (typeof res.data.retry_after === "number") ra = res.data.retry_after;
                else ra = parseFloat(res.data.retry_after) || 1.25;
                isGlobal = !!res.data.global;
              }
            } catch (_e) {}
            log("429 ra=" + ra + " global=" + isGlobal + " via=" + (res.via || "") + " att=" + attempt);
            lastError = "429 " + ra + "s";
            if (isGlobal || ra >= 10.0) { stop = true; lastError = "rate limit"; break; }
            await sleep(Math.min(Math.max(ra, 0.05) + 0.05, 45) * 1000);
            continue;
          }
          if (st === 401 || st === 403) { stop = true; lastError = "no access " + st; break; }
          if (st === 404) { stop = true; lastError = "channel 404"; break; }
          /* status 0 = client/argument/network error — do NOT pretend it's 500 */
          if (st === 0) {
            lastError = "client " + (res && res.error ? res.error : "error");
            await sleep(50);
            break;
          }
          lastError = "http " + st + (res && res.error ? " " + res.error : "");
          await sleep(50);
          break;
        } catch (e) {
          lastError = String(e && e.message ? e.message : e);
          log("err", lastError);
          await sleep(100);
        }
      }
      if (!ok && stop) break;
    }

    try { delete abortFlags[channelId]; } catch (_e) {}
    if (myRun === runId) {
      running = false;
      activeChannel = "";
      lastStatus = "done";
      var msg = "spam " + sent + "/" + n;
      if (lastError) msg += " · " + lastError;
      toast(msg);
      log("spam done", msg);
    }
  })();
}

function fillChannel() {
  resolveMods();
  var c = currentChannelId();
  if (c) { try { storage.channelId = c; } catch (_e) {} toast("channel → " + c); return c; }
  toast("no selected channel");
  return "";
}

function onLoad() {
  try {
    ensure(); resolveMods();
    log("onLoad MessageSpammer 2.2.0");
    toast("MessageSpammer 2.2.0");
  } catch (e) { log("onLoad", String(e)); }
}

function onUnload() {
  try {
    runId++;
    var cid = activeChannel || String(storage.channelId || "").trim();
    if (cid) abortFlags[cid] = true;
  } catch (_e) {}
  running = false;
  log("onUnload sent=" + sent);
}

function Settings() {
  resolveMods();
  try { if (vendetta.storage && vendetta.storage.useProxy) vendetta.storage.useProxy(storage); } catch (_e) {}
  ensure();
  var React = M.React, RN = M.RN, Forms = M.Forms;
  if (!React || !React.createElement) return null;

  function setStr(key, val) { try { storage[key] = String(val == null ? "" : val); } catch (_e) {} }
  function setCount(v) {
    var n = parseInt(String(v || "").replace(/[^\d]/g, ""), 10);
    if (n > 0 && n === n) try { storage.count = n; } catch (_e) {}
  }
  function setDelay(v) {
    var n = parseInt(String(v || "0").replace(/[^\d]/g, ""), 10);
    if (!(n >= 0) || n !== n) n = 0;
    try { storage.delayMs = n; } catch (_e) {}
  }

  var status = (running ? "RUNNING" : "idle") + " · spam " + sent + "/" + (targetN || storage.count || "?") + (lastError ? " · " + lastError : "");

  if (Forms && Forms.FormRow) {
    try {
      var kids = [];
      kids.push(React.createElement(Forms.FormRow, { label: "MessageSpammer 2.2.0", subLabel: status }));
      if (Forms.FormDivider) kids.push(React.createElement(Forms.FormDivider, null));

      if (Forms.FormInput) {
        kids.push(React.createElement(Forms.FormInput, {
          title: "Channel ID",
          value: String(storage.channelId || ""),
          placeholder: "snowflake",
          onChange: function (v) { setStr("channelId", String(v || "").replace(/[^\d]/g, "")); }
        }));
        kids.push(React.createElement(Forms.FormInput, {
          title: "Text",
          value: String(storage.message || ""),
          placeholder: "spam message (max 2000)",
          onChange: function (v) { setStr("message", v); }
        }));
        kids.push(React.createElement(Forms.FormInput, {
          title: "Count (any amount)",
          value: String(storage.count || 5),
          placeholder: "5",
          onChange: function (v) { setCount(v); }
        }));
        kids.push(React.createElement(Forms.FormInput, {
          title: "Gap ms (0 = max speed)",
          value: String(storage.delayMs || 0),
          placeholder: "0",
          onChange: function (v) { setDelay(v); }
        }));
      } else {
        kids.push(React.createElement(Forms.FormRow, { label: "Channel ID", subLabel: storage.channelId || "(empty)" }));
        kids.push(React.createElement(Forms.FormRow, { label: "Text", subLabel: (storage.message || "(empty)").slice(0, 100) }));
        kids.push(React.createElement(Forms.FormRow, { label: "Count / Gap ms", subLabel: String(storage.count) + " / " + String(storage.delayMs) }));
      }

      if (Forms.FormDivider) kids.push(React.createElement(Forms.FormDivider, null));
      kids.push(React.createElement(Forms.FormRow, { label: "Use current channel", subLabel: currentChannelId() || "none selected", onPress: fillChannel }));
      kids.push(React.createElement(Forms.FormRow, { label: "Start spam", subLabel: "general.py · 8 retries · 429-aware", onPress: spamStart }));
      kids.push(React.createElement(Forms.FormRow, { label: "spamstop", subLabel: "abort active run", onPress: function () { spamStop("user"); } }));
      kids.push(React.createElement(Forms.FormRow, { label: "Status", subLabel: status + (lastStatus ? " · " + lastStatus : "") }));

      if (Forms.FormSection) return React.createElement(Forms.FormSection, { title: "Spam (general.py)" }, kids);
      return React.createElement(React.Fragment || "div", null, kids);
    } catch (e) { log("Forms", String(e)); }
  }

  if (RN && (RN.ScrollView || RN.View) && RN.Text) {
    try {
      var Scroll = RN.ScrollView || RN.View;
      var Touch = RN.TouchableOpacity || RN.Pressable || RN.View;
      var TI = RN.TextInput;
      var rows = [];
      rows.push(React.createElement(RN.Text, { key: "h", style: { color: "#fff", fontSize: 18, fontWeight: "700", margin: 16 } }, "MessageSpammer 2.2.0"));
      rows.push(React.createElement(RN.Text, { key: "s", style: { color: "#888", marginHorizontal: 16, marginBottom: 8 } }, "general.py spam · MessageActions → Rest → fetch"));
      rows.push(React.createElement(RN.Text, { key: "st", style: { color: running ? "#3BA55D" : "#888", marginHorizontal: 16, marginBottom: 12 } }, status));

      function field(key, label, ph, kb, onSet) {
        rows.push(React.createElement(RN.Text, { key: key + "l", style: { color: "#bbb", marginHorizontal: 16, marginTop: 8 } }, label));
        if (TI) {
          rows.push(React.createElement(TI, {
            key: key + "i",
            value: String(storage[key] == null ? "" : storage[key]),
            placeholder: ph,
            placeholderTextColor: "#666",
            keyboardType: kb || "default",
            multiline: key === "message",
            onChangeText: onSet,
            style: { color: "#fff", backgroundColor: "#1e1f22", marginHorizontal: 16, borderRadius: 8, padding: 12, marginTop: 4 }
          }));
        }
      }
      field("channelId", "Channel ID", "snowflake", "number-pad", function (t) { setStr("channelId", String(t || "").replace(/[^\d]/g, "")); });
      field("message", "Text", "message body", "default", function (t) { setStr("message", t); });
      field("count", "Count", "5", "number-pad", function (t) { setCount(t); });
      field("delayMs", "Gap ms", "0", "number-pad", function (t) { setDelay(t); });

      function btn(key, label, color, fn) {
        rows.push(React.createElement(Touch, { key: key, onPress: fn, style: { padding: 14, backgroundColor: color, marginHorizontal: 16, borderRadius: 8, marginTop: 10 } },
          React.createElement(RN.Text, { style: { color: "#fff", textAlign: "center", fontWeight: "700" } }, label)));
      }
      btn("fill", "Use current channel", "#4e5058", fillChannel);
      btn("start", "Start spam", "#5865F2", spamStart);
      btn("stop", "spamstop", "#ED4245", function () { spamStop("user"); });
      rows.push(React.createElement(RN.Text, { key: "foot", style: { color: "#666", margin: 16 } }, lastStatus || ""));
      return React.createElement(Scroll, { style: { flex: 1 } }, rows);
    } catch (e) { log("RN", String(e)); }
  }
  return null;
}

return { onLoad: onLoad, onUnload: onUnload, settings: Settings };