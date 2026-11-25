// 扫码分享 —— 主进程网络层。
// 把某一条笔记变成局域网里的一个网页地址：同一个 WiFi 下的手机/平板用浏览器打开，
// 就能看、能改，对方什么都不用装。
//
// 和 sync.js 的分工一样，这里只是"一根网线"：
//   · 起一个 HTTP 服务，吐出手机端页面、笔记 JSON、图片
//   · 起一个 WebSocket，把桌面端的改动实时推给手机
//   · 手机改完往回传，原样交给渲染层去合并（LWW / 冲突副本那套逻辑全在渲染层）
// 它不碰 electron，也不碰数据文件 —— 内容由渲染层 push 进来，改动由事件 emit 出去。
// 这样既不重复一份真相，也方便单独跑起来测。
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { WebSocketServer } = require('ws');

const MAX_BODY = 64 * 1024 * 1024;   // 一条带图的笔记上限，超了直接拒收
const IMAGE_KEEP = 40;               // 单条分享最多留多少张图的副本（见 _pruneImages）
const PAGE_FILE = path.join(__dirname, 'share-page.html');

// ---- 局域网地址：挑出手机真正连得上的那些 ----
// 虚拟网卡（VPN / 虚拟机 / Docker）的地址往往是通的但手机根本到不了，所以要排到后面。
const VIRTUAL_IF = /^(utun|tun|tap|ppp|ipsec|bridge|vmnet|vboxnet|veth|docker|awdl|llw)/i;
function scoreAddress(ip, name) {
  if (/^169\.254\./.test(ip)) return -10;             // 自分配地址，没有真正联网
  let s = 0;
  if (/^192\.168\./.test(ip)) s = 30;                 // 家用路由器最常见
  else if (/^10\./.test(ip)) s = 20;
  else if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) s = 20;
  else s = 5;                                          // 公网地址：能用但多半不是你要的
  if (VIRTUAL_IF.test(name)) s -= 25;
  return s;
}
function lanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  Object.keys(ifaces).forEach((name) => {
    (ifaces[name] || []).forEach((a) => {
      const fam = a.family;
      if (fam !== 'IPv4' && fam !== 4) return;
      if (a.internal) return;
      out.push({ name, address: a.address, score: scoreAddress(a.address, name) });
    });
  });
  out.sort((a, b) => b.score - a.score);
  return out.filter((a) => a.score > -10);
}

// 按设备 ID 推出一个固定端口：重启之后地址不变，之前扫过的页面刷新一下还能用。
// 和 sync.js 用的是不同的散列，正常不会撞上；真撞上了 _listen 会自动退回随机端口。
function stablePort(seed) {
  let h = 2166136261;
  const s = String(seed || 'qingji');
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return 20000 + (h % 30000);
}

const newToken = () => crypto.randomBytes(16).toString('hex');
function tokenEq(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

// ---- 图片外置 ----
// 笔记里的图片是内联 base64 的，一张截图就能有好几 MB。整段 HTML 直接甩给手机，
// 页面要等几兆传完才出字。所以把 <img src="data:..."> 换成 /i/<hash> 的地址：
// 文字立刻就到，图片单独懒加载，而且带 hash 可以被浏览器永久缓存。
const DATA_IMG_RE = /(<img\b[^>]*?\bsrc\s*=\s*")(data:[^"]+)(")/gi;
const EXT_IMG_RE = /(<img\b[^>]*?\bsrc\s*=\s*")\/i\/([0-9a-f]{24})(?:\?[^"]*)?(")/gi;

function externalize(html, token, images) {
  return String(html || '').replace(DATA_IMG_RE, (m, pre, url, post) => {
    const hash = crypto.createHash('sha1').update(url).digest('hex').slice(0, 24);
    if (!images.has(hash)) images.set(hash, url);
    return pre + '/i/' + hash + '?k=' + token + post;
  });
}
function internalize(html, images) {
  return String(html || '').replace(EXT_IMG_RE, (m, pre, hash, post) => {
    const url = images.get(hash);
    return url ? pre + url + post : m;
  });
}
// data:image/png;base64,xxxx → { mime, buf }
function decodeDataUrl(url) {
  const m = /^data:([^;,]+)(;base64)?,([\s\S]*)$/.exec(String(url || ''));
  if (!m) return null;
  const mime = /^image\//.test(m[1]) ? m[1] : 'application/octet-stream';
  try {
    return { mime, buf: m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'utf8') };
  } catch (_) { return null; }
}

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

class ShareService extends EventEmitter {
  constructor() {
    super();
    this.deviceId = '';
    this.server = null;
    this.wss = null;
    this.port = 0;
    this.shares = new Map();   // noteId -> { token, title, content, syncTs, trashed, images, sockets }
    this.imageCache = new Map(); // hash -> { mime, buf } 解码结果，避免每次请求都 base64 解一遍
    this.pageTpl = null;
  }

