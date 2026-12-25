// ==UserScript==
// @name         WorkBuddy 上下文探针
// @namespace    https://github.com/VZqwq/workbuddy-ctx-probe
// @version      1.0.0
// @description  自定义上下文窗口、关闭压缩，并在页面就绪后自动关闭经济模式，避免 300K 时自动压缩导致失忆与积分浪费。
// @author       VZqwq
// @license      MITNC-1.0
// @homepageURL  https://github.com/VZqwq/workbuddy-ctx-probe
// @supportURL   https://github.com/VZqwq/workbuddy-ctx-probe/issues
// @match        https://www.workbuddy.cn/*
// @match        https://workbuddy.cn/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

/*
 * 这个脚本解决一件事：网页版没有上下文滑杆（组件按档位数 1 不渲染），
 * 所以没法"点"着调。那就绕过 UI，直接把 ACP 的 session/set_config_option 发出去，
 * 看服务端到底收不收。
 *
 * 它做三件事：
 *   1. 抓：hook fetch，记录所有 /acp 请求，拿到 sessionId、完整请求头、真实端点；
 *   2. 读：对 SSE 流做 clone 旁路解析，实时抓 usage.size / usage.used（就是那个 300.0K）；
 *   3. 推：克隆一条真实请求的外壳，把 method 换成 session/set_config_option 发出去。
 *
 * 判读方法：
 *   - 推送后面板会显示每一次尝试的 HTTP 状态与服务端原文；
 *   - 然后随便发一句话，看面板上的「窗口」有没有从 300.0K 变成 1M ， 这才是唯一可信的判据。
 *
 * 风险：若服务端真的接受，单次请求的上下文占用可能变大，积分消耗会跟着涨。
 */

