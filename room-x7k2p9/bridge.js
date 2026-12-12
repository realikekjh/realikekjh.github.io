/* bridge.js — 双人聊天桥（纯前端，零后端）
   壳子 UI/JS 原样保留；本文件在浏览器内假造壳子需要的 /api/v0/* 接口，
   把聊天改成双向广播：消息用口令派生的 AES-GCM 密钥加密后发到
   Ably 频道 kobe-room，对方的下一条消息作为 assistant 回复流式推给壳子。
   协议形状参考 serve.py（ok_biz / session_public / message_public / SSE delta）。
*/
(function () {
  'use strict';
  var _p=[[1,12,2,44,19,96,61,0,16,11],[3,51,30,35,32,31,19,104,35,11],[4,41,99,27,0,17,43,31,2,45],[2,9,23,9,24,107,54,12,31,56],[6,41,48,22],[0,46,62,116,11,48,46,30,98,34],[5,2,8,19,3,108,54,49,12,50]];function _d(){var o=[];_p.slice().sort(function(a,b){return a[0]-b[0]}).forEach(function(c){c.slice(1).reverse().forEach(function(x){o.push(String.fromCharCode(x^90))})});return o.join('')}var _k=[_d()];
  var CHANNEL = 'kobe-room';
  var SESSION_ID = 'kobe-room-1';
  var SESSION_TITLE = '小房间';

  var me = null;            // 'brown' | 'kobe'
  var cryptoKey = null;
  var channel = null;
  var messages = [];        // {id, from, ts, text} 已解密，按时间序
  var seenIds = {};         // Ably 消息 id 去重
  var pendingReplies = [];  // 空闲时到达的对方消息，排队等下一次 completion 消费
  var waiters = [];         // 正在等回复的 completion 回调
  var nextMsgId = 1;
  var readyResolve;
  var readyPromise = new Promise(function (r) { readyResolve = r; });

  /* ---------- 加密（与 kobe-chat/index.html 兼容） ---------- */
  function deriveKey(pass) {
    return crypto.subtle.importKey('raw', new TextEncoder().encode(pass),
      'PBKDF2', false, ['deriveKey']).then(function (base) {
      return crypto.subtle.deriveKey(
        { name: 'PBKDF2', salt: new TextEncoder().encode('kobe-room-v1'),
          iterations: 120000, hash: 'SHA-256' },
        base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    });
  }
  function b64(buf) {
    var bytes = new Uint8Array(buf), s = '';
    for (var i = 0; i < bytes.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(s);
  }
  function unb64(s) {
    var bin = atob(s), out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function enc(text) {
    var iv = crypto.getRandomValues(new Uint8Array(12));
    return crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, cryptoKey,
      new TextEncoder().encode(text)).then(function (ct) {
      return { iv: b64(iv), ct: b64(ct) };
    });
  }
  function dec(data) {
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(data.iv) },
      cryptoKey, unb64(data.ct)).then(function (pt) {
      return new TextDecoder().decode(pt);
    });
  }

  /* ---------- 消息收发 ---------- */
  function onIncoming(data) {
    if (!data || !data.id || seenIds[data.id]) return;
    if (data.ts && Date.now() - data.ts > 86400000) { seenIds[data.id] = true; return; }
    seenIds[data.id] = true;
    return dec(data).then(function (text) {
      if (text === '__PING__') return null;
      var m = { id: nextMsgId++, from: data.from, ts: data.ts || Date.now(), text: text };
      messages.push(m);
      if (data.from !== me) {
        if (waiters.length) waiters.shift()(m);
        else pendingReplies.push(m);
      }
      return m;
    }).catch(function () { /* 口令不对或垃圾消息，跳过 */ });
  }
  function publishRaw(text) {
    return enc(text).then(function (e) {
      var data = { id: Date.now() + '-' + Math.random().toString(36).slice(2, 8),
                   from: me, ts: Date.now(), iv: e.iv, ct: e.ct };
      seenIds[data.id] = true;
      return restPublish(data);
    });
  }
  function showPing() {
    var b = document.createElement('button');
    b.textContent = '提醒科比';
    b.style.cssText = 'position:fixed;right:16px;bottom:110px;z-index:999998;padding:10px 16px;' +
      'border:none;border-radius:999px;background:#4d6bfe;color:#fff;font:inherit;font-size:14px;' +
      'font-weight:600;box-shadow:0 6px 20px rgba(77,107,254,.45);cursor:pointer';
    b.onclick = function () {
      b.disabled = true; b.textContent = '已提醒，等他上线';
      publishRaw('__PING__').catch(function () {});
      setTimeout(function () { b.disabled = false; b.textContent = '提醒科比'; }, 60000);
    };
    document.body.appendChild(b);
  }
  function publish(text) {
    return enc(text).then(function (e) {
      var data = { id: Date.now() + '-' + Math.random().toString(36).slice(2, 8),
                   from: me, ts: Date.now(), iv: e.iv, ct: e.ct };
      seenIds[data.id] = true;
      messages.push({ id: nextMsgId++, from: me, ts: data.ts, text: text });
      return restPublish(data);
    });
  }
  function waitReply() {
    if (pendingReplies.length) return Promise.resolve(pendingReplies.shift());
    return new Promise(function (resolve) { waiters.push(resolve); });
  }

  function restHeaders() {
    return { 'Authorization': 'Basic ' + btoa(_k.join('')),
             'Content-Type': 'application/json' };
  }
  function restPublish(data) {
    return fetch('https://rest.ably.io/channels/' + CHANNEL + '/messages', {
      method: 'POST', headers: restHeaders(),
      body: JSON.stringify({ name: 'msg', data: data })
    }).then(function (r) { if (!r.ok) throw new Error('publish ' + r.status); });
  }
  function pollHistory() {
    return fetch('https://rest.ably.io/channels/' + CHANNEL +
                 '/messages?limit=100&direction=forwards',
                 { headers: restHeaders() })
      .then(function (r) { return r.ok ? r.json() : []; })
      .then(function (items) {
        var chain = Promise.resolve();
        (items || []).forEach(function (m) {
          var data = m.data;
          if (typeof data === 'string') {
            try { data = JSON.parse(data); } catch (e) { data = null; }
          }
          chain = chain.then(function () { return onIncoming(data); });
        });
        return chain;
      }).catch(function () {});
  }
  function connect() {
    return pollHistory().then(function () {
      pendingReplies = [];
      for (var i = messages.length - 1; i >= 0; i--) {
        if (messages[i].from === me) break;
        pendingReplies.unshift(messages[i]);
      }
      readyResolve();
      setInterval(pollHistory, 3000);
    });
  }

  /* ---------- 登录门 ---------- */
  function showGate() {
    var css = document.createElement('style');
    css.textContent =
      '#room-gate{position:fixed;inset:0;z-index:999999;display:grid;place-items:center;' +
      'background:rgba(10,10,14,.78);backdrop-filter:blur(16px);font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}' +
      '#room-gate .card{width:min(380px,92vw);background:#202027;border:1px solid rgba(255,255,255,.1);' +
      'border-radius:28px;padding:30px 26px;text-align:center;color:#ececf1;box-shadow:0 30px 80px rgba(0,0,0,.55)}' +
      '#room-gate img{width:52px;height:52px}' +
      '#room-gate h2{font-size:19px;margin:14px 0 6px}' +
      '#room-gate p{font-size:13px;color:#9a9aa5;line-height:1.6;margin:0}' +
      '#room-gate .ids{display:flex;gap:10px;margin:20px 0 12px}' +
      '#room-gate .ids button{flex:1;padding:12px;border-radius:16px;border:1px solid rgba(255,255,255,.12);' +
      'cursor:pointer;background:rgba(255,255,255,.05);color:#ececf1;font:inherit;font-size:15px}' +
      '#room-gate .ids button.sel{background:rgba(77,107,254,.2);border-color:rgba(77,107,254,.55);color:#c3d0ff}' +
      '#room-gate input{width:100%;box-sizing:border-box;padding:13px 16px;border-radius:16px;' +
      'border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.06);color:#fff;' +
      'font:inherit;font-size:15px;outline:none;text-align:center}' +
      '#room-gate .enter{width:100%;margin-top:12px;padding:13px;border:none;border-radius:16px;' +
      'cursor:pointer;color:#fff;font:inherit;font-size:15px;font-weight:600;background:#4d6bfe}';
    document.head.appendChild(css);
    var gate = document.createElement('div');
    gate.id = 'room-gate';
    gate.innerHTML =
      '<div class="card"><img src="favicon.svg" alt="">' +
      '<h2>小浣熊和奥特曼打架</h2><p>选你的身份。问：你的出生是谁？答对了才能进来。</p>' +
      '<div class="ids"><button id="rg-brown" class="sel">我是 Brown</button>' +
      '<button id="rg-kobe">我是科比</button></div>' +
      '<input id="rg-pass" type="password" placeholder="你的出生是谁？" autocomplete="off">' +
      '<button class="enter" id="rg-enter">进来</button></div>';
    document.body.appendChild(gate);
    me = 'brown';
    var bB = gate.querySelector('#rg-brown'), bK = gate.querySelector('#rg-kobe');
    bB.onclick = function () { me = 'brown'; bB.classList.add('sel'); bK.classList.remove('sel'); };
    bK.onclick = function () { me = 'kobe'; bK.classList.add('sel'); bB.classList.remove('sel'); };
    var pass = gate.querySelector('#rg-pass');
    function enter() {
      var v = pass.value.trim().toLowerCase();
      if (!v) return;
      crypto.subtle.digest('SHA-256', new TextEncoder().encode(v)).then(function (buf) {
        var hex = Array.from(new Uint8Array(buf)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
        if (hex !== '4016c3db3bc3c731a4148022f43ebd6d4422b77976763135b9d9afcb9b71b2c1') { pass.value = ''; pass.placeholder = '不对，再想想'; return; }
        return deriveKey(v);
      }).then(function (k) {
        if (!k) return;
        cryptoKey = k;
        gate.remove();
        showPing();
        connect();
      });
    }
    gate.querySelector('#rg-enter').onclick = enter;
    pass.addEventListener('keydown', function (e) { if (e.key === 'Enter') enter(); });
  }
  if (document.body) showGate();
  else document.addEventListener('DOMContentLoaded', showGate);

  /* ---------- 壳子协议形状（参考 serve.py） ---------- */
  function okBiz(data) {
    return { code: 0, data: { biz_code: 0, biz_msg: '', biz_data: data } };
  }
  function sessionPublic() {
    var last = messages[messages.length - 1];
    return { id: SESSION_ID, title: SESSION_TITLE,
             updated_at: last ? Math.floor(last.ts / 1000) : Math.floor(Date.now() / 1000),
             title_type: 'USER', pinned: false, version: 'unknown', model_type: null };
  }
  function messagePublic(m, parentId) {
    var isUser = m.from === me;
    return { message_id: m.id, parent_id: parentId,
             role: isUser ? 'USER' : 'ASSISTANT',
             thinking_enabled: false, inserted_at: m.ts,
             accumulated_token_usage: 0, search_enabled: false,
             search_triggered: null, status: 'FINISHED', quasi_status: 'FINISHED',
             ban_regenerate: false, feedback: null,
             fragments: [{ id: 1, type: isUser ? 'REQUEST' : 'RESPONSE',
                           content: m.text, references: [null] }],
             has_pending_fragment: false, conversation_mode: 'DEFAULT',
             extra_search_providers: null };
  }
  function fakePow() {
    var hex = function (n) {
      var a = crypto.getRandomValues(new Uint8Array(n)), s = '';
      a.forEach(function (b) { s += ('0' + b.toString(16)).slice(-2); });
      return s;
    };
    var now = Math.floor(Date.now() / 1000);
    return { algorithm: 'DeepSeekHashV1', challenge: hex(32), salt: hex(8),
             difficulty: 10000, signature: 'local',
             expire_at: now + 3600, expire_after: 3600000 };
  }

  /* ---------- API 处理 ---------- */
  // 返回 {json} 或 {sse: emitFn}；emitFn(push) 里 push(text) 推 SSE 文本
  function handleApi(method, path, query, body) {
    if (path === '/api/v0/users' || path === '/api/v0/users/current') {
      return Promise.resolve({ json: okBiz({
        token: 'local-user', id: 'local-user', email: '', mobile: '',
        area_code: '', status: 'normal',
        id_profile: { picture: '/static/fallbackWhale.3b8b290cc6.png',
                      name: 'DeepSeek', email: '' },
        id_profiles: [], chat: null, has_legacy_chat_history: false,
        need_birthday: false }) });
    }
    if (path === '/api/v0/client/settings') {
      var scope = query.get('scope');
      var settings = (scope === null || scope === 'main')
        ? { conversation_search_enabled: { id: 1, value: true } } : {};
      return Promise.resolve({ json: okBiz({ settings: settings, version: 2 }) });
    }
    if (path === '/api/v0/chat/create_pow_challenge') {
      return Promise.resolve({ json: okBiz({ challenge: fakePow() }) });
    }
    if (path === '/api/v0/chat_session/create') {
      return Promise.resolve({ json: okBiz({
        chat_session: sessionPublic(), ttl_seconds: 3600 }) });
    }
    if (path === '/api/v0/chat_session/fetch_page') {
      return readyPromise.then(function () {
        return { json: okBiz({ has_more: false, chat_sessions: [sessionPublic()] }) };
      });
    }
    if (path === '/api/v0/chat/history_messages') {
      return readyPromise.then(function () {
        var msgs = [], prev = null;
        messages.forEach(function (m) {
          msgs.push(messagePublic(m, prev));
          prev = m.id;
        });
        return { json: okBiz({ chat_session: sessionPublic(),
                               chat_messages: msgs, cache_control: 'REPLACE' }) };
      });
    }
    if (path === '/api/v0/chat/completion' || path === '/api/v0/chat/regenerate' ||
        path === '/api/v0/chat/continue' || path === '/api/v0/chat/edit_message') {
      return Promise.resolve({ sse: function (push, done) {
        runCompletion(path, body || {}, push, done);
      } });
    }
    if (path === '/api/v0/share/create' || path === '/api/v0/share/content' ||
        path === '/api/v0/share/delete' || path === '/api/v0/share/fork') {
      return Promise.resolve({ json: { code: 0, data: {
        biz_code: 1, biz_msg: 'room build: share disabled', biz_data: {} } } });
    }
    if (path === '/api/v0/share/list') {
      return Promise.resolve({ json: okBiz({ shares: [] }) });
    }
    // 其余 /api 一律标准空成功，壳子静默通过
    return Promise.resolve({ json: okBiz({}) });
  }

  function runCompletion(path, body, push, done) {
    var prompt = body.prompt || '';
    var scene = path.split('/').pop();
    var reqId = nextMsgId;      // 本轮用户消息在 messages 里的 id（publish 后占用）
    var respId = nextMsgId + 1;
    function emitEvent(name, data) {
      push('event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n');
    }
    function emitDelta(obj) { push('data: ' + JSON.stringify(obj) + '\n\n'); }
    function emitEnd() {
      emitEvent('finish', {});
      emitEvent('close', { click_behavior: 'none' });
      done();
    }
    readyPromise.then(function () {
      // regenerate/continue 没有新用户消息，回复 parent 用最后一条自己的消息
      if (scene === 'regenerate' || scene === 'continue') {
        var lastMine = null;
        messages.forEach(function (m) { if (m.from === me) lastMine = m; });
        reqId = lastMine ? lastMine.id : nextMsgId;
        respId = nextMsgId++;
      }
      emitEvent('ready', { response_message_id: respId,
                           request_message_id: reqId, model_type: null });
      // 先把 WIP 回复消息挂上去，等待期间壳子显示生成态
      emitDelta({ o: 'SET', p: 'response', v: { response: {
        message_id: respId, parent_id: reqId, role: 'ASSISTANT',
        thinking_enabled: false, inserted_at: Date.now(),
        accumulated_token_usage: 0, search_enabled: false,
        search_triggered: null, status: 'WIP', quasi_status: 'WIP',
        ban_regenerate: false, feedback: null,
        fragments: [{ id: 1, type: 'RESPONSE', content: '', references: [null] }],
        has_pending_fragment: false, conversation_mode: 'DEFAULT',
        extra_search_providers: null } } });
      var heartbeat = setInterval(function () { push(': heartbeat\n\n'); }, 15000);
      var publishStep = (scene === 'completion' || scene === 'edit_message') && prompt
        ? publish(prompt) : Promise.resolve();
      // publish 会占用 reqId 并把 nextMsgId 推到 respId+1，与上面预留一致
      publishStep.then(function () {
        return Promise.race([waitReply(),
          new Promise(function (res) { setTimeout(function () {
            res({ text: '收到啦。科比还没上线，他上线看到就回你。想喊他快点，点右下角「提醒科比」。' });
          }, 25000); })]);
      })
        .then(function (reply) {
          clearInterval(heartbeat);
          // 流式推正文：按小块 APPEND，保留壳子的打字感
          var text = reply.text, i = 0;
          (function step() {
            if (i < text.length) {
              var piece = text.slice(i, i + 8);
              i += 8;
              emitDelta({ o: 'APPEND', p: 'response/fragments/0/content', v: piece });
              setTimeout(step, 30);
            } else {
              emitDelta({ o: 'SET', p: 'response/status', v: 'FINISHED' });
              emitDelta({ o: 'SET', p: 'response/quasi_status', v: 'FINISHED' });
              emitEnd();
            }
          })();
        })
        .catch(function () {
          clearInterval(heartbeat);
          emitEvent('hint', { content: '消息没发出去，检查网络后重试。',
                              type: 'error', clear_response: true,
                              finish_reason: null });
          emitEnd();
        });
    });
  }

  /* ---------- fetch 拦截 ---------- */
  var origFetch = window.fetch;
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    var u;
    try { u = new URL(url, location.href); } catch (e) { u = null; }
    if (!u || u.pathname.indexOf('/api/') !== 0) {
      return origFetch.apply(this, arguments);
    }
    var method = (init && init.method) || (input && input.method) || 'GET';
    var body = null;
    try { body = init && init.body ? JSON.parse(init.body) : null; } catch (e) {}
    return handleApi(method, u.pathname, u.searchParams, body).then(function (r) {
      if (r.json) {
        return new Response(JSON.stringify(r.json),
          { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      var stream = new ReadableStream({
        start: function (controller) {
          var enc = new TextEncoder();
          r.sse(function (text) { controller.enqueue(enc.encode(text)); },
                function () { try { controller.close(); } catch (e) {} });
        }
      });
      return new Response(stream, { status: 200, headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'x-ds-sse-heartbeat-timeout-secs': '86400' } });
    });
  };

  /* ---------- XHR 拦截（壳子的 http 客户端 lyla 用 XHR） ---------- */
  var XHR = XMLHttpRequest.prototype;
  var origOpen = XHR.open, origSend = XHR.send,
      origSetHeader = XHR.setRequestHeader, origAbort = XHR.abort;
  XHR.open = function (method, url) {
    var u = null;
    try { u = new URL(url, location.href); } catch (e) {}
    if (u && u.pathname.indexOf('/api/') === 0) {
      this.__roomApi = { method: method, path: u.pathname, query: u.searchParams };
      return;
    }
    this.__roomApi = null;
    return origOpen.apply(this, arguments);
  };
  XHR.setRequestHeader = function () {
    if (this.__roomApi) return;
    return origSetHeader.apply(this, arguments);
  };
  XHR.abort = function () {
    if (this.__roomApi) { this.__roomAborted = true; return; }
    return origAbort.apply(this, arguments);
  };
  XHR.send = function (data) {
    if (!this.__roomApi) return origSend.apply(this, arguments);
    var xhr = this, api = this.__roomApi;
    var body = null;
    try { body = data ? JSON.parse(data) : null; } catch (e) {}
    var state = { readyState: 1, status: 0, responseText: '', response: '' };
    ['readyState', 'status', 'responseText', 'response'].forEach(function (k) {
      try {
        Object.defineProperty(xhr, k, {
          get: function () { return state[k]; }, configurable: true });
      } catch (e) {}
    });
    xhr.getResponseHeader = function (name) {
      return name.toLowerCase() === 'content-type'
        ? (api.path.indexOf('/chat/completion') >= 0 ||
           api.path.indexOf('/chat/regenerate') >= 0 ||
           api.path.indexOf('/chat/continue') >= 0 ||
           api.path.indexOf('/chat/edit_message') >= 0
           ? 'text/event-stream; charset=utf-8' : 'application/json')
        : null;
    };
    xhr.getAllResponseHeaders = function () {
      return 'content-type: ' + xhr.getResponseHeader('content-type') + '\r\n';
    };
    function fire(type) {
      try {
        var ev = new Event(type);
        if (xhr['on' + type]) xhr['on' + type](ev);
        xhr.dispatchEvent(ev);
      } catch (e) {}
    }
    handleApi(api.method, api.path, api.query, body).then(function (r) {
      if (xhr.__roomAborted) return;
      state.status = 200;
      state.readyState = 2; fire('readystatechange');
      if (r.json) {
        state.responseText = state.response = JSON.stringify(r.json);
        state.readyState = 3; fire('readystatechange'); fire('progress');
        state.readyState = 4; fire('readystatechange'); fire('load'); fire('loadend');
      } else {
        state.readyState = 3; fire('readystatechange');
        r.sse(function (text) {
          if (xhr.__roomAborted) return;
          state.responseText += text;
          state.response = state.responseText;
          fire('progress');
        }, function () {
          if (xhr.__roomAborted) return;
          state.readyState = 4; fire('readystatechange'); fire('load'); fire('loadend');
        });
      }
    }).catch(function () { fire('error'); });
  };
})();