  configure(cfg) { this.deviceId = (cfg && cfg.deviceId) || this.deviceId; }

  // ---- 开始分享一条笔记 ----
  start(note) {
    if (!note || !note.id) return { ok: false, error: '没有可分享的备忘录' };
    return this._ensureServer().then(() => {
      let sh = this.shares.get(note.id);
      if (!sh) {
        sh = { token: newToken(), images: new Map(), sockets: new Set(), since: Date.now() };
        this.shares.set(note.id, sh);
      }
      this._fill(sh, note);
      this._emitStatus();
      return Object.assign({ ok: true }, this._shareInfo(note.id));
    }).catch((e) => ({ ok: false, error: e && e.message ? e.message : String(e) }));
  }

  stop(noteId) {
    const sh = this.shares.get(noteId);
    if (sh) {
      sh.sockets.forEach((ws) => { try { ws.close(4001, 'share stopped'); } catch (_) {} });
      sh.images.forEach((_v, hash) => this.imageCache.delete(hash));
      this.shares.delete(noteId);
    }
    if (!this.shares.size) this._stopServer();
    this._emitStatus();
    return this.status();
  }

  stopAll() {
    Array.from(this.shares.keys()).forEach((id) => {
      const sh = this.shares.get(id);
      sh.sockets.forEach((ws) => { try { ws.close(4001, 'share stopped'); } catch (_) {} });
    });
    this.shares.clear();
    this.imageCache.clear();
    this._stopServer();
    this._emitStatus();
    return this.status();
  }

  // ---- 渲染层推来的最新内容 ----
  update(note) {
    if (!note || !note.id) return;
    const sh = this.shares.get(note.id);
    if (!sh) return;
    if (note.deleted) { this.stop(note.id); return; }   // 笔记被删了，分享自动失效
    const before = sh.content;
    this._fill(sh, note);
    if (sh.content === before && sh.trashed === !!note.trashed) return;  // 没变就别打扰手机
    const msg = JSON.stringify({ type: 'note', content: sh.content, title: sh.title, syncTs: sh.syncTs, trashed: sh.trashed });
    sh.sockets.forEach((ws) => {
      if (ws.readyState !== 1) return;
      if (ws._lastPost && ws._lastPost === sh.content) return;  // 别把手机自己刚发的内容再回推一遍
      try { ws.send(msg); } catch (_) {}
    });
  }

  _fill(sh, note) {
    sh.title = String(note.title || '').slice(0, 120);
    sh.content = externalize(note.content, sh.token, sh.images);
    sh.syncTs = note.syncTs || note.updatedAt || Date.now();
    sh.trashed = !!note.trashed;
    this._pruneImages(sh);
  }

  // 分享期间每换一张图，老的那份还留在 images 里（手机可能还拿着它的地址）。
  // 一般没几张，但要是有人对着一条笔记反复换截图，几十兆就悄悄挂住了。
  // 所以攒够一定数量就清一遍 —— 但只清"当前内容里没有、也没有哪台手机正拿着"的那些，
  // 不然手机把旧地址传回来会解不开，/i/xxx 这种路径就会原样写进笔记里，变成永久坏图。
  _pruneImages(sh) {
    if (sh.images.size <= IMAGE_KEEP) return;
    const alive = new Set();
    const collect = (html) => {
      EXT_IMG_RE.lastIndex = 0;
      let m;
      while ((m = EXT_IMG_RE.exec(String(html || '')))) alive.add(m[2]);
    };
    collect(sh.content);
    sh.sockets.forEach((ws) => { if (ws._lastPost) collect(ws._lastPost); });
    Array.from(sh.images.keys()).forEach((hash) => {   // Map 按插入顺序，先丢最老的
      if (sh.images.size <= IMAGE_KEEP || alive.has(hash)) return;
      sh.images.delete(hash);
      this.imageCache.delete(hash);
    });
  }

  _shareInfo(noteId) {
    const sh = this.shares.get(noteId);
    if (!sh) return null;
    const addrs = lanAddresses();
    const link = (ip) => 'http://' + ip + ':' + this.port + '/n/' + noteId + '?k=' + sh.token;
    return {
      noteId, token: sh.token, port: this.port, title: sh.title,
      url: addrs.length ? link(addrs[0].address) : '',
      urls: addrs.map((a) => ({ name: a.name, address: a.address, url: link(a.address) })),
      viewers: sh.sockets.size, since: sh.since
    };
  }

  status() {
    return {
      port: this.port,
      running: !!this.server,
      shares: Array.from(this.shares.keys()).map((id) => this._shareInfo(id)).filter(Boolean)
    };
  }
  _emitStatus() { this.emit('status', this.status()); }