(function () {
  "use strict";

  var VERSION = "1.0.0";

  var UI_KEY = "ctxprobe.ui";
  var cfg = { x: 8, y: 8, collapsed: false, autoEconomy: true };

  try {
    var saved = JSON.parse(localStorage.getItem(UI_KEY) || "{}") || {};
    if (Number.isFinite(saved.x)) cfg.x = saved.x;
    if (Number.isFinite(saved.y)) cfg.y = saved.y;
    if (typeof saved.collapsed === "boolean") cfg.collapsed = saved.collapsed;
    if (typeof saved.autoEconomy === "boolean") cfg.autoEconomy = saved.autoEconomy;
  } catch (e) {}

  function saveCfg() {
    try {
      localStorage.setItem(UI_KEY, JSON.stringify(cfg));
    } catch (e) {}
  }

  /* ------------------------------------------- 自动关闭「经济模式」 */
  /*
   * 逆向自前端包（2025-12 版）：
   *   var eG = "cb-max-mode-enabled";
   *   var B7i = "economy-mode-change";
   *   function H7i(v, d) { return v === "true" || v === "false" ? v === "true" : !d; }
   *   function U7i(d, k) { return !H7i(localStorage.getItem(k), d); }
   *   function W7i(e, k) {                       // e = 经济模式是否开启
   *     localStorage.setItem(k, String(!e));
   *     window.dispatchEvent(new CustomEvent(B7i, { detail: { enabled: e, storageKey: k } }));
   *   }
   * 页面 effect：
   *   let off = !U7i(h, m);                       // = H7i(localStorage, ...)
   *   setSessionConfigOption(sessionId, "preMessageCompactPct", off ? "0" : "");
   * 事件回调：
   *   gt(!detail.enabled) → 同样推 preMessageCompactPct
   *
   * 结论：localStorage[key] === "true" 就是「经济模式关 / 不压缩」。
   * 企业账号的 key 是 "cb-max-mode-enabled:enterprise:v2:[...]"，所以要把所有匹配的 key 都写掉。
   */
  var ECONOMY_KEY = "cb-max-mode-enabled";
  var ECONOMY_EVT = "economy-mode-change";

  function economyKeys() {
    var keys = [];
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && (k === ECONOMY_KEY || k.indexOf(ECONOMY_KEY) === 0)) keys.push(k);
      }
    } catch (e) {}
    if (!keys.length) keys.push(ECONOMY_KEY);   // 还没写入过，也要设置一个
    return keys;
  }

  function economyIsOn() {
    // 页面语义：读取值 "false" → 经济模式开；"true" → 关；没有 → 默认开
    try {
      var ks = economyKeys();
      for (var i = 0; i < ks.length; i++) {
        var v = localStorage.getItem(ks[i]);
        if (v === "true") return false;         // 已关
        if (v === "false") return true;         // 开着
      }
    } catch (e) {}
    return true;                                // 没设过 = 默认开
  }

  /** 写 localStorage + 派发事件，让页面自己的逻辑去推 preMessageCompactPct=0 */
  function closeEconomy() {
    if (!cfg.autoEconomy) return;
    var keys = economyKeys();
    var changed = [];
    keys.forEach(function (k) {
      try {
        if (localStorage.getItem(k) !== "true") {
          localStorage.setItem(k, "true");
          changed.push(k);
        }
      } catch (e) {}
    });
    // 对每个 key 都派发一次，页面监听里会比对 storageKey，匹配才处理
    keys.forEach(function (k) {
      try {
        window.dispatchEvent(new CustomEvent(ECONOMY_EVT, {
          detail: { enabled: false, storageKey: k }
        }));
      } catch (e) {}
    });
    st.economy = { state: "off", keys: keys, at: Date.now() };
    log(changed.length ? "经济模式已关闭（不压缩）" : "经济模式本就关闭", changed.length ? "ok" : "");
    paint();
  }

  /** 页面完全初始化后再执行：此时页面已注册 economy-mode-change 监听 */
  function autoEconomyWhenReady() {
    if (!cfg.autoEconomy) return;
    var tries = 0;
    var timer = setInterval(function () {
      tries++;
      var ready = document.readyState === "complete" &&
                  document.querySelector("meta[name=\"app-version\"]");
      if (ready || tries >= 40) {          // 最多等 ~20 秒，兜底也要执行一次
        clearInterval(timer);
        // 再延后一拍，确保 React effect 已挂载监听
        setTimeout(closeEconomy, 800);
      }
    }, 500);
  }

  var st = {
    endpoint: null,        // 当前选用的 ACP 端点
    endpoints: [],         // 候选端点 [{url, at, kind}]
    headers: null,         // 该请求用到的 headers（含鉴权与 Acp-Connection-Id）
    headerCount: 0,
    sessionId: null,
    connId: null,
    winSize: null,         // usage.size ， 面板上的「窗口」
    used: null,            // usage.used
    transport: null,       // cloud / local，能从请求体里看出来就记
    attempts: [],          // 每次尝试 {tag, ep, status, text, at}
    bootstrap: null,       // 抓到的 /acp/bootstrap 请求 {url, headers, body}
    pending: {},           // 已发出、等流回执的 id → {target, at}
    receipts: [],          // 从 SSE 流里收到的回执
    lastReceipt: null,     // 当前这次推送的回执状态 {tone, label}
    lastPush: null,
    economy: null,      // 经济模式关闭结果 {state, keys, at}
    logs: []
  };

  function fmt(n) {
    n = Number(n);
    if (!isFinite(n) || n <= 0) return "，";
    if (n >= 1e6) return (n / 1e6).toFixed(n % 1e6 ? 1 : 0) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(n % 1e3 ? 1 : 0) + "K";
    return String(n);
  }

  function clip(s, n) {
    s = String(s == null ? "" : s).replace(/\s+/g, " ").trim();
    return s.length > n ? s.slice(0, n) + "…" : s;
  }

  function short(x) {
    x = String(x || "");
    return x.length > 10 ? x.slice(0, 4) + "…" + x.slice(-4) : x;
  }

  /** 端点显示成 host/path，一眼看出是主站代理还是 worker 直连 */
  function epLabel(u) {
    try {
      var o = new URL(u, location.href);
      return o.host.replace(/^www\./, "") + o.pathname;
    } catch (e) {
      return String(u || "");
    }
  }

  function log(text, tone) {
    st.logs.unshift({ at: Date.now(), text: text, tone: tone || "" });
    if (st.logs.length > 60) st.logs.length = 60;
    paint();
  }

  /* ------------------------------------------------------------ 抓取逻辑 */

  var nativeFetch = window.fetch;

  function flatHeaders(h) {
    var out = {};
    if (!h) return out;
    try {
      if (typeof h.forEach === "function" && !Array.isArray(h)) {
        h.forEach(function (v, k) {
          out[k] = v;
        });
      } else if (Array.isArray(h)) {
        h.forEach(function (pair) {
          out[pair[0]] = pair[1];
        });
      } else {
        Object.keys(h).forEach(function (k) {
          out[k] = h[k];
        });
      }
    } catch (e) {}
    return out;
  }

  function pickStr(obj, depth) {
    // 在请求体里找 sessionId，兼容 params 嵌套
    if (!obj || typeof obj !== "object" || (depth || 0) > 5) return null;
    var keys = ["sessionId", "session_id", "sessionID"];
    for (var i = 0; i < keys.length; i++) {
      if (typeof obj[keys[i]] === "string" && obj[keys[i]]) return obj[keys[i]];
    }
    for (var k in obj) {
      if (typeof obj[k] === "object") {
        var r = pickStr(obj[k], (depth || 0) + 1);
        if (r) return r;
      }
    }
    return null;
  }

  /**
   * 记录一个端点。带 session/prompt 的那个最可信（页面真正发消息用的），
   * 排在前面；其余按最近使用排序。
   */
  function addEndpoint(url, bodyText) {
    if (!url) return;
    var kind = /session\/prompt/.test(bodyText || "") ? "prompt" : "other";
    var hit = null;
    for (var i = 0; i < st.endpoints.length; i++) {
      if (st.endpoints[i].url === url) hit = st.endpoints[i];
    }
    if (hit) {
      hit.at = Date.now();
      if (kind === "prompt") hit.kind = "prompt";
    } else {
      st.endpoints.push({ url: url, at: Date.now(), kind: kind });
    }
    st.endpoints.sort(function (a, b) {
      if (a.kind !== b.kind) return a.kind === "prompt" ? -1 : 1;
      return b.at - a.at;
    });
    if (st.endpoints.length > 6) st.endpoints.length = 6;
    st.endpoint = st.endpoints[0].url;
  }

  function captureRequest(url, method, bodyText, headers) {
    if (!url || url.indexOf("/acp") < 0) return;
    var sid = null;
    try {
      if (bodyText) sid = pickStr(JSON.parse(bodyText));
    } catch (e) {}
    if (!sid) {
      var m = /[?&]sessionId=([^&]+)/.exec(url);
      if (m) sid = decodeURIComponent(m[1]);
    }
    if (sid) {
      if (!st.sessionId) log("已连接");
      st.sessionId = sid;
      // 兜底：若页面没接住 economy-mode-change 事件，直接推一条 ACP 关压缩
      if (cfg.autoEconomy && !st._econPushed) {
        st._econPushed = 1;
        setTimeout(function () {
          // 幂等补推一次：即使页面事件已生效，重推同一个值也无害；
          // 但若页面监听注册晚于事件派发，这一下就是唯一的保险。
          if (typeof probe === "function") probe("preMessageCompactPct", "0");
        }, 2200);
      }
    }
    var conn = headers["Acp-Connection-Id"] || headers["acp-connection-id"] || headers["ACP-CONNECTION-ID"];
    if (conn) st.connId = conn;

    // 单独留一份 /acp/bootstrap 的原始报文，批量模式要靠它
    if (String(method).toUpperCase() === "POST" && /\/acp\/bootstrap/.test(url)) {
      var parsed = null;
      try {
        parsed = JSON.parse(bodyText);
      } catch (e) {}
      if (parsed) {
        st.bootstrap = { url: url, headers: headers, body: parsed };
        // bootstrap 的请求头里同样有鉴权和连接信息，先拿来当底
        if (!st.headerCount && headers && Object.keys(headers).length) {
          st.headers = headers;
          st.headerCount = Object.keys(headers).length;
        }
      }
    }

    // 只记 POST，因为命令都走 POST；bootstrap 是建连地址，不能用来发单条命令
    if (String(method).toUpperCase() === "POST" && !/\/acp\/bootstrap/.test(url)) {
      addEndpoint(url, bodyText);
      var n = Object.keys(headers || {}).length;
      if (n) {
        st.headers = headers;
        st.headerCount = n;
      }
      if (/transport"\s*:\s*"cloud"/.test(bodyText || "")) st.transport = "cloud";
    }
    paint();
  }

  /** 连接 id 会轮换：响应头里的永远比请求头里新，优先用它 */
  function captureConn(res) {
    try {
      var h = res && res.headers;
      if (!h || typeof h.get !== "function") return;
      var c = h.get("Acp-Connection-Id") || h.get("acp-connection-id");
      if (c && c !== st.connId) {
        st.connId = c;
        st.connAt = Date.now();
      }
    } catch (e) {}
  }

  /** 从 SSE 流里旁路读 usage（用 clone，不影响页面） */
  function tapStream(res) {
    var ct = (res.headers && res.headers.get("content-type")) || "";
    if (ct.indexOf("event-stream") < 0 || !res.clone) return;
    var copy;
    try {
      copy = res.clone();
    } catch (e) {
      return;
    }
    if (!copy.body || !copy.body.getReader) return;
    var reader = copy.body.getReader();
    var dec = new TextDecoder();
    var buf = "";
    var pump = function () {
      reader
        .read()
        .then(function (r) {
          if (r.done) return;
          buf += dec.decode(r.value, { stream: true });
          var lines = buf.split("\n");
          buf = lines.pop() || "";
          for (var i = 0; i < lines.length; i++) handleSseLine(lines[i]);
          pump();
        })
        .catch(function () {});
    };
    pump();
  }

  /**
   * 服务端对命令回 202 时，结果会从这个 SSE 流推回来。
   * 只要 payload 的 id 命中我们发出去的编号，就把原文记下来。
   */
  function takeReceipt(payload) {
    var m = /"id"\s*:\s*(\d+)/.exec(payload);
    if (!m) return false;
    var id = m[1];
    var p = st.pending[id];
    if (!p) return false;
    delete st.pending[id];

    var d = null;
    try {
      d = JSON.parse(payload);
    } catch (e) {}

    var tone = "warn";
    var label = "回执";
    if (d && d.error) {
      tone = "bad";
      label = "回执 ✕ " + (d.error.code || d.error.message || "error");
    } else if (d && d.result) {
      tone = "ok";
      label = "回执 ✓ 已生效";
    }
    var w = windowOf(payload);
    if (w.length) label += " · " + w.join(" ");

    st.lastReceipt = { tone: tone, label: tone === "ok" ? "回执 ✓" : "回执 ✕" };
    st.receipts.unshift({ id: id, target: p.target, label: label, tone: tone, text: payload, at: Date.now() });
    if (st.receipts.length > 4) st.receipts.length = 4;
    st.lastPush = { target: p.target, status: 202, text: payload, at: Date.now() };
    log((p.label || fmt(p.target)) + " " + label, tone);
    return true;
  }

  function handleSseLine(line) {
    var s = line.trim();
    if (s.indexOf("data:") !== 0) return;
    var payload = s.slice(5).trim();
    if (!payload || payload === "[DONE]") return;

    // 1) 先看是不是我们自己发出去的命令的回执（202 之后结果从这条流回来）
    if (takeReceipt(payload)) return;

    // 2) 再看 usage
    if (payload.indexOf("usage") < 0 && payload.indexOf('"size"') < 0) return;
    var data;
    try {
      data = JSON.parse(payload);
    } catch (e) {
      return;
    }
    var usage = findUsage(data, 0);
    if (!usage) return;
    if (typeof usage.size === "number" && usage.size > 0 && usage.size !== st.winSize) {
      // 从大窗口掉回小窗口，就是重连把配置重置了，得说清楚，否则看着像白折腾
      if (st.winSize && usage.size < st.winSize) {
        log("窗口回落到 " + fmt(usage.size) + "（重连重置，重设一次）", "warn");
      } else if (st.winSize && usage.size > st.winSize) {
        log("窗口升到 " + fmt(usage.size) + "（配置已生效）", "ok");
      } else {
        log("窗口 = " + fmt(usage.size));
      }
      st.winSize = usage.size;
    }
    if (typeof usage.used === "number") st.used = usage.used;
    paint();
  }

  /**
   * 找 usage。必须严格：只看「带 used 的 size」，
   * 否则文件大小、artifact 体积这类 size 字段会被误认成上下文窗口。
   */
  function findUsage(node, depth) {
    if (!node || typeof node !== "object" || depth > 8) return null;

    // 1) ACP 标准形态：params.sessionUpdate === "usage_update"，带 used / size
    if (node.sessionUpdate === "usage_update" && typeof node.size === "number") {
      return { size: node.size, used: typeof node.used === "number" ? node.used : null };
    }
    // 2) 包了一层 usage 的形态
    if (node.usage && typeof node.usage === "object" && typeof node.usage.size === "number" && typeof node.usage.used === "number") {
      return node.usage;
    }
    // 3) 先往下找
    for (var k in node) {
      if (node[k] && typeof node[k] === "object") {
        var r = findUsage(node[k], depth + 1);
        if (r) return r;
      }
    }
    // 4) 兜底：同时有 size 和 used 才算，缺 used 的一律不认
    if (typeof node.size === "number" && typeof node.used === "number") {
      return node;
    }
    return null;
  }

  if (nativeFetch) {
    window.fetch = function (input, init) {
      var url = "";
      var method = "GET";
      var bodyText = null;
      var headers = {};
      var isReq = !!(input && typeof input === "object" && input.url);

      try {
        if (typeof input === "string") {
          url = input;
        } else if (isReq) {
          url = input.url;
          method = input.method || "GET";
        }
        if (init) {
          if (init.method) method = init.method;
          if (init.headers) headers = flatHeaders(init.headers);
          if (typeof init.body === "string") bodyText = init.body;
        }
        // 关键：Request 形态时请求头藏在 input.headers 里，init 里没有。
        // 早期版本漏了这一句，导致推出去的命令没有鉴权头 → 服务端直接 400。
        if (isReq && !Object.keys(headers).length && input.headers) {
          headers = flatHeaders(input.headers);
        }
        if (!bodyText && isReq && typeof input.clone === "function" && !/^(GET|HEAD)$/i.test(method)) {
          // Request 形态：用副本读 body，避免消费原对象
          input
            .clone()
            .text()
            .then(function (t) {
              captureRequest(url, method, t, headers);
            })
            .catch(function () {});
        } else {
          captureRequest(url, method, bodyText, headers);
        }
      } catch (e) {}

      var p = nativeFetch.apply(this, arguments);
      try {
        p.then(function (res) {
          captureConn(res);
          tapStream(res);
        }, function () {});
      } catch (e) {}
      return p;
    };
  }

  /* -------------------------------------------------------------- 推送 */

  var PUSH_TIMEOUT = 8000;
  // 服务端要求两个都要：406 "Client must accept both application/json and text/event-stream"
  // 注意：绝不能只发 text/event-stream，那正是上一版自己撞出来的 406。
  var ACCEPT_BOTH = "application/json, text/event-stream";

  /** 把服务端回话压缩成一句人话 */
  function verdict(text, status) {
    if (status === 202 || status === 204) return { tone: "ok", label: "✓ 已受理" };
    if (!text) return { tone: "warn", label: "空响应" };
    var t = String(text).trim();
    if (t.indexOf("data:") === 0) t = t.slice(5).trim();
    try {
      var d = JSON.parse(t);
      if (d.error) {
        var msg = typeof d.error === "string" ? d.error : d.error.message || "";
        if (/accept/i.test(msg) && /event-stream/i.test(msg)) {
          return { tone: "warn", label: "✕ 406 Accept 头不合规" };
        }
        return { tone: "bad", label: "✕ " + (d.error.code || clip(msg, 30) || "error") };
      }
      if (d.result) {
        if (d.result.ok === false) return { tone: "bad", label: "✕ result.ok=false" };
        return { tone: "ok", label: "✓ 已接受" };
      }
    } catch (e) {}
    if (/connection not found/i.test(t)) return { tone: "warn", label: "✕ 连接已失效" };
    if (/not acceptable/i.test(t)) return { tone: "warn", label: "✕ 406 Accept 头不合规" };
    if (/error|reject|invalid|unsupport|denied|forbidden/i.test(t)) return { tone: "bad", label: "✕ " + clip(t, 34) };
    return { tone: "warn", label: clip(t, 34) };
  }

  /**
   * 读响应。带 Accept: text/event-stream 时服务端会以 SSE 回流，
   * 所以不能直接 res.text()（会一直挂着），要读到 id 匹配的那一帧就断开。
   */
  function readResult(res, id) {
    var ct = (res.headers && res.headers.get("content-type")) || "";
    if (ct.indexOf("event-stream") < 0 || !res.body || !res.body.getReader) {
      return res.text().catch(function () {
        return "";
      });
    }
    var reader = res.body.getReader();
    var dec = new TextDecoder();
    var buf = "";
    var last = "";
    return new Promise(function (resolve) {
      var settled = false;
      function finish(text) {
        if (settled) return;
        settled = true;
        try {
          reader.cancel();
        } catch (e) {}
        resolve(text);
      }
      function pump() {
        reader.read().then(
          function (r) {
            if (r.done) return finish(last);
            buf += dec.decode(r.value, { stream: true });
            var lines = buf.split("\n");
            buf = lines.pop() || "";
            for (var i = 0; i < lines.length; i++) {
              var line = lines[i].trim();
              if (line.indexOf("data:") !== 0) continue;
              var payload = line.slice(5).trim();
              if (!payload || payload === "[DONE]") continue;
              last = payload;
              if (payload.indexOf(id) >= 0) return finish(payload);
            }
            pump();
          },
          function () {
            finish(last);
          }
        );
      }
      pump();
    });
  }

  /** 复制页面真实请求头，只把 accept / content-type / content-length 换成我们自己的 */
  function baseHeaders() {
    var headers = Object.assign({}, st.headers || {});
    Object.keys(headers).forEach(function (k) {
      var lk = k.toLowerCase();
      if (lk === "accept" || lk === "content-type" || lk === "content-length" || lk === "acp-connection-id") delete headers[k];
    });
    headers["Content-Type"] = "application/json";
    headers["Accept"] = ACCEPT_BOTH;
    if (st.connId) headers["Acp-Connection-Id"] = st.connId;
    return headers;
  }

  var ID_SEQ = 900000;

  function nextId() {
    ID_SEQ += 1;
    return ID_SEQ;
  }

  /** params 完全照客户端写法 */
  function makeParams(configId, value, withType) {
    var p = { sessionId: st.sessionId, configId: configId };
    if (withType) p.type = "id";
    p.value = value;
    return p;
  }

  function attempt(combo) {
    // 客户端所有 id 都是数字（1/2/3/10/12），字符串 id 会被判 invalid JSON-RPC
    var id = nextId();
    var body = { jsonrpc: "2.0", id: id, method: "session/set_config_option", params: combo.params };
    var headers = baseHeaders();
    st.pending[String(id)] = {
      target: combo.params.value,
      label: (OPTIONS[combo.params.configId] || combo.params.configId) + "=" + combo.params.value,
      at: Date.now()
    };
    // 10 秒还没等到流回执，就提示直接看发消息后的窗口，别干等
    setTimeout(function () {
      if (!st.pending[String(id)]) return;
      delete st.pending[String(id)];
      log((OPTIONS[combo.params.configId] || combo.params.configId) + "=" + combo.params.value + " 没等到流回执", "warn");
    }, 10000);

    var ctrl = new AbortController();
    var timer = setTimeout(function () {
      try {
        ctrl.abort();
      } catch (e) {}
    }, PUSH_TIMEOUT);

    return nativeFetch
      .call(window, combo.ep, {
        method: "POST",
        credentials: "include",
        headers: headers,
        body: JSON.stringify(body),
        signal: ctrl.signal
      })
      .then(function (res) {
        return readResult(res, String(id)).then(function (t) {
          clearTimeout(timer);
          return { status: res.status, text: t, id: id, sentAccept: headers["Accept"], sentBody: JSON.stringify(body) };
        });
      })
      .catch(function (e) {
        clearTimeout(timer);
        var aborted = e && e.name === "AbortError";
        return {
          status: aborted ? "timeout" : "error",
          id: id,
          text: aborted ? "" : String((e && e.message) || e),
          sentAccept: headers["Accept"],
          sentBody: JSON.stringify(body)
        };
      });
  }

  /** 400 / 406 / 415 是"请求形状不对"，换一种写法再试；其他状态说明服务端已经处理了内容 */
  function shapeError(status) {
    return status === 400 || status === 406 || status === 415;
  }

  /** 连接失效：换最新的 Acp-Connection-Id 还能救一次 */
  function goneError(status) {
    return status === 404 || status === 410;
  }

  function buildCombos(configId, value) {
    var eps = [];
    for (var i = 0; i < st.endpoints.length; i++) eps.push(st.endpoints[i].url);
    if (!eps.length && st.endpoint) eps.push(st.endpoint);
    if (!eps.length && st.bootstrap && st.bootstrap.url) {
      eps.push(st.bootstrap.url.replace(/\/acp\/bootstrap\/?$/, "/acp"));
    }
    if (!eps.length) return [];
    var out = [];
    out.push({ ep: eps[0], params: makeParams(configId, value, true), tag: "A 数字id+type" });
    out.push({ ep: eps[0], params: makeParams(configId, value, false), tag: "B 数字id" });
    if (eps[1]) out.push({ ep: eps[1], params: makeParams(configId, value, true), tag: "C 换端点" });
    return out;
  }

  function runCombo(list, i, ctx) {
    if (i >= list.length) {
      log(ctx.target + " 全部组合都被挡在协议层（400/406/415）", "bad");
      st.lastPush = { target: ctx.target, status: "all-shape-errors", text: "", at: Date.now() };
      paint();
      return;
    }
    var c = list[i];
    log(ctx.target + " → 发起");
    attempt(c).then(function (r) {
      if (typeof r.status === "number" && r.status >= 400) delete st.pending[String(r.id)];

      var v = verdict(r.text, r.status);
      st.attempts.unshift({
        tag: c.tag,
        ep: epLabel(c.ep),
        status: r.status,
        text: r.text,
        accept: r.sentAccept,
        body: r.sentBody,
        at: Date.now()
      });
      if (st.attempts.length > 6) st.attempts.length = 6;
      st.lastPush = { target: ctx.target, status: r.status, text: r.text, at: Date.now() };

      var tail = shapeError(r.status) || !r.text ? "" : " · " + clip(r.text, 46);
      log(ctx.target + " " + r.status + " " + v.label + tail, v.tone);

      if (goneError(r.status) && !ctx.retried) {
        ctx.retried = true;
        log("连接已失效，重试中", "warn");
        setTimeout(function () {
          runCombo(list, i, ctx);
        }, 1200);
        return;
      }
      if (shapeError(r.status)) {
        runCombo(list, i + 1, ctx);
      } else {
        if (r.status === 202 || r.status === 204) log("已受理，发一句话看窗口");
        else if (v.tone === "ok") log("配置被接受 → 现在发一句话，看窗口变不变");
        paint();
      }
    });
  }

  var OPTIONS = {
    context_window: "窗口",
    preMessageCompactPct: "压缩"
  };

  function probe(configId, value) {
    if (!st.endpoint && !(st.bootstrap && st.bootstrap.url)) return log("还没抓到 ACP 端点，先发一句话", "warn");
    if (!st.sessionId) return log("还没抓到 sessionId，先发一句话", "warn");
    if (!st.headerCount) log("请求头还没抓到，先发一句话", "warn");

    var list = buildCombos(configId, value);
    if (!list.length) return log("没有可用端点", "bad");
    var label = (OPTIONS[configId] || configId) + "=" + (configId === "context_window" ? fmt(value) : value === "0" ? "关" : value);
    st.lastReceipt = { tone: "warn", label: "待回执" };
    log("开始探测 " + label);
    runCombo(list, 0, { target: label, configId: configId });
  }

  /** 从回执里捞出 context_window 相关数字，用来判断服务端给的是什么档 */
  function windowOf(text) {
    var out = [];
    if (!text) return out;
    var m = /"context_window"\s*:\s*(\{[^{}]*\}|\[[^\]]*\]|"[^"]*"|\d+)/.exec(text);
    if (m) out.push(clip(m[1], 90));
    var m2 = /"supportedLengths"\s*:\s*(\[[^\]]*\])/.exec(text);
    if (m2) out.push("supportedLengths=" + clip(m2[1], 70));
    return out;
  }

  /** 读批量回执：SSE 会持续开着，拿到包含 config / session 的帧或超时就收 */
  function readBatch(res) {
    var ct = (res.headers && res.headers.get("content-type")) || "";
    if (ct.indexOf("event-stream") < 0 || !res.body || !res.body.getReader) {
      return res.text().catch(function () {
        return "";
      });
    }
    var reader = res.body.getReader();
    var dec = new TextDecoder();
    var buf = "";
    var got = [];
    return new Promise(function (resolve) {
      var settled = false;
      function finish() {
        if (settled) return;
        settled = true;
        try {
          reader.cancel();
        } catch (e) {}
        resolve(got.join("\n").slice(0, 1600));
      }
      var guard = setTimeout(finish, 7000);
      function pump() {
        reader.read().then(
          function (r) {
            if (r.done) {
              clearTimeout(guard);
              return finish();
            }
            buf += dec.decode(r.value, { stream: true });
            var lines = buf.split("\n");
            buf = lines.pop() || "";
            for (var i = 0; i < lines.length; i++) {
              var line = lines[i].trim();
              if (line.indexOf("data:") !== 0) continue;
              var payload = line.slice(5).trim();
              if (!payload || payload === "[DONE]") continue;
              got.push(payload);
              if (/"id":\s*12\b|CONFIG_OPTION|\"error\"/i.test(payload)) {
                clearTimeout(guard);
                return finish();
              }
            }
            pump();
          },
          function () {
            clearTimeout(guard);
            finish();
          }
        );
      }
      pump();
    });
  }

  /* ---------------------------------------------------------------- UI */

  var ui = {};

  var CSS = [
    ":host{all:initial}",
    "*{box-sizing:border-box;margin:0;padding:0;font-family:ui-sans-serif,-apple-system,'PingFang SC','Microsoft YaHei',system-ui,sans-serif}",
    ".card{width:min(280px,calc(100vw - 20px));background:#fff;color:#111;border:1px solid rgba(0,0,0,.1);",
    "border-radius:14px;box-shadow:0 10px 30px -8px rgba(0,0,0,.25);overflow:hidden;font-size:12px;line-height:1.5}",
    ".hd{display:flex;align-items:center;gap:6px;padding:8px 10px;cursor:grab;user-select:none;touch-action:none;",
    "background:linear-gradient(180deg,#fafafa,#f3f3f5);border-bottom:1px solid rgba(0,0,0,.06)}",
    ".hd:active{cursor:grabbing}",
    ".dot{width:7px;height:7px;border-radius:50%;background:#f59e0b;flex:none}",
    ".dot.ok{background:#22c55e;box-shadow:0 0 0 3px rgba(34,197,94,.16)}",
    ".ttl{font-weight:600}",
    ".ver{font-size:9.5px;color:#a1a1aa;font-family:ui-monospace,Menlo,monospace;margin-left:1px}",
    ".mini{margin-left:auto;width:18px;height:18px;border:0;border-radius:5px;background:transparent;color:#71717a;cursor:pointer;font-size:13px;line-height:1}",
    ".bd{padding:9px 10px 10px}",
    ".win{display:flex;align-items:baseline;gap:6px;margin-bottom:6px}",
    ".win .n{font-size:20px;font-weight:650;letter-spacing:-.5px;font-variant-numeric:tabular-nums}",
    ".win .u{font-size:10.5px;color:#a1a1aa}",
    ".bar{height:4px;border-radius:2px;background:#eee;overflow:hidden;margin-bottom:8px}",
    ".bar i{display:block;height:100%;background:#8b5cf6;width:0;transition:width .3s}",
    ".acts{display:flex;gap:5px;margin:8px 0 7px}",
    ".acts button{flex:1;padding:6px 0;font-size:11.5px;border-radius:8px;cursor:pointer;",
    "border:1px solid rgba(0,0,0,.12);background:#fff;color:#27272a}",
    ".acts button.pri{background:#8b5cf6;border-color:#8b5cf6;color:#fff;font-weight:600}",
    ".acts button:active{opacity:.7}",
    ".log{list-style:none;max-height:76px;overflow:auto;border-top:1px dashed rgba(0,0,0,.1);padding-top:6px}",
    ".log li{font-size:10px;color:#71717a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:1px 0}",
    ".log li.ok{color:#16a34a}",
    ".log li.bad{color:#dc2626}",
    ".log li.warn{color:#d97706}",
    ".resp{margin-top:6px;padding:6px 7px;background:#fafafa;border:1px solid rgba(0,0,0,.08);border-radius:7px;",
    "font-family:ui-monospace,Menlo,monospace;font-size:9.5px;line-height:1.6;color:#52525b;",
    "max-height:150px;overflow:auto;white-space:pre-wrap;word-break:break-all}",
    ".resp[hidden]{display:none}",
    ".sw{display:flex;align-items:center;gap:5px;font-size:10.5px;color:#71717a;margin:0 0 6px;cursor:pointer}",
    ".sw input{width:12px;height:12px;accent-color:#8b5cf6}",
    ".card.collapsed .bd{display:none}",
    ".card.collapsed{width:auto}",
    "@media (prefers-color-scheme:dark){",
    ".card{background:#1c1c1f;color:#e4e4e7;border-color:rgba(255,255,255,.12);box-shadow:0 10px 30px -8px rgba(0,0,0,.8)}",
    ".hd{background:linear-gradient(180deg,#232327,#1e1e22);border-bottom-color:rgba(255,255,255,.08)}",
    ".bar{background:#2a2a2f}",
    ".acts button{background:#232327;color:#e4e4e7;border-color:rgba(255,255,255,.12)}",
    ".acts button.pri{background:#7c3aed;border-color:#7c3aed}",
    ".log li{color:#a1a1aa}",
    ".resp{background:#232327;border-color:rgba(255,255,255,.1);color:#a1a1aa}",
    "}"
  ].join("");

  var HTML = [
    '<div class="card">',
    '  <div class="hd"><i class="dot"></i><span class="ttl">上下文探针</span>',
    '    <span class="ver">v' + VERSION + "</span>",
    '    <button class="mini" data-act="collapse">–</button></div>',
    '  <div class="bd">',
    '    <div class="win"><span class="n" id="win">，</span><span class="u" id="used">等待消息</span></div>',
    '    <div class="bar"><i id="bar"></i></div>',
    '    <div class="acts">',
    '      <button class="pri" data-act="ctx">上下文</button>',
    '      <button data-act="nocompact">关压缩</button>',
    '      <button data-act="resp">回话</button>',
    '    </div>',
    '    <label class="sw"><input type="checkbox" id="autoEcon"' + (cfg.autoEconomy ? " checked" : "") + '> 自动关经济模式</label>',
    '    <div class="resp" id="resp" hidden></div>',
    '    <ul class="log" id="log"><li>先发一句话，脚本要抓连接信息</li></ul>',
    "  </div>",
    "</div>"
  ].join("");

  /* -------------------------------------------------- 居中的上下文输入弹窗 */

  var MODAL_CSS = [
    ":host{all:initial}",
    "*{box-sizing:border-box;margin:0;padding:0;font-family:ui-sans-serif,-apple-system,'PingFang SC','Microsoft YaHei',system-ui,sans-serif}",
    ".mask{position:fixed;inset:0;z-index:2147483001;display:flex;align-items:center;justify-content:center;",
    "background:rgba(0,0,0,.42);padding:16px}",
    ".box{width:min(300px,100%);background:#fff;color:#111;border-radius:16px;padding:16px;",
    "box-shadow:0 20px 60px -10px rgba(0,0,0,.5);font-size:13px;line-height:1.5}",
    "h3{font-size:14px;font-weight:650;margin-bottom:2px}",
    ".sub{font-size:11px;color:#a1a1aa;margin-bottom:12px}",
    ".presets{display:flex;gap:6px;margin-bottom:12px}",
    ".presets button{flex:1;padding:8px 0;border:1px solid rgba(0,0,0,.12);background:#fff;color:#27272a;",
    "border-radius:9px;font-size:12px;font-weight:600;cursor:pointer}",
    ".presets button.on{background:#ede9fe;border-color:#8b5cf6;color:#6d28d9}",
    ".row{display:flex;align-items:center;gap:8px;margin-bottom:14px}",
    ".row input{flex:1;min-width:0;padding:9px 10px;border:1px solid rgba(0,0,0,.16);border-radius:9px;",
    "font-size:15px;font-variant-numeric:tabular-nums;background:#fff;color:#111;outline:none;-webkit-appearance:none}",
    ".row input:focus{border-color:#8b5cf6;box-shadow:0 0 0 3px rgba(139,92,246,.15)}",
    ".row input::-webkit-inner-spin-button,.row input::-webkit-outer-spin-button{-webkit-appearance:none;margin:0}",
    ".row input{-moz-appearance:textfield}",
    ".row span{font-size:12px;color:#71717a;flex:none}",
    ".foot{display:flex;gap:8px}",
    ".foot button{flex:1;padding:9px 0;border-radius:9px;font-size:12.5px;cursor:pointer;",
    "border:1px solid rgba(0,0,0,.12);background:#fff;color:#27272a}",
    ".foot button.go{background:#8b5cf6;border-color:#8b5cf6;color:#fff;font-weight:600}",
    "@media (prefers-color-scheme:dark){",
    ".box{background:#1c1c1f;color:#e4e4e7;box-shadow:0 20px 60px -10px rgba(0,0,0,.9)}",
    ".presets button,.foot button{background:#232327;color:#e4e4e7;border-color:rgba(255,255,255,.12)}",
    ".presets button.on{background:#3b2a63;border-color:#8b5cf6;color:#ddd6fe}",
    ".foot button.go{background:#7c3aed;border-color:#7c3aed}",
    ".row input{background:#232327;color:#e4e4e7;border-color:rgba(255,255,255,.16)}",
    "}"
  ].join("");

  var MODAL_HTML = [
    '<div class="mask">',
    '  <div class="box">',
    '    <h3>设置上下文窗口</h3>',
    '    <div class="sub">单位 K，1000 = 1M</div>',
    '    <div class="presets">',
    '      <button data-k="300">300K</button>',
    '      <button data-k="600">600K</button>',
    '      <button data-k="1000">1M</button>',
    '    </div>',
    '    <div class="row"><input id="k" type="number" inputmode="numeric" min="1" step="1" placeholder="输入 K 数"><span>K</span></div>',
    '    <div class="foot"><button data-act="cancel">取消</button><button class="go" data-act="ok">确定</button></div>',
    '  </div>',
    '</div>'
  ].join("");

  var modal = null;

  function closeModal() {
    if (modal && modal.host.parentNode) modal.host.parentNode.removeChild(modal.host);
    modal = null;
  }

  function markPreset(k) {
    if (!modal) return;
    var bs = modal.root.querySelectorAll("[data-k]");
    for (var i = 0; i < bs.length; i++) {
      bs[i].classList.toggle("on", Number(bs[i].getAttribute("data-k")) === k);
    }
  }

  function readInput() {
    if (!modal) return null;
    var k = Number(String(modal.input.value || "").trim());
    if (!isFinite(k) || k <= 0) return null;
    return Math.round(k);
  }

  /** 只推 context_window，绝不顺带改压缩 */
  function submitModal(k) {
    if (k == null) {
      log("请输入有效的 K 数", "warn");
      return;
    }
    closeModal();
    probe("context_window", Math.round(k * 1000));
  }

  function openModal() {
    closeModal();
    var host = document.createElement("div");
    host.id = "ctxprobe-modal";
    var root = host.attachShadow ? host.attachShadow({ mode: "open" }) : host;
    root.innerHTML = "<style>" + MODAL_CSS + "</style>" + MODAL_HTML;
    (document.body || document.documentElement).appendChild(host);
    modal = { host: host, root: root, input: root.querySelector("#k") };

    var cur = st.winSize ? Math.max(1, Math.round(st.winSize / 1000)) : 1000;
    modal.input.value = String(cur);
    markPreset(cur);

    root.addEventListener("click", function (e) {
      if (!e.target || !e.target.closest) return;
      var pre = e.target.closest("[data-k]");
      if (pre) {
        var k = Number(pre.getAttribute("data-k"));
        modal.input.value = String(k);
        markPreset(k);
        submitModal(k);          // 预设一点即提交，手机上少一步
        return;
      }
      var btn = e.target.closest("[data-act]");
      if (!btn) return;
      if (btn.getAttribute("data-act") === "cancel") closeModal();
      else submitModal(readInput());
    });
    modal.input.addEventListener("keydown", function (e) {
      if (e.key === "Enter") submitModal(readInput());
    });
    root.querySelector(".mask").addEventListener("click", function (e) {
      if (e.target === this) closeModal();
    });
    setTimeout(function () {
      try {
        if (modal) modal.input.focus();
      } catch (e) {}
    }, 30);
  }

  /* -------------------------------------------------- 挂载与拖动 */

  /** 用 transform 定位，避免拖动时反复触发布局；同时夹在视口内 */
  function applyPos() {
    var w = ui.host.offsetWidth || 280;
    var h = ui.host.offsetHeight || 90;
    var maxX = Math.max(4, innerWidth - w - 4);
    var maxY = Math.max(4, innerHeight - h - 4);
    cfg.x = Math.max(4, Math.min(cfg.x, maxX));
    cfg.y = Math.max(4, Math.min(cfg.y, maxY));
    ui.host.style.transform = "translate3d(" + cfg.x + "px," + cfg.y + "px,0)";
  }

  function mount() {
    if (document.getElementById("ctxprobe-host")) return;
    var host = document.createElement("div");
    host.id = "ctxprobe-host";
    host.style.cssText = "position:fixed;z-index:2147483000;top:0;left:0;";
    var root = host.attachShadow ? host.attachShadow({ mode: "open" }) : host;
    root.innerHTML = "<style>" + CSS + "</style>" + HTML;
    (document.body || document.documentElement).appendChild(host);
    ui = {
      host: host,
      root: root,
      card: root.querySelector(".card"),
      dot: root.querySelector(".dot"),
      win: root.querySelector("#win"),
      used: root.querySelector("#used"),
      bar: root.querySelector("#bar"),
      resp: root.querySelector("#resp"),
      autoEcon: root.querySelector("#autoEcon"),
      log: root.querySelector("#log")
    };
    ui.card.classList.toggle("collapsed", cfg.collapsed);
    root.querySelector('[data-act="collapse"]').textContent = cfg.collapsed ? "+" : "–";
    applyPos();
    bind();
    paint();
    log("探针 v" + VERSION + " 已注入");
    if (cfg.autoEconomy) {
      log("等待页面就绪后自动关闭经济模式");
      autoEconomyWhenReady();
    }
  }

  function renderResp() {
    var head = "";
    if (st.receipts.length) {
      head = st.receipts
        .map(function (r) {
          var t = new Date(r.at).toTimeString().slice(0, 8);
          return t + "  【流回执】id=" + r.id + "  " + r.label + "\n← " + r.text;
        })
        .join("\n\n") + "\n\n，，\n\n";
    }
    if (!st.attempts.length) {
      ui.resp.textContent = head || "还没有推送记录";
      return;
    }
    ui.resp.textContent = head + st.attempts
      .map(function (a) {
        var t = new Date(a.at).toTimeString().slice(0, 8);
        return (
          t + "  " + a.tag + "  HTTP " + a.status + "\n" +
          "→ " + a.ep + "\n" +
          "Accept: " + a.accept + "\n" +
          "→ " + clip(a.body, 220) + "\n" +
          "← " + (a.text || "(空)")
        );
      })
      .join("\n\n，，\n\n");
  }

  function bind() {
    ui.root.addEventListener("click", function (e) {
      if (!e.target || !e.target.closest) return;
      var btn = e.target.closest("[data-act]");
      if (!btn) return;
      var act = btn.getAttribute("data-act");
      if (act === "collapse") {
        cfg.collapsed = !cfg.collapsed;
        ui.card.classList.toggle("collapsed", cfg.collapsed);
        btn.textContent = cfg.collapsed ? "+" : "–";
        saveCfg();
        applyPos();               // 折叠后尺寸变了，位置重新夹一次
      } else if (act === "ctx") {
        openModal();
      } else if (act === "nocompact") {
        probe("preMessageCompactPct", "0");
      } else if (act === "resp") {
        if (ui.resp.hidden) {
          renderResp();
          ui.resp.hidden = false;
        } else {
          ui.resp.hidden = true;
        }
      }
    });
    ui.autoEcon.addEventListener("change", function () {
      cfg.autoEconomy = !!ui.autoEcon.checked;
      saveCfg();
      log(cfg.autoEconomy ? "自动关经济模式已开启" : "自动关经济模式已关闭", cfg.autoEconomy ? "ok" : "warn");
      if (cfg.autoEconomy) closeEconomy();
      paint();
    });
    bindDrag();
  }

  /**
   * 手机拖动：
   *  - touch-action:none 让浏览器别抢手势（这是"拖一半卡住"的主因）；
   *  - setPointerCapture + pointercancel/lostpointercapture 兜底，手指滑出标题栏也不丢；
   *  - 每帧只改 transform，用 rAF 合并多次 move，不触发重排；
   *  - 尺寸只在按下时量一次。
   */
  function bindDrag() {
    var hd = ui.root.querySelector(".hd");
    var drag = null;
    var raf = 0;
    var px = cfg.x, py = cfg.y;

    function flush() {
      raf = 0;
      ui.host.style.transform = "translate3d(" + px + "px," + py + "px,0)";
    }

    hd.addEventListener("pointerdown", function (e) {
      if (e.target.closest("button")) return;
      var w = ui.host.offsetWidth || 280;
      var h = ui.host.offsetHeight || 90;
      drag = {
        sx: e.clientX,
        sy: e.clientY,
        ox: cfg.x,
        oy: cfg.y,
        maxX: Math.max(4, innerWidth - w - 4),
        maxY: Math.max(4, innerHeight - h - 4)
      };
      px = cfg.x;
      py = cfg.y;
      ui.host.style.willChange = "transform";
      try {
        hd.setPointerCapture(e.pointerId);
      } catch (er) {}
      e.preventDefault();
    });

    hd.addEventListener("pointermove", function (e) {
      if (!drag) return;
      px = Math.max(4, Math.min(drag.ox + (e.clientX - drag.sx), drag.maxX));
      py = Math.max(4, Math.min(drag.oy + (e.clientY - drag.sy), drag.maxY));
      if (!raf) raf = requestAnimationFrame(flush);
    });

    function end() {
      if (!drag) return;
      drag = null;
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      flush();
      ui.host.style.willChange = "";
      cfg.x = px;
      cfg.y = py;
      saveCfg();
    }

    hd.addEventListener("pointerup", end);
    hd.addEventListener("pointercancel", end);
    hd.addEventListener("lostpointercapture", end);

    window.addEventListener("resize", function () {
      applyPos();
      saveCfg();
    });
  }

  function paint() {
    if (!ui.win) return;
    ui.win.textContent = fmt(st.winSize);
    var pct = st.winSize && st.used ? Math.min(100, (st.used / st.winSize) * 100) : 0;
    ui.bar.style.width = pct.toFixed(1) + "%";
    var useTxt = st.used ? "已用 " + fmt(st.used) + " · " + pct.toFixed(1) + "%" : "等待消息";
    var econTag = st.economy && st.economy.state === "off" ? " · 经济关" : "";
    ui.used.textContent = useTxt + econTag + (st.lastReceipt ? " · " + st.lastReceipt.label : "");
    ui.dot.className = "dot" + (st.sessionId ? " ok" : "");
    if (st.logs.length) {
      ui.log.innerHTML = st.logs
        .slice(0, 4)
        .map(function (it) {
          var t = new Date(it.at).toTimeString().slice(0, 8);
          return '<li class="' + it.tone + '">' + t + " " + it.text.replace(/[<>]/g, "") + "</li>";
        })
        .join("");
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount, { once: true });
  } else {
    mount();
  }

  window.__CTXPROBE = {
    version: VERSION,
    state: st,
    cfg: cfg,
    probe: probe,
    open: openModal,
    closeEconomy: closeEconomy,
    economyIsOn: economyIsOn,
    logs: function () {
      return st.logs.slice();
    }
  };

  console.log("[ctxprobe] v" + VERSION + " ready");
})();