  // ---- HTTP / WebSocket ----
  _ensureServer() {
    if (this.server) return Promise.resolve();
    return this._listen(stablePort(this.deviceId)).catch((e) => {
      if (e && e.code === 'EADDRINUSE') return this._listen(0);   // 端口被占就随便要一个
      throw e;
    });
  }

  _listen(port) {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => this._onRequest(req, res));
      const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY });
      server.on('upgrade', (req, socket, head) => this._onUpgrade(wss, req, socket, head));
      const onErr = (e) => { server.removeListener('listening', onOk); try { server.close(); } catch (_) {} reject(e); };
      const onOk = () => {
        server.removeListener('error', onErr);
        // 起来之后再出错（网络抖动等）不能让整个应用倒下 —— 记日志，继续跑
        server.on('error', (err) => console.log('[share] 服务出错：' + (err && err.message)));
        this.server = server;
        this.wss = wss;
        this.port = server.address().port;
        console.log('[share] 分享服务已启动，端口 ' + this.port);
        resolve();
      };
      server.once('error', onErr);
      server.once('listening', onOk);
      server.listen(port, '0.0.0.0');   // 要让局域网里的手机连得上，不能只听 127.0.0.1
    });
  }

  _stopServer() {
    if (this.wss) { try { this.wss.close(); } catch (_) {} this.wss = null; }
    if (this.server) {
      try { this.server.close(); } catch (_) {}
      this.server = null;
      console.log('[share] 分享服务已停止');
    }
    this.port = 0;
  }

  // 只接受用 IP（或 localhost）直连。
  // 防 DNS 重绑定：外面的网页把一个域名解析到你的内网 IP，就能借用户的浏览器来敲这个服务。
  // token 已经挡住了内容，这里再加一道，便宜且有效。
  _hostOk(req) {
    const raw = String(req.headers.host || '');
    const h = raw.replace(/:\d+$/, '').replace(/^\[/, '').replace(/\]$/, '');
    return h === 'localhost' || /^[\d.]+$/.test(h) || /^[0-9a-fA-F:]+$/.test(h);
  }

  _auth(url) {
    const id = url.searchParams.get('id') || (/^\/n\/([^/?]+)/.exec(url.pathname) || [])[1] || '';
    const sh = this.shares.get(decodeURIComponent(id));
    if (!sh) return null;
    return tokenEq(url.searchParams.get('k'), sh.token) ? { noteId: decodeURIComponent(id), sh } : null;
  }

  _onRequest(req, res) {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch (_) { return send(res, 400, 'text/plain', '坏请求'); }
    if (!this._hostOk(req)) return send(res, 403, 'text/plain', '只能用 IP 地址直接访问');

    const p = url.pathname;
    if (p === '/favicon.ico') return send(res, 204, 'text/plain', '');

    // 图片：/i/<hash>?k=<token>
    const img = /^\/i\/([0-9a-f]{24})$/.exec(p);
    if (img) return this._serveImage(res, url, img[1]);

    // 页面：/n/<noteId>?k=<token>
    if (/^\/n\//.test(p)) {
      const a = this._auth(url);
      if (!a) return send(res, 404, 'text/html; charset=utf-8', denyPage());
      return this._servePage(res, a);
    }

    if (p === '/api/note') {
      const a = this._auth(url);
      if (!a) return sendJson(res, 404, { error: '这个分享已经停止了' });
      if (req.method === 'GET') {
        return sendJson(res, 200, {
          id: a.noteId, title: a.sh.title, content: a.sh.content,
          syncTs: a.sh.syncTs, trashed: a.sh.trashed
        });
      }
      if (req.method === 'POST') return this._saveFromWeb(req, res, a);
      return sendJson(res, 405, { error: '不支持的方法' });
    }

    send(res, 404, 'text/plain', '没有这个页面');
  }

  _serveImage(res, url, hash) {
    // 图片也要验 token，否则知道 hash 就能直接取图
    let sh = null;
    const k = url.searchParams.get('k');
    this.shares.forEach((s) => { if (!sh && s.images.has(hash) && tokenEq(k, s.token)) sh = s; });
    if (!sh) return send(res, 404, 'text/plain', '图片不存在');
    let cached = this.imageCache.get(hash);
    if (!cached) {
      cached = decodeDataUrl(sh.images.get(hash));
      if (!cached) return send(res, 404, 'text/plain', '图片损坏');
      this.imageCache.set(hash, cached);
    }
    res.writeHead(200, {
      'Content-Type': cached.mime,
      'Content-Length': cached.buf.length,
      'Cache-Control': 'private, max-age=31536000, immutable',   // 地址带 hash，内容永不变
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer'
    });
    res.end(cached.buf);
  }

  _servePage(res, a) {
    if (!this.pageTpl) {
      try { this.pageTpl = fs.readFileSync(PAGE_FILE, 'utf8'); }
      catch (e) { return send(res, 500, 'text/plain', '页面模板缺失'); }
    }
    const nonce = crypto.randomBytes(12).toString('base64');
    // 注意两种上下文要用两套转义：
    // 页面里的标题走 HTML 转义；而 <script> 里的那两个常量必须用 JSON 字面量 ——
    // script 标签内部 HTML 实体是不解码的，拿 &#39; 当转义等于没转义。
    const html = this.pageTpl
      .replace(/\{\{NONCE\}\}/g, nonce)
      .replace(/'\{\{NOTE_ID\}\}'/g, JSON.stringify(a.noteId))
      .replace(/'\{\{TOKEN\}\}'/g, JSON.stringify(a.sh.token))
      .replace(/\{\{NOTE_ID\}\}/g, esc(a.noteId))
      .replace(/\{\{TOKEN\}\}/g, esc(a.sh.token))
      .replace(/\{\{TITLE\}\}/g, esc(a.sh.title || '轻记'));
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',   // 别让 token 跟着 Referer 跑出去
      'Content-Security-Policy':
        "default-src 'none'; img-src 'self' data:; style-src 'nonce-" + nonce + "'; " +
        "script-src 'nonce-" + nonce + "'; connect-src 'self'; base-uri 'none'; form-action 'none'"
    });
    res.end(html);
  }

  _saveFromWeb(req, res, a) {
    const chunks = [];
    let size = 0, aborted = false;
    req.on('data', (c) => {
      if (aborted) return;
      size += c.length;
      if (size > MAX_BODY) { aborted = true; sendJson(res, 413, { error: '内容太大了' }); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('error', () => { aborted = true; });
    req.on('end', () => {
      if (aborted) return;
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch (_) { return sendJson(res, 400, { error: '内容格式不对' }); }
      if (typeof body.content !== 'string') return sendJson(res, 400, { error: '缺少内容' });
      if (a.sh.trashed) return sendJson(res, 409, { error: '这条已经在回收站里了' });

      // 手机传回来的是外置图片地址，先换回内联 base64，渲染层那边才认得
      const content = internalize(body.content, a.sh.images);
      a.sh.content = externalize(content, a.sh.token, a.sh.images);
      a.sh.syncTs = Date.now();
      this.emit('incoming', { noteId: a.noteId, content, at: a.sh.syncTs });
      sendJson(res, 200, { ok: true, syncTs: a.sh.syncTs });

      // 同一条笔记如果有好几台手机开着，互相之间也要实时看到
      const msg = JSON.stringify({ type: 'note', content: a.sh.content, title: a.sh.title, syncTs: a.sh.syncTs, trashed: a.sh.trashed });
      a.sh.sockets.forEach((ws) => {
        if (ws.readyState !== 1 || ws._lastPost === a.sh.content) return;
        try { ws.send(msg); } catch (_) {}
      });
    });
  }

  _onUpgrade(wss, req, socket, head) {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch (_) { return socket.destroy(); }
    if (!this._hostOk(req) || url.pathname !== '/ws') return socket.destroy();
    const a = this._auth(url);
    if (!a) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      a.sh.sockets.add(ws);
      this._emitStatus();
      try { ws.send(JSON.stringify({ type: 'hello', syncTs: a.sh.syncTs })); } catch (_) {}
      ws.on('message', (raw) => {
        let m; try { m = JSON.parse(raw.toString()); } catch (_) { return; }
        // 手机端保存走 HTTP POST（断线也好重试），这里只记一下它最后发出去的内容，
        // 用来避免把它自己的改动再原样推回去、把光标顶掉
        if (m && m.type === 'mine' && typeof m.content === 'string') {
          ws._lastPost = externalize(internalize(m.content, a.sh.images), a.sh.token, a.sh.images);
        }
      });
      ws.on('close', () => { a.sh.sockets.delete(ws); this._emitStatus(); });
      ws.on('error', () => {});
    });
  }
}

function send(res, code, type, body) {
  res.writeHead(code, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  });
  res.end(body);
}
function sendJson(res, code, obj) { send(res, code, 'application/json; charset=utf-8', JSON.stringify(obj)); }
function denyPage() {
  return '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<style>body{font:16px/1.7 -apple-system,"PingFang SC",sans-serif;color:#333;padding:60px 28px;text-align:center}' +
    'h1{font-size:19px;margin:0 0 10px}p{color:#888;font-size:14px;margin:0}</style>' +
    '<h1>链接已失效</h1><p>这条分享已经停止，或者地址不完整。<br>请在电脑上的「轻记」里重新生成二维码。</p>';
}

module.exports = new ShareService();
module.exports.ShareService = ShareService;
module.exports._internals = { externalize, internalize, lanAddresses, stablePort, scoreAddress };
