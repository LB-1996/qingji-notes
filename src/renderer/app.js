/* ============================================================
   轻记 — 主编排逻辑
   ============================================================ */
(() => {
  const SPECIAL = { ALL: 'all', TRASH: 'trash' };
  const TRASH_KEEP_DAYS = 30;
  const TOMBSTONE_KEEP_DAYS = 90; // 删除墓碑保留多久后真正移除

  // 备忘录状态（note.status）：'' 默认 / 'doing' 进行中 / 'done' 已完成。
  // 排序权重：置顶 4 > 进行中 3 > 已完成 2 > 默认 1；置顶是独立开关，与状态可以并存。
  const STATUS_META = {
    doing: { label: '进行中', weight: 3 },
    done:  { label: '已完成', weight: 2 }
  };
  const noteStatus = (n) => (n && STATUS_META[n.status] ? n.status : '');
  function noteWeight(n) {
    if (n && n.pinned) return 4;
    const m = STATUS_META[noteStatus(n)];
    return m ? m.weight : 1;
  }

  // ---------- 手动拖动排序（note.order，越小越靠前）----------
  // 没拖过的笔记用 -updatedAt 当序号：既原样保留"最近修改的排前面"，
  // 又和手动值落在同一数量级上，两者能直接比较、混排。
  // 拖动时只取相邻两条的中点，因此一次拖动【只写被拖的那一条】——
  // 否则整组笔记（含内嵌图片）都要重新广播一遍，同步开销会非常大。
  const ORDER_STEP = 1e6;      // 放到首位/末位时与邻居拉开的间距
  const ORDER_MIN_GAP = 1e-3;  // 相邻序号挤得太近就整组重排，防止浮点精度耗尽
  const orderKey = (n) =>
    (n && typeof n.order === 'number' && isFinite(n.order)) ? n.order : -((n && n.updatedAt) || 0);
  // 一条笔记属于哪个分组（与列表分组、排序权重保持一致）
  const groupKindOf = (n) => (n && n.pinned) ? 'pinned' : (noteStatus(n) || 'plain');

  let data = { version: 1, folders: [], notes: [] };
  const view = { folderId: SPECIAL.ALL, noteId: null, query: '' };
  let saveTimer = null;
  let lastSaveMs = 0;            // 上次落盘实际耗时，用来自适应调整保存间隔
  // 编辑器里的内容还没写回 note.content。大笔记里每敲一个字都读一次 innerHTML
  // 要序列化几 MB（含 base64 图片），所以改成打脏标记、到真正需要时再写回。
  let editorDirty = false;
  let editorNoteId = null;       // 编辑器当前装的是哪条笔记（保证 flush 写回正确的那条）
  let metaTimer = null;
  const pendingSync = new Set(); // 待广播到其它设备的笔记 id
  // 打字过程中收到的对端版本先存这里，停手后自动合并 —— 绝不丢弃
  const deferred = new Map();    // noteId -> 对端版本
  let deferTimer = null;
  let lastTypeAt = 0;            // 最后一次敲键盘的时间，用来判断"正在输入"
  let lastRemoteHintAt = 0;

  // ---------- DOM ----------
  const $ = (id) => document.getElementById(id);
  const folderListEl = $('folderList');
  const noteListEl = $('noteList');
  const listTitleEl = $('listTitle');
  const listPaneEl = $('listPane');
  const editorPaneEl = $('editorPane');
  const searchInput = $('searchInput');
  const searchWrap = searchInput.parentElement;
  const searchClear = $('searchClear');
  const toolbar = $('toolbar');
  const formatPopover = $('formatPopover');
  const pinBtn = $('pinBtn');
  const deleteBtn = $('deleteBtn');
  const imageInput = $('imageInput');
  const contextMenu = $('contextMenu');
  const toast = $('toast');
  const themeBtn = $('themeBtn');
  const themeLabel = $('themeLabel');
  const appEl = $('app');
  const sidebarToggle = $('sidebarToggle');
  const listResizer = $('listResizer');
  const syncBtn = $('syncBtn');
  const syncDot = $('syncDot');
  const syncModal = $('syncModal');
  const shareModal = $('shareModal');
  const shareBtn = $('shareBtn');
  const editorScrollEl = $('editorScroll');
  const titleEl = $('noteTitle');
  const findBar = $('findBar');

  // ---------- 工具函数 ----------
  const now = () => Date.now();
  const genId = (p) => p + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function formatDate(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const t = new Date();
    if (d.toDateString() === t.toDateString()) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const y = new Date(t); y.setDate(t.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return '昨天';
    if (d.getFullYear() === t.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  }

  // 把一段 HTML 展开成按「块」分行的纯文本。
  // 不能用游离节点的 innerText —— 未挂载到文档时它不会在块级元素间换行。
  const BLOCK_TAGS = /^(H1|H2|H3|H4|P|DIV|LI|UL|OL|BLOCKQUOTE|PRE)$/;
  function extractText(node) {
    let out = '';
    node.childNodes.forEach((child) => {
      if (child.nodeType === 3) {
        out += child.nodeValue;
      } else if (child.nodeType === 1) {
        const tag = child.nodeName;
        if (tag === 'BR') { out += '\n'; return; }
        if (tag === 'IMG') return;
        const inner = extractText(child);
        if (BLOCK_TAGS.test(tag)) {
          if (out && !out.endsWith('\n')) out += '\n';
          out += inner + '\n';
        } else {
          out += inner;
        }
      }
    });
    return out;
  }

  // 从一个已经存在的 DOM 节点上取标题/摘要。
  // 打字时直接传编辑器本身 —— 省掉「把几 MB 的 content 重新 innerHTML 解析一遍」，
  // 那一步还会连带重新解码内嵌的 base64 图片，是大笔记卡顿的主因之一。
  function deriveMetaFromNode(node) {
    const text = extractText(node).replace(/ /g, ' ');
    const lines = text.split('\n').map((s) => s.trim()).filter(Boolean);
    const title = lines[0] || '';
    let preview = lines.slice(1).join('  ');
    if (!title && !preview && node.querySelector('img')) return { title: '图片', preview: '' };
    if (!preview && node.querySelector('img')) preview = '图片';
    return { title, preview };
  }
  // ---------- 标题与正文 ----------
  // 界面上标题和正文是两个框，但存盘时仍然是一整段 content，约定：
  //   「第一个顶层文本块 = 标题，其余 = 正文」。
  // 这么定是为了零迁移：53 条老笔记的第一行本来就是标题，打开就落在标题框里；
  // 旧版本的轻记（比如还没更新的那台 Windows）拿到同样的 content 也照常显示，不会错乱。
  const TITLE_BLOCK = /^(DIV|P|H[1-6])$/;

  // 从一个已解析的容器里「摘掉」标题块并返回它的文字（会就地修改 root，剩下的就是正文）
  function takeTitleBlock(root) {
    while (root.firstChild && root.firstChild.nodeType === 3 && !root.firstChild.nodeValue.trim()) root.firstChild.remove();
    const first = root.firstChild;
    if (!first) return '';
    // 裸文本开头的老数据：取到第一个块级元素之前的部分
    if (first.nodeType === 3) {
      let text = '';
      while (root.firstChild) {
        const n = root.firstChild;
        if (n.nodeType === 1 && (TITLE_BLOCK.test(n.nodeName) || BLOCK_TAGS.test(n.nodeName))) break;
        if (n.nodeName === 'IMG' || (n.nodeType === 1 && n.querySelector && n.querySelector('img'))) break;
        text += n.textContent || '';
        n.remove();
      }
      return text;
    }
    if (first.nodeType !== 1 || !TITLE_BLOCK.test(first.nodeName)) return '';  // 开头是列表/图片 → 当作没有标题
    if (first.querySelector('img')) return '';                                 // 第一块里就带图 → 整块留给正文
    const t = first.textContent || '';
    first.remove();
    return t;
  }

  function splitContent(html) {
    const tmp = document.createElement('div');
    tmp.innerHTML = html || '';
    const title = takeTitleBlock(tmp);
    return { title: title.replace(/\u00a0/g, ' '), body: tmp.innerHTML };
  }

  // 标题只存纯文本：它在界面上本来就是单独一行的大字，不需要富文本
  function joinContent(title, bodyHtml) {
    const t = String(title == null ? '' : title).replace(/\r?\n/g, ' ').trim();
    return '<div>' + (t ? escapeHtml(t) : '<br>') + '</div>' + (bodyHtml || '');
  }

  function deriveMeta(note) {
    const tmp = document.createElement('div');
    tmp.innerHTML = (note && note.content) || '';
    const title = takeTitleBlock(tmp).trim();
    const m = deriveMetaFromNode(tmp);
    // 没写标题 → 拿正文开头顶上（列表里照旧有个像样的标题，和以前的观感一致）
    if (!title) return m;
    return { title, preview: [m.title, m.preview].filter(Boolean).join('  ') };
  }

  // 正在编辑的那条：直接读实时 DOM，省掉把几 MB 的 content 重新解析一遍
  function liveMeta() {
    const bm = deriveMetaFromNode(Editor.el);
    const t = (titleEl.textContent || '').trim();
    if (!t) return bm;
    return { title: t, preview: [bm.title, bm.preview].filter(Boolean).join('  ') };
  }

  function notesInFolder(folderId) {
    if (folderId === SPECIAL.TRASH) return data.notes.filter((n) => n.trashed && !n.deleted);
    if (folderId === SPECIAL.ALL) return data.notes.filter((n) => !n.trashed && !n.deleted);
    return data.notes.filter((n) => !n.trashed && !n.deleted && n.folderId === folderId);
  }

  function findNote(id) { return data.notes.find((n) => n.id === id && !n.deleted); }
  function findNoteRaw(id) { return data.notes.find((n) => n.id === id); }  // 含墓碑，供合并/广播用
  function findFolder(id) { return data.folders.find((f) => f.id === id && !f.deleted); }

  function showToast(msg) {
    toast.textContent = msg;
    toast.hidden = false;
    requestAnimationFrame(() => toast.classList.add('show'));
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => {
      toast.classList.remove('show');
      setTimeout(() => (toast.hidden = true), 220);
    }, 1600);
  }

  // ---------- 持久化 ----------
  // 把编辑器里的内容写回 note.content。所有「会读到 content」或「会覆盖编辑器」的
  // 地方都要先调它。按 editorNoteId 写回，所以什么时候调都不会串到别的笔记上。
  function flushEditor() {
    if (!editorDirty) return;
    editorDirty = false;
    const note = editorNoteId && findNoteRaw(editorNoteId);
    if (note && !note.trashed && !note.deleted) note.content = joinContent(titleEl.textContent, Editor.getHTML());
  }

  // 整份数据十几 MB 时一次落盘要上百毫秒，打字期间每 400ms 来一发会明显卡。
  // 按上次实际耗时自适应：数据小照旧 400ms，数据大自动放宽（最多 2 秒）。
  // 切笔记 / 切文件夹 / 关窗都会立即落盘，所以放宽间隔不会丢内容。
  function saveDelay() {
    return Math.min(2000, Math.max(400, Math.round(lastSaveMs * 12)));
  }
  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, saveDelay());
  }
  async function saveNow() {
    clearTimeout(saveTimer);
    flushEditor();
    // 先取出并清空「这一轮要广播的」，再去落盘。
    // 落盘是 await，期间用户可能又敲了字：那些新改动属于下一轮，
    // 不能被这一轮结束时的 clear() 顺手清掉（清掉就再也不会推送，只能等自动拉取补）。
    // 同理广播要放在 await 之前，否则发出去的是 await 之前的旧内容。
    const toSend = Array.from(pendingSync);
    pendingSync.clear();
    toSend.forEach((id) => { const n = findNoteRaw(id); if (n) Sync.broadcastNote(n); });
    const t0 = performance.now();
    Share.refresh();        // 正在扫码分享的那几条：把最新内容推给手机
    const res = await Storage.save(data);
    lastSaveMs = performance.now() - t0;
    if (res && res.ok === false) showToast('保存失败，请检查磁盘空间');
  }

  // ---------- 同步：版本戳 ----------
  // syncTs  这一版的版本号（毫秒时间戳）
  // syncBase 这一版是"从哪个版本改出来的"（上一次与其它设备对齐的版本号）
  // syncSrc  这一版由哪台设备写的
  // 有了 base + src 就能分清「对端比我新」和「两台同时各改了一次」，后者两份都留下。
  function ver(x) { return (x && (x.syncTs || x.updatedAt)) || 0; }
  const myId = () => (Sync && Sync.getDeviceId && Sync.getDeviceId()) || '';
  function bumpSync(item) {
    if (!item) return item;
    if (item.syncBase == null) item.syncBase = ver(item); // 记住这轮改动的起点版本
    item.syncTs = now();
    item.syncSrc = myId();
    return item;
  }

  // 正在这台电脑上敲字？（窗口在后台时 activeElement 仍是编辑器，所以必须一起看 hasFocus + 最近击键）
  function editorFocused() {
    return document.hasFocus() && (document.activeElement === Editor.el || document.activeElement === titleEl);
  }
  function isTyping() { return editorFocused() && (now() - lastTypeAt) < 1500; }

  // 两个版本是"各自独立改出来的"（而不是一个从另一个改出来的）
  function isConcurrent(local, incoming) {
    const ls = local.syncSrc || '', rs = incoming.syncSrc || '';
    if (ls && rs && ls === rs) return false;            // 同一台设备的连续修改 → 线性历史
    const lb = local.syncBase || 0, rb = incoming.syncBase || 0;
    if (!lb || !rb) return pendingSync.has(local.id);   // 旧数据没有基线 → 退回"本机有未发出的改动"判断
    return rb < ver(local) && lb < ver(incoming);       // 谁都不是谁的后代 → 真并发
  }

  // 冲突副本：两台设备同时改了同一条时，把"落选"的那一份单独存成一条，保证内容不丢。
  // 提示语两端完全一致，这样对端把副本传回来时能靠内容判重，不会越滚越多。
  const CONFLICT_BANNER = '<div>⚠️ 冲突副本（两台设备同时改了这条，两份都已保留）</div>';
  function pushConflictCopy(src) {
    const content = CONFLICT_BANNER + (src.content || '');
    if (data.notes.some((n) => !n.deleted && (n.content || '') === content)) return null; // 已有一模一样的副本
    const copy = Object.assign({}, src, {
      id: genId('n'), content, pinned: false, trashed: false, trashedAt: null,
      syncTs: now(), syncBase: now(), syncSrc: myId()
    });
    delete copy.deleted; delete copy.deletedAt;
    data.notes.push(copy);
    pendingSync.add(copy.id);
    return copy;
  }

  function hintRemoteEditing(from) {
    if (now() - lastRemoteHintAt < 10000) return;
    lastRemoteHintAt = now();
    showToast((from || '另一台设备') + '也在改这条，停手后会自动合并');
  }

  // ---------- 同步：合并来自其它设备的改动 ----------
  // force=true：来自「以本机为准」强制同步，无视时间戳直接采用对端(发起方)的版本
  // 返回 true 表示本机数据被改动了
  function mergeNote(incoming, force, from) {
    if (!incoming || !incoming.id) return false;
    const local = findNoteRaw(incoming.id);
    if (!local) { data.notes.push(incoming); return true; }

    const differs = (local.content || '') !== (incoming.content || '');
    const newer = ver(incoming) > ver(local);
    const alive = !local.deleted && !incoming.deleted;

    // 真并发：两台设备各自改了同一条 → 不管谁的时间戳新，两份内容都留下
    if (!force && differs && alive && isConcurrent(local, incoming)) {
      if (newer && !editorFocused()) {
        // 对端更新，且用户没盯着这条 → 采用对端版本，本机这版存成副本
        pushConflictCopy(local);
        Object.assign(local, incoming);
        local.syncBase = ver(incoming);
        pendingSync.delete(local.id);
      } else {
        // 本机更新，或用户正看着/正在编辑这条 → 眼前内容不动，把对端版本存成副本
        pushConflictCopy(incoming);
        local.syncBase = Math.max(local.syncBase || 0, ver(incoming));
        local.syncTs = now();          // 顶一下版本，让本机这版继续往外传，双方最终一致
        local.syncSrc = myId();
        pendingSync.add(local.id);
        if (view.noteId === local.id) hintRemoteEditing(from);
      }
      return true;
    }

    if (!(force || newer)) return false;

    // 强制同步（以对端为准）会盖掉本机内容：本机还有没发出去的改动就先留一份副本，别把用户刚写的抹掉
    if (force && differs && alive && pendingSync.has(local.id)) pushConflictCopy(local);

    // 正在这条上打字 → 先存着，停手后自动合并（删除操作不等待，立即生效）
    if (!force && differs && !incoming.deleted && isTyping()) {
      deferred.set(incoming.id, incoming);
      scheduleDeferredFlush();
      hintRemoteEditing(from);
      return false;
    }

    Object.assign(local, incoming);
    local.syncBase = ver(incoming);   // 已与对端对齐
    pendingSync.delete(local.id);
    return true;
  }

  function mergeFolder(incoming, force) {
    if (!incoming || !incoming.id) return false;
    const local = data.folders.find((f) => f.id === incoming.id);
    if (!local) { data.folders.push(incoming); return true; }
    if (force || ver(incoming) > ver(local)) {
      Object.assign(local, incoming);
      local.syncBase = ver(incoming);
      return true;
    }
    return false;
  }

  // 打字停下来后，把先前存下的对端版本补合进来
  function scheduleDeferredFlush() {
    clearTimeout(deferTimer);
    deferTimer = setTimeout(flushDeferred, 900);
  }
  function flushDeferred() {
    clearTimeout(deferTimer);
    if (!deferred.size) return;
    if (isTyping()) { scheduleDeferredFlush(); return; }   // 还在敲，再等一会儿
    const list = Array.from(deferred.values());
    deferred.clear();
    applyIncoming({ notes: list });
  }

  // 返回本次合并改动了多少条（供「拉取」按钮提示"更新了 N 条"）
  function applyIncoming(payload) {
    flushEditor();          // 先写回，否则用过期的 content 去比对会误判成"内容不同"
    const force = !!payload.force;
    const from = payload.from;
    // 记下当前这条笔记合并前的样子：只有它真的变了才重设编辑器内容，否则光标会被无端重置
    const openBefore = findNoteRaw(view.noteId);
    const beforeContent = openBefore ? (openBefore.content || '') : null;
    const beforeTrashed = openBefore ? !!openBefore.trashed : null;
    let changed = 0;
    (payload.folders || []).forEach((f) => { if (mergeFolder(f, force)) changed++; });
    (payload.notes || []).forEach((n) => { if (mergeNote(n, force, from)) changed++; });
    if (!changed) return 0;
    const openAfter = findNoteRaw(view.noteId);
    const openChanged = !openAfter || openAfter.deleted ||
      (openAfter.content || '') !== beforeContent || !!openAfter.trashed !== beforeTrashed;
    if (view.noteId && !findNote(view.noteId)) view.noteId = null;
    saveNow();
    renderFolders();
    renderNoteList();
    refreshEditor(openChanged);
    return changed;
  }

  // 刷新编辑器。openNoteChanged=false 时不重设 innerHTML —— 否则每来一条同步消息光标就跳一次。
  function refreshEditor(openNoteChanged) {
    const note = findNote(view.noteId);
    if (!note) { renderEditor(); return; }
    if (!openNoteChanged) { pinBtn.classList.toggle('active', !!note.pinned); return; }
    if (isTyping() && !note.trashed) return; // 打字中不打断，deferred 稍后会再来一次
    const top = editorScrollEl ? editorScrollEl.scrollTop : 0;
    renderEditor();
    if (editorScrollEl) editorScrollEl.scrollTop = top;   // 保住阅读位置，别跳回顶部
  }

  // ---------- 同步：设置界面 ----------
  function escapeHtml(s) { const d = document.createElement('div'); d.textContent = s == null ? '' : s; return d.innerHTML; }
  function onSyncStatus(st) { renderSyncStatus(st); }
  function renderSyncStatus(st) {
    st = st || { enabled: false, peers: [] };
    const peers = st.peers || [];
    syncDot.classList.toggle('on', !!st.enabled && peers.length > 0);
    syncDot.classList.toggle('idle', !!st.enabled && peers.length === 0);
    const box = $('syncStatusBox');
    const toggle = $('syncToggle');
    if (!Sync.available()) {
      if (box) box.textContent = '此功能仅在桌面应用中可用（当前是浏览器预览）';
      if (toggle) { toggle.textContent = '开启同步'; toggle.disabled = true; }
      return;
    }
    if (toggle) {
      toggle.disabled = false;
      toggle.textContent = st.enabled ? '停止同步' : '开启同步';
      toggle.classList.toggle('stop', !!st.enabled);
    }
    if (box) {
      box.classList.toggle('on', !!st.enabled);
      const bad = st.codeMismatch || [];   // 局域网里发现了，但同步码和本机不一样
      box.classList.toggle('warn', !!st.enabled && !peers.length && bad.length > 0);
      if (!st.enabled) box.textContent = '未开启';
      else if (peers.length) box.innerHTML = '已连接 ' + peers.length + ' 台设备：' +
        peers.map((p) => '<span class="sync-peer">🖥 ' + escapeHtml(p.name || '设备') + '</span>').join('') + portHint(st);
      // 码对不上时明确说出来 —— 以前这里只会一直显示"正在查找"，用户根本不知道是码填错了
      else if (bad.length) box.innerHTML = '⚠️ 找到 ' + bad.length + ' 台设备，但<b>同步码和本机不一样</b>，连不上：' +
        bad.map((p) => '<span class="sync-peer">🖥 ' + escapeHtml(p.name || '设备') + '</span>').join('') +
        '<div class="sync-tip" style="margin-top:6px">请把两台的「同步码」改成完全相同的一串（区分大小写、别多打空格或符号），再各自点一次「停止同步」→「开启同步」。</div>' + portHint(st);
      else box.innerHTML = '已开启 · 正在局域网内查找其它设备……' + portHint(st);
    }
  }
  // 本机在局域网里的地址。以前这里只显示端口，IP 得用户自己想办法去查（系统设置里翻半天），
  // 而「手动添加设备」恰恰要对方填完整的 IP:端口 —— 所以直接把能用的都列出来。
  function portHint(st) {
    if (!st.port) return '';
    const list = st.addresses || [];
    if (!list.length) {
      return '<div class="sync-tip" style="margin-top:8px">本机端口 ' + st.port +
        ' · 没找到局域网地址，确认一下 WiFi / 网线连着没</div>';
    }
    const rows = list.map((a) =>
      '<div class="sync-addr"><code>' + escapeHtml(a.address) + ':' + st.port + '</code>' +
      '<span class="sync-addr-if">' + escapeHtml(a.name) + '</span></div>').join('');
    const tip = list.length > 1
      ? '本机地址（别的设备「手动添加设备」时填这个；有多块网卡，一般第一个才是对的）'
      : '本机地址（别的设备「手动添加设备」时填这个）';
    return '<div class="sync-addr-box"><div class="sync-tip">' + tip + '</div>' + rows + '</div>';
  }

  function openSyncModal() {
    const cfg = Sync.getConfig();
    $('syncCode').value = cfg.code || '';
    $('syncName').value = cfg.deviceName || '';
    $('syncManual').value = (cfg.manualPeers || []).join('\n');
    renderSyncStatus(Sync.getStatus());
    syncModal.hidden = false;
  }
  function closeSyncModal() { syncModal.hidden = true; }

  // ---------- 扫码分享 ----------
  let shareUrls = [];      // 当前这条笔记的所有可用地址（多网卡时不止一个）
  let sharePick = 0;       // 选中的是哪一个

  // 从 HTML 里扒出第一行纯文本当标题。
  // 这里【不】用 DOM 解析：分享刷新是每次落盘都要跑一遍的，把几 MB 的 content
  // 丢进 innerHTML 会连带重新解码内嵌图片，正是大笔记卡顿的来源。只扫开头一小段就够。
  function cheapTitle(html) {
    const raw = String(html || '');
    // 一边走一边跳过 <img …>，最多攒 4000 个字符。
    // 两头都不能省：图片是几 MB 的 base64，整串跑正则在大笔记上太贵；
    // 而先截断再剥标签，会把 <img src="data:…"> 从中间截断 —— 标签少了收尾的 '>'，
    // 后面的 base64 就会被当成正文，整串乱码冒到标题上。
    let buf = '', i = 0;
    while (i < raw.length && buf.length < 4000) {
      const at = raw.indexOf('<img', i);
      const room = 4000 - buf.length;
      if (at === -1) { buf += raw.slice(i, i + room); break; }
      buf += raw.slice(i, Math.min(at, i + room));
      const end = raw.indexOf('>', at);
      if (end === -1) break;
      i = end + 1;
    }
    const head = buf
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(div|p|h[1-6]|li|ul|ol|blockquote|pre)>/gi, '\n')
      .replace(/<[^>]*>/g, '')
      .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
    const line = head.split('\n').map((x) => x.trim()).find((x) => x);
    if (line) return line.slice(0, 80);
    return /<img\b/i.test(raw) ? '图片' : '';
  }

  // 交给主进程的那份笔记快照。回收站里的和已删的一律返回 null —— 分享会跟着自动停掉
  function sharePayload(id) {
    flushEditor();
    const n = findNoteRaw(id);
    if (!n || n.deleted || n.trashed) return null;
    return {
      id: n.id,
      title: cheapTitle(n.content) || '未命名',
      content: n.content || '',
      syncTs: ver(n),
      updatedAt: n.updatedAt || 0,
      trashed: false
    };
  }

  // 手机上改完传回来的内容：走和局域网同步完全一样的合并逻辑
  function onWebEdit(p) {
    if (!p || !p.noteId) return;
    flushEditor();
    const local = findNoteRaw(p.noteId);
    if (!local || local.deleted || local.trashed) return;
    if ((local.content || '') === (p.content || '')) return;
    const incoming = Object.assign({}, local, {
      content: p.content,
      updatedAt: now(),
      syncTs: now(),
      syncBase: ver(local),
      // 手机算这台电脑的延伸，syncSrc 仍记本机：否则"我在电脑上改 + 我在手机上改"
      // 会被判成两台设备并发，凭空生出一堆冲突副本，而用户心里这就是同一个人在改同一条
      syncSrc: myId()
    });
    applyIncoming({ notes: [incoming], from: '手机' });
    pendingSync.add(p.noteId);   // 再转发给其它电脑
    scheduleSave();
  }

  function syncTitlePlaceholder() {
    titleEl.classList.toggle('is-empty', !(titleEl.textContent || '').trim());
  }

  function updateShareBtn() {
    if (shareBtn) shareBtn.classList.toggle('sharing', Share.available() && Share.isShared(view.noteId));
  }
  function onShareStatus() {
    updateShareBtn();
    if (!shareModal.hidden) renderShare();
  }

  function openShareModal() {
    const note = findNote(view.noteId);
    if (!note) { showToast('请先选择一条备忘录'); return; }
    if (note.trashed) { showToast('回收站里的备忘录不能分享'); return; }
    if (!Share.available()) { showToast('扫码分享只在桌面应用里可用'); return; }
    shareModal.hidden = false;
    $('shareTitle').textContent = cheapTitle(note.content) || '未命名';
    if (Share.isShared(note.id)) { renderShare(); return; }
    // 点了「分享」就是想分享，不再多问一步
    qrMessage('正在启动分享服务…');
    $('shareStatus').textContent = '正在启动…';
    const id = note.id;
    Share.start(id).then((res) => {
      if (shareModal.hidden || view.noteId !== id) return;
      if (!res || !res.ok) { qrMessage('启动失败：' + ((res && res.error) || '未知原因')); return; }
      sharePick = 0;
      renderShare();
    });
  }
  function closeShareModal() { shareModal.hidden = true; }

  function qrMessage(text) {
    const c = $('qrCanvas'), m = $('qrMsg');
    c.width = 0; c.height = 0;
    c.style.width = '0'; c.style.height = '0';
    m.hidden = false;
    m.innerHTML = text;
  }

  function renderShare() {
    const id = view.noteId;
    const info = Share.available() ? Share.infoOf(id) : null;
    const urlInput = $('shareUrl');
    const addrRow = $('shareAddr');
    const ifaceWrap = $('shareIfaceWrap');
    const mainBtn = $('shareStop');
    const stopAllBtn = $('shareStopAll');
    const box = $('shareStatus');

    // 没在分享时，主按钮要能把它重新开起来 —— 否则用户点完「停止分享」就只能关窗再来一次
    mainBtn.textContent = info ? '停止分享这条' : '开始分享这条';
    mainBtn.classList.toggle('stop', !!info);

    const others = Share.count() - (info ? 1 : 0);
    stopAllBtn.hidden = others <= 0;
    stopAllBtn.textContent = '停止所有分享（共 ' + Share.count() + ' 条）';

    if (!info) {
      shareUrls = [];
      urlInput.value = '';
      addrRow.hidden = true;
      ifaceWrap.hidden = true;
      box.className = 'sync-status';
      box.textContent = '未分享';
      qrMessage('这条备忘录还没有在分享。<br>点下面的按钮生成二维码。');
      updateShareBtn();
      return;
    }
    addrRow.hidden = false;

    shareUrls = info.urls || [];
    if (!shareUrls.length) {
      urlInput.value = '';
      addrRow.hidden = true;
      ifaceWrap.hidden = true;
      box.className = 'sync-status warn';
      box.textContent = '这台电脑好像没连上局域网 —— 连一下 WiFi 或插上网线，再打开这个窗口。';
      qrMessage('没有可用的局域网地址。<br>手机和电脑要在<b>同一个 WiFi</b> 下才能用。');
      updateShareBtn();
      return;
    }

    if (sharePick >= shareUrls.length) sharePick = 0;
    const picked = shareUrls[sharePick];
    urlInput.value = picked.url;

    // 多块网卡（WiFi + 网线 + VPN）时让用户自己挑，自动猜不一定对
    ifaceWrap.hidden = shareUrls.length < 2;
    if (shareUrls.length >= 2) {
      const sel = $('shareIface');
      sel.innerHTML = '';
      shareUrls.forEach((u, i) => {
        const o = document.createElement('option');
        o.value = String(i);
        o.textContent = u.address + '  （' + u.name + '）';
        sel.appendChild(o);
      });
      sel.value = String(sharePick);
    }

    $('qrMsg').hidden = true;
    // 静区留足 4 格（标准要求），每格取整像素 —— 这两点都省不得，否则相机容易扫不出来
    const qr = QRCode.draw($('qrCanvas'), picked.url, { size: 280 });
    if (!qr) qrMessage('地址太长，画不成二维码。<br>直接把下面的地址输到手机浏览器里。');

    const viewers = info.viewers || 0;
    box.className = 'sync-status' + (viewers ? ' viewing' : ' on');
    box.textContent = viewers
      ? '正在分享 · ' + viewers + ' 台手机开着这一页'
      : '正在分享 · 等着手机扫码（电脑端口 ' + info.port + '）';
    updateShareBtn();
  }

  function toggleShareCurrent() {
    const id = view.noteId;
    if (!id) return;
    if (!Share.isShared(id)) {
      qrMessage('正在启动分享服务…');
      Share.start(id).then((res) => {
        if (!res || !res.ok) { qrMessage('启动失败：' + ((res && res.error) || '未知原因')); return; }
        sharePick = 0;
        renderShare();
      });
      return;
    }
    Share.stop(id).then(() => {
      showToast('已停止分享，旧地址立刻失效');
      if (!shareModal.hidden) renderShare();
    });
  }

  // ---------- 图片放大预览（灯箱）：滚轮缩放 + 拖动平移 ----------
  const LB_MIN = 0.2, LB_MAX = 8;
  let lbScale = 1, lbX = 0, lbY = 0;      // 缩放倍数 + 相对视口中心的位移
  let lbDragging = false, lbMoved = false, lbFromX = 0, lbFromY = 0;
  let lbCloseTimer = 0;

  function lbApply(showBadge) {
    const img = $('lightboxImg');
    if (!img) return;
    img.style.transform = `translate(${lbX}px, ${lbY}px) scale(${lbScale})`;
    img.style.cursor = lbScale > 1 ? (lbDragging ? 'grabbing' : 'grab') : 'zoom-in';
    const badge = $('lightboxZoom');
    if (badge && showBadge !== false) {
      badge.textContent = Math.round(lbScale * 100) + '%';
      badge.classList.add('show');
      clearTimeout(lbApply._t);
      lbApply._t = setTimeout(() => badge.classList.remove('show'), 1000);
    }
  }
  // 图片比视口大时不许把边缘拖进视口里面（否则会拖丢）；比视口小时锁在中间
  function lbClampPan() {
    const img = $('lightboxImg');
    if (!img) return;
    const r = img.getBoundingClientRect();
    const maxX = Math.max(0, r.width / 2 - window.innerWidth / 2);
    const maxY = Math.max(0, r.height / 2 - window.innerHeight / 2);
    lbX = Math.max(-maxX, Math.min(maxX, lbX));
    lbY = Math.max(-maxY, Math.min(maxY, lbY));
  }
  // 以光标所在的点为中心缩放 —— 鼠标指着哪儿就放大哪儿，比always居中缩放好用得多
  function lbZoomAt(cx, cy, factor) {
    const img = $('lightboxImg');
    if (!img) return;
    const next = Math.max(LB_MIN, Math.min(LB_MAX, lbScale * factor));
    const f = next / lbScale;
    if (Math.abs(f - 1) < 1e-4) return;
    const r = img.getBoundingClientRect();
    const centerX = r.left + r.width / 2, centerY = r.top + r.height / 2;
    // 让光标下的那个图像点保持不动：新中心 = 光标 - (光标-旧中心) * 缩放比
    lbX = cx - (cx - centerX) * f - (centerX - lbX);
    lbY = cy - (cy - centerY) * f - (centerY - lbY);
    lbScale = next;
    if (lbScale <= 1.001) { lbScale = 1; lbX = 0; lbY = 0; }  // 回到 1 倍就归位
    else lbClampPan();
    lbApply();
  }
  function lbReset() {
    lbScale = 1; lbX = 0; lbY = 0; lbDragging = false; lbMoved = false;
    lbApply(false);
    const badge = $('lightboxZoom');
    if (badge) badge.classList.remove('show');
  }

  function openLightbox(src) {
    if (!src) return;
    const box = $('lightbox');
    if (!box) return;
    $('lightboxImg').src = src;
    box.hidden = false;
    clearTimeout(lbCloseTimer);
    lbReset();
    // 抢走焦点：否则编辑器还握着焦点，看图时敲键盘会直接把字打进笔记里
    try { box.focus(); } catch (_) {}
    const hint = $('lightboxHint');
    if (hint) {   // 提示只在打开时露一下，两秒后淡出，别一直挡着
      hint.classList.add('show');
      clearTimeout(openLightbox._t);
      openLightbox._t = setTimeout(() => hint.classList.remove('show'), 2200);
    }
    try { window.getSelection().removeAllRanges(); } catch (_) {}
  }
  function closeLightbox() {
    clearTimeout(lbCloseTimer);
    const box = $('lightbox');
    if (box) { box.hidden = true; $('lightboxImg').src = ''; }
    lbReset();
  }
  const lightboxOpen = () => { const b = $('lightbox'); return !!b && !b.hidden; };

  function toggleSync() {
    if (!Sync.available()) { showToast('请在桌面应用中使用'); return; }
    const running = Sync.getStatus().enabled;
    if (running) {
      Sync.stop();
    } else {
      const code = $('syncCode').value.trim();
      if (!code) { showToast('请先填写同步码'); return; }
      const deviceName = $('syncName').value.trim();
      const manualPeers = $('syncManual').value.split('\n').map((s) => s.trim()).filter(Boolean);
      Sync.setConfig({ code, deviceName: deviceName || undefined, manualPeers });
      Sync.start();
    }
    renderSyncStatus(Sync.getStatus());
    showToast(Sync.getStatus().enabled ? '同步已开启' : '同步已停止');
  }

  // 以本机为准，强制同步到所有已连接设备（用于同步卡住/删除没传过去时的兜底）
  // needConfirm=true：弹窗里的入口，先确认；false：右上角工具栏的快捷入口，随点随同步
  function doForceSync(needConfirm) {
    if (!Sync.available()) { showToast('请在桌面应用中使用'); return; }
    const st = Sync.getStatus();
    if (!st.enabled) { showToast('同步未开启：请先在左下角「局域网同步」里开启'); return; }
    const peerCount = (st.peers || []).length;
    if (!peerCount) { showToast('还没连接到其它设备'); return; }
    if (needConfirm && !confirm('将以【本机】的内容为准，强制同步到已连接的 ' + peerCount + ' 台设备。\n\n对端与本机相同的笔记会被本机版本覆盖，本机已删除的也会在对端删除（不受时间先后影响）。\n对端上本机没有的笔记会保留。\n\n确定继续吗？')) return;
    saveNow(); // 先把内存里的最新改动纳入
    const n = Sync.forceSyncAll();
    // 工具栏按钮转一下，给个"已同步"的反馈
    const btn = $('syncNowBtn');
    if (btn && n > 0) { btn.classList.remove('syncing'); void btn.offsetWidth; btn.classList.add('syncing'); }
    showToast(n > 0 ? ('已以本机为准，同步到 ' + n + ' 台设备') : '没有可同步的设备');
  }
  function forceSyncFromHere() { doForceSync(true); }

  // 从其它设备拉取最新内容（按时间新旧合并，不会覆盖本机更新的部分）
  function doPullNow() {
    if (!Sync.available()) { showToast('请在桌面应用中使用'); return; }
    const st = Sync.getStatus();
    if (!st.enabled) { showToast('同步未开启：请先在左下角「局域网同步」里开启'); return; }
    if (!(st.peers || []).length) { showToast('还没连接到其它设备'); return; }
    saveNow();                 // 先把本机内存里的改动落盘并发出去，再拉对端的
    flushDeferred();
    const n = Sync.pullAll({ manual: true });
    const btn = $('pullNowBtn');
    if (btn && n > 0) { btn.classList.remove('pulling'); void btn.offsetWidth; btn.classList.add('pulling'); }
    if (n > 0) showToast('正在从 ' + n + ' 台设备拉取最新内容…');
  }
  // 拉取结束后的结果提示
  function onPullDone(res) {
    const c = (res && res.changed) || 0;
    showToast(c > 0 ? ('已拉取最新内容，更新了 ' + c + ' 条') : '已是最新，没有需要更新的内容');
  }

  // ---------- 主题 ----------
  function currentTheme() {
    const saved = localStorage.getItem('qingji-theme');
    if (saved === 'light' || saved === 'dark') return saved;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    themeLabel.textContent = theme === 'dark' ? '浅色模式' : '深色模式';
  }
  function toggleTheme() {
    const next = (document.documentElement.getAttribute('data-theme') === 'dark') ? 'light' : 'dark';
    localStorage.setItem('qingji-theme', next);
    applyTheme(next);
  }

  // ---------- 边栏收起 / 展开 ----------
  function toggleSidebar(force) {
    const collapsed = typeof force === 'boolean' ? force : !appEl.classList.contains('sidebar-collapsed');
    appEl.classList.toggle('sidebar-collapsed', collapsed);
    sidebarToggle.classList.toggle('active', collapsed);
    localStorage.setItem('qingji-sidebar', collapsed ? '1' : '0');
  }

  // ---------- 渲染：文件夹 ----------
  const ICON = {
    all: '<svg viewBox="0 0 24 24" width="17" height="17"><rect x="4" y="3.5" width="16" height="17" rx="2.4" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 8.5h8M8 12h8M8 15.5h5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
    folder: '<svg viewBox="0 0 24 24" width="17" height="17"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4l1.6 1.8H19.5A1.5 1.5 0 0 1 21 8.3v9.2a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" fill="currentColor" opacity="0.9"/></svg>',
    trash: '<svg viewBox="0 0 24 24" width="17" height="17"><path d="M4 7h16M9 7V4.8A1.8 1.8 0 0 1 10.8 3h2.4A1.8 1.8 0 0 1 15 4.8V7M6 7l1 12.2A1.8 1.8 0 0 0 8.8 21h6.4a1.8 1.8 0 0 0 1.8-1.8L18 7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    pinSmall: '<svg viewBox="0 0 24 24" width="12" height="12"><path d="M9 3h6l-1 5 3 3v2h-5v6l-1 1-1-1v-6H4v-2l3-3z" fill="currentColor"/></svg>',
    // 进行中：半环（像进度圈走了一半）；已完成：圆圈里打勾
    doing: '<svg viewBox="0 0 24 24" width="13" height="13"><circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor"/></svg>',
    done: '<svg viewBox="0 0 24 24" width="13" height="13"><circle cx="12" cy="12" r="9" fill="currentColor"/><path d="M7.8 12.3l2.8 2.8 5.6-6" fill="none" stroke="var(--bg-list)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
  };

  function makeFolderItem({ id, name, icon, count, kind }) {
    const div = document.createElement('div');
    div.className = 'folder-item' + (kind ? ' ' + kind : '') + (view.folderId === id ? ' active' : '');
    div.dataset.id = id;
    div.innerHTML = `<span class="folder-ico">${icon}</span>`;
    const nameEl = document.createElement('span');
    nameEl.className = 'folder-name';
    nameEl.textContent = name;
    div.appendChild(nameEl);
    const countEl = document.createElement('span');
    countEl.className = 'folder-count';
    countEl.textContent = count > 0 ? count : '';
    div.appendChild(countEl);
    return div;
  }

  function renderFolders() {
    folderListEl.innerHTML = '';
    folderListEl.appendChild(makeFolderItem({
      id: SPECIAL.ALL, name: '所有备忘录', icon: ICON.all,
      count: notesInFolder(SPECIAL.ALL).length
    }));

    const userFolders = data.folders.filter((f) => !f.deleted);
    if (userFolders.length) {
      const label = document.createElement('div');
      label.className = 'sidebar-section-label';
      label.textContent = '我的文件夹';
      folderListEl.appendChild(label);
      userFolders.forEach((f) => {
        folderListEl.appendChild(makeFolderItem({
          id: f.id, name: f.name, icon: ICON.folder, kind: 'user',
          count: notesInFolder(f.id).length
        }));
      });
    }

    const sep = document.createElement('div');
    sep.className = 'sidebar-section-label';
    sep.textContent = '';
    folderListEl.appendChild(sep);
    folderListEl.appendChild(makeFolderItem({
      id: SPECIAL.TRASH, name: '最近删除', icon: ICON.trash, kind: 'trash',
      count: notesInFolder(SPECIAL.TRASH).length
    }));
  }

  // ---------- 渲染：笔记列表 ----------
  function currentListNotes() {
    const q = view.query.trim().toLowerCase();
    if (q) {
      // 搜索：限定在当前视图范围内（所有备忘录 / 某个文件夹 / 回收站）
      return notesInFolder(view.folderId).filter((n) => {
        const m = deriveMeta(n);
        return (m.title + ' ' + m.preview).toLowerCase().includes(q);
      });
    }
    return notesInFolder(view.folderId).slice();
  }

  function sortNotes(list, isTrash) {
    if (isTrash) return list.sort((a, b) => (b.trashedAt || b.updatedAt) - (a.trashedAt || a.updatedAt));
    return list.sort((a, b) => {
      const wa = noteWeight(a), wb = noteWeight(b);
      if (wa !== wb) return wb - wa;                    // 权重高的在前
      const oa = orderKey(a), ob = orderKey(b);
      if (oa !== ob) return oa - ob;                    // 同权重按手动排序值，小的在前
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
  }

  function makeNoteItem(note) {
    const m = deriveMeta(note);
    const st = noteStatus(note);
    const div = document.createElement('div');
    div.className = 'note-item' + (note.id === view.noteId ? ' active' : '') + (note.pinned ? ' pinned' : '') +
      (st ? ' st-' + st : '');
    div.dataset.id = note.id;
    if (!note.trashed) div.setAttribute('draggable', 'true'); // 可拖到左侧文件夹归类

    const title = document.createElement('div');
    title.className = 'ni-title';
    // 状态图标放在标题文字之前 —— 标题文字必须是最后一个 span，打字时会就地更新它
    title.innerHTML = `<span class="ni-pin">${ICON.pinSmall}</span>` +
      (st ? `<span class="ni-status" title="${STATUS_META[st].label}">${ICON[st]}</span>` : '');
    const tSpan = document.createElement('span');
    tSpan.textContent = m.title || '新建备忘录';
    title.appendChild(tSpan);

    const sub = document.createElement('div');
    sub.className = 'ni-sub';
    const date = document.createElement('span');
    date.className = 'ni-date';
    date.textContent = formatDate(note.trashed ? note.trashedAt : note.updatedAt);
    const snip = document.createElement('span');
    snip.className = 'ni-snippet';
    snip.textContent = m.preview || '无其他文本';
    sub.appendChild(date);
    sub.appendChild(snip);

    div.appendChild(title);
    div.appendChild(sub);
    return div;
  }

  function renderNoteList() {
    const isTrash = view.folderId === SPECIAL.TRASH;
    const list = sortNotes(currentListNotes(), isTrash);
    noteListEl.innerHTML = '';

    // 标题
    if (view.query.trim()) listTitleEl.textContent = '搜索';
    else if (view.folderId === SPECIAL.ALL) listTitleEl.textContent = '所有备忘录';
    else if (view.folderId === SPECIAL.TRASH) listTitleEl.textContent = '最近删除';
    else { const f = findFolder(view.folderId); listTitleEl.textContent = f ? f.name : '备忘录'; }

    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'list-empty';
      empty.textContent = view.query.trim() ? '没有找到匹配的备忘录' : (isTrash ? '最近删除中没有内容' : '还没有备忘录');
      noteListEl.appendChild(empty);
      return;
    }

    // 回收站不分组
    if (isTrash) {
      list.forEach((n) => noteListEl.appendChild(makeNoteItem(n)));
      return;
    }

    // 按权重分四组，顺序即权重高低
    const groups = [
      { label: '置顶', kind: 'pinned', items: list.filter((n) => n.pinned) },
      { label: '进行中', kind: 'doing', items: list.filter((n) => !n.pinned && noteStatus(n) === 'doing') },
      { label: '已完成', kind: 'done', items: list.filter((n) => !n.pinned && noteStatus(n) === 'done') },
      { label: '备忘录', kind: 'plain', items: list.filter((n) => !n.pinned && !noteStatus(n)) }
    ].filter((g) => g.items.length);

    // 只有"备忘录"一组时不显示标题（跟以前一样干净）
    const showLabels = groups.length > 1 || groups[0].kind !== 'plain';
    groups.forEach((g) => {
      if (showLabels) noteListEl.appendChild(groupLabel(g.label, g.kind));
      g.items.forEach((n) => noteListEl.appendChild(makeNoteItem(n)));
    });
  }

  function groupLabel(text, kind) {
    const el = document.createElement('div');
    el.className = 'note-list-group-label' + (kind ? ' gl-' + kind : '');
    if (kind === 'doing' || kind === 'done') el.innerHTML = `<span class="gl-ico">${ICON[kind]}</span>`;
    el.appendChild(document.createTextNode(text));
    return el;
  }

  // ---------- 渲染：编辑器 ----------
  function renderEditor() {
    flushEditor();          // 先把上一条还没写回的内容存好，再覆盖编辑器
    const note = findNote(view.noteId);
    if (!note) {
      editorPaneEl.classList.remove('has-note');
      Editor.setHTML('');
      titleEl.textContent = '';
      syncTitlePlaceholder();
      Find.close();
      editorNoteId = null; editorDirty = false;
      return;
    }
    editorPaneEl.classList.add('has-note');
    const parts = splitContent(note.content || '');
    titleEl.textContent = parts.title;
    syncTitlePlaceholder();
    Editor.setHTML(parts.body);
    editorNoteId = note.id; editorDirty = false;
    Editor.el.setAttribute('data-placeholder', '开始记录…');

    const isTrash = !!note.trashed;
    Editor.el.contentEditable = isTrash ? 'false' : 'true';
    titleEl.contentEditable = isTrash ? 'false' : 'true';
    Find.refresh();          // 换了内容，匹配位置得重算
    toolbar.querySelectorAll('.tb-btn').forEach((b) => {
      // 删除、立即同步、拉取始终可用（同步按钮任何时候都能点，包括在回收站里）
      if (b.dataset.cmd === 'delete' || b.dataset.cmd === 'sync-now' || b.dataset.cmd === 'pull-now') b.disabled = false;
      else b.disabled = isTrash;
    });
    pinBtn.classList.toggle('active', !!note.pinned);
    updateShareBtn();
    updateToolbarState();
  }

  function updateToolbarState() {
    if (!findNote(view.noteId)) return;
    const s = Editor.queryState();
    setActive('bold', s.bold);
    setActive('italic', s.italic);
    setActive('underline', s.underline);
    setActive('strike', s.strike);
    setActive('bullet', s.listType === 'bullet');
    setActive('checklist', s.listType === 'checklist');
  }
  function setActive(cmd, on) {
    const btn = toolbar.querySelector(`.tb-btn[data-cmd="${cmd}"]`);
    if (btn) btn.classList.toggle('active', !!on);
  }

  // ---------- 选择 ----------
  function selectFolder(id) {
    view.folderId = id;
    view.query = '';
    searchInput.value = '';
    searchWrap.classList.remove('has-text');
    // 选中该文件夹下第一条
    const first = sortNotes(currentListNotes(), id === SPECIAL.TRASH)[0];
    view.noteId = first ? first.id : null;
    renderFolders();
    renderNoteList();
    renderEditor();
  }

  function selectNote(id, focus) {
    saveNow();
    view.noteId = id;
    renderNoteList();
    renderEditor();
    listPaneEl.classList.add('focused');
    if (focus) setTimeout(() => Editor.focus(), 0);
  }

  // ---------- 编辑变更 ----------
  function onEditorChange() {
    const note = findNote(view.noteId);
    if (!note || note.trashed) return;
    // 这里【不】读 innerHTML：大笔记每敲一个字都要序列化几 MB，是卡顿主因。只打脏标记。
    editorDirty = true;
    editorNoteId = note.id;
    note.updatedAt = now();
    bumpSync(note);
    lastTypeAt = now();
    pendingSync.add(note.id);
    scheduleListMeta(note.id);   // 列表标题/摘要：防抖 + 直接读实时 DOM，不重新解析
    updateToolbarState();
    scheduleSave();
  }

  // 就地更新列表项的标题/摘要/日期，避免打字时整个列表重排跳动。
  // 防抖 250ms：连续打字没必要每个字都算一遍。
  function scheduleListMeta(id) {
    clearTimeout(metaTimer);
    metaTimer = setTimeout(() => updateListMeta(id), 250);
  }
  function updateListMeta(id) {
    const note = findNoteRaw(id);
    const item = noteListEl.querySelector(`.note-item[data-id="${id}"]`);
    if (!note || !item) return;
    // 正在编辑的这条直接读编辑器的实时 DOM，省掉重新解析 content
    const m = (id === editorNoteId) ? liveMeta() : deriveMeta(note);
    const t = item.querySelector('.ni-title span:last-child');
    const sn = item.querySelector('.ni-snippet');
    const dt = item.querySelector('.ni-date');
    if (t) t.textContent = m.title || '新建备忘录';
    if (sn) sn.textContent = m.preview || '无其他文本';
    if (dt) dt.textContent = formatDate(note.updatedAt);
  }

  // ---------- 增删改 ----------
  function newNote() {
    let folderId = null;
    if (view.folderId !== SPECIAL.ALL && view.folderId !== SPECIAL.TRASH) folderId = view.folderId;
    const note = {
      id: genId('n'), folderId, content: '<div><br></div>',
      pinned: false, trashed: false,
      createdAt: now(), updatedAt: now(), syncTs: now(), syncBase: now(), syncSrc: myId()
    };
    // 这一组里已经有人手动排过序 → 新笔记也给个明确序号，保证它照旧排在最前面。
    // （没人拖过就不写 order，完全保持"按修改时间排"的老行为，零影响）
    const peers = data.notes.filter((n) => !n.trashed && !n.deleted && groupKindOf(n) === groupKindOf(note));
    if (peers.some((n) => typeof n.order === 'number')) {
      const min = peers.reduce((m, n) => Math.min(m, orderKey(n)), -now());
      note.order = min - ORDER_STEP;
    }
    data.notes.unshift(note);
    pendingSync.add(note.id);
    if (view.folderId === SPECIAL.TRASH) view.folderId = SPECIAL.ALL;
    view.query = '';
    searchInput.value = '';
    searchWrap.classList.remove('has-text');
    view.noteId = note.id;
    renderFolders();
    renderNoteList();
    renderEditor();
    listPaneEl.classList.add('focused');
    setTimeout(() => Editor.focus(), 0);
    saveNow();
  }

  function newFolder() {
    const folder = { id: genId('f'), name: '新建文件夹', createdAt: now(), updatedAt: now(), syncTs: now(), syncBase: now(), syncSrc: myId() };
    data.folders.push(folder);
    renderFolders();
    saveNow();
    Sync.broadcastFolder(folder);
    startRenameFolder(folder.id);
  }

  function startRenameFolder(id) {
    const item = folderListEl.querySelector(`.folder-item[data-id="${id}"]`);
    if (!item) return;
    const folder = findFolder(id);
    const nameEl = item.querySelector('.folder-name');
    const input = document.createElement('input');
    input.className = 'folder-name-input';
    input.value = folder.name;
    item.replaceChild(input, nameEl);
    input.focus();
    input.select();
    const commit = () => {
      const v = input.value.trim();
      folder.name = v || '未命名文件夹';
      folder.updatedAt = now();
      bumpSync(folder);
      renderFolders();
      if (view.folderId === id) renderNoteList();
      saveNow();
      Sync.broadcastFolder(folder);
    };
    input.addEventListener('blur', commit, { once: true });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
      if (e.key === 'Escape') { input.value = folder.name; input.blur(); }
    });
  }

  function deleteFolder(id) {
    const folder = findFolder(id);
    if (!folder) return;
    const affected = data.notes.filter((n) => n.folderId === id && !n.trashed && !n.deleted);
    affected.forEach((n) => { n.trashed = true; n.trashedAt = now(); bumpSync(n); pendingSync.add(n.id); });
    folder.deleted = true; folder.deletedAt = now(); bumpSync(folder); // 用墓碑标记，好同步删除
    if (view.folderId === id) {
      // 删的是当前正在看的文件夹 → 切回「所有备忘录」
      selectFolder(SPECIAL.ALL);
    } else {
      // 删的是别的文件夹 → 保留当前搜索/视图，仅在当前笔记被连带移入回收站时才改选
      if (view.noteId && !currentListNotes().some((n) => n.id === view.noteId)) {
        const list = sortNotes(currentListNotes(), view.folderId === SPECIAL.TRASH);
        view.noteId = list.length ? list[0].id : null;
      }
      renderFolders();
      renderNoteList();
      renderEditor();
    }
    saveNow();
    Sync.broadcastFolder(folder);
    showToast(affected.length ? `文件夹已删除，${affected.length} 条备忘录移到最近删除` : '文件夹已删除');
  }

  function moveNoteToTrash(id) {
    const note = findNote(id);
    if (!note) return;
    note.trashed = true;
    note.trashedAt = now();
    bumpSync(note);
    pendingSync.add(id);
    afterRemoveFromView(id);
    saveNow();
    showToast('已移到最近删除');
  }

  function restoreNote(id) {
    const note = findNoteRaw(id);
    if (!note) return;
    note.trashed = false;
    note.trashedAt = null;
    bumpSync(note);
    pendingSync.add(id);
    if (note.folderId && !findFolder(note.folderId)) note.folderId = null;
    afterRemoveFromView(id);
    saveNow();
    showToast('已恢复');
  }

  function deleteForever(id) {
    const note = findNoteRaw(id);
    if (note) { note.deleted = true; note.deletedAt = now(); bumpSync(note); note.content = ''; pendingSync.add(id); }
    afterRemoveFromView(id);
    saveNow();
  }

  function afterRemoveFromView(removedId) {
    // 仅当被操作的笔记确实已离开当前列表时才改选，否则保持选中不变。
    // （移动笔记到别的文件夹时，在「所有备忘录」/搜索视图里它其实还在列表中）
    const stillInView = currentListNotes().some((n) => n.id === removedId);
    if (view.noteId === removedId && !stillInView) {
      const list = sortNotes(currentListNotes(), view.folderId === SPECIAL.TRASH);
      view.noteId = list.length ? list[0].id : null;
    }
    renderFolders();
    renderNoteList();
    renderEditor();
  }

  function togglePin(id) {
    const note = findNote(id);
    if (!note) return;
    note.pinned = !note.pinned;
    bumpSync(note);        // 同步版本 bump（但不动 updatedAt，避免跳到列表顶部/显示错误修改时间）
    pendingSync.add(id);
    renderNoteList();
    if (id === view.noteId) pinBtn.classList.toggle('active', note.pinned);
    saveNow();
    showToast(note.pinned ? '已置顶' : '已取消置顶');
  }

  // 设置备忘录状态：'doing' 进行中 / 'done' 已完成 / '' 默认（三者单选）
  function setNoteStatus(id, status) {
    const note = findNote(id);
    if (!note) return;
    const next = STATUS_META[status] ? status : '';
    if (noteStatus(note) === next) return;
    note.status = next;    // 始终写明确的值（而不是删掉字段），这样"改回默认"也能同步给其它设备
    bumpSync(note);        // 同步版本 bump（不动 updatedAt，避免改掉显示的修改时间）
    pendingSync.add(id);
    renderNoteList();
    saveNow();
    showToast(next ? ('已标记为「' + STATUS_META[next].label + '」') : '已恢复为默认状态');
  }

  // 把 dragId 拖到 targetId 的前面（before=true）或后面。
  // 跨组拖动 = 加入那一组（拖进「进行中」就变进行中、拖进「置顶」就置顶），
  // 否则松手后它会自己弹回原来的分组，很怪。
  function reorderNote(dragId, targetId, before) {
    const note = findNote(dragId);
    const target = findNote(targetId);
    if (!note || !target || note.id === target.id || note.trashed) return;

    const kind = groupKindOf(target);
    let changedGroup = false;
    if (groupKindOf(note) !== kind) {
      if (kind === 'pinned') note.pinned = true;       // 置顶是独立开关，保留原状态
      else { note.pinned = false; note.status = (kind === 'doing' || kind === 'done') ? kind : ''; }
      changedGroup = true;
    }

    // 目标组内、排除被拖那条之后的当前顺序
    let seq = sortNotes(
      notesInFolder(view.folderId).filter((n) => n.id !== dragId && groupKindOf(n) === kind), false);
    let at = seq.findIndex((n) => n.id === targetId);
    if (at < 0) return;
    if (!before) at += 1;

    let prev = seq[at - 1], next = seq[at];
    // 中点插入用久了两侧会挤到浮点精度极限，这时才整组重排一次（少见）
    if (prev && next && (orderKey(next) - orderKey(prev)) < ORDER_MIN_GAP) {
      seq.forEach((n, i) => {
        n.order = (i + 1) * ORDER_STEP;
        bumpSync(n); pendingSync.add(n.id);
      });
      prev = seq[at - 1]; next = seq[at];
    }
    note.order = pickOrder(prev, next);

    bumpSync(note);        // 不动 updatedAt：手动排个序不该改掉"修改时间"
    pendingSync.add(dragId);
    renderFolders();       // 跨组时文件夹计数不变，但状态图标要跟着刷新
    renderNoteList();
    saveNow();
    if (changedGroup) {
      showToast(kind === 'pinned' ? '已置顶' :
        (STATUS_META[kind] ? '已标记为「' + STATUS_META[kind].label + '」' : '已恢复为默认状态'));
    }
  }

  // 取相邻两条中间的序号；只有一侧邻居时往外让一个步长
  function pickOrder(prev, next) {
    const p = prev ? orderKey(prev) : null;
    const n = next ? orderKey(next) : null;
    if (p === null && n === null) return -now();       // 组里只剩它自己
    if (p === null) return n - ORDER_STEP;             // 放到最前
    if (n === null) return p + ORDER_STEP;             // 放到最后
    return p + (n - p) / 2;
  }

  function moveNote(id, folderId) {
    const note = findNote(id);
    if (!note) return;
    note.folderId = folderId;
    bumpSync(note);        // 同步版本 bump（保留原 updatedAt）
    pendingSync.add(id);
    afterRemoveFromView(id);
    saveNow();
    const name = folderId ? (findFolder(folderId) || {}).name : '所有备忘录';
    showToast(`已移动到「${name || '备忘录'}」`);
  }

  // ---------- 图片 ----------
  function readFileAsDataURL(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = reject;
      r.readAsDataURL(file);
    });
  }

  // ============ 插入图片：按图片本身的特征自动选上限和格式 ============
  // 不同类型的图对分辨率的敏感度差很远，一个固定值必然顾此失彼：
  //   · 密集 UI 截图：小字全靠像素，压一点就读不出来 → 要高分辨率、要 PNG（JPEG 会让
  //     文字边缘起毛刺）
  //   · 照片 / 连续色调：压到 2000px 肉眼看不出，但存成 PNG 会大到离谱 → 低上限 + JPEG
  // 实测这两类分得很开（相邻像素相同率 94% vs 2%，颜色数 117 vs 4663），可以自动判。
  const IMG_CAP_UI = 3000;      // 界面/文字类：保画质
  const IMG_CAP_PHOTO = 2000;   // 照片类：够看就行
  const IMG_PNG_LIMIT = 3 * 1024 * 1024;  // PNG 超过这个大小就改用 JPEG（见下面兜底二）
  const IMG_JPEG_Q = 0.92;

  // 在【原始分辨率】上取多块 1:1 的小块统计。
  // 注意不能先缩略再统计 —— 缩略会把平坦区和锐边都抹平，特征就没了。
  // 多取几块并分散开，避免整块落在空白区上。
  function analyzeImage(img) {
    const P = 200;
    const spots = [[.5,.5],[.25,.3],[.75,.7],[.5,.15],[.15,.6],[.85,.35],[.35,.8],[.65,.25]];
    const c = document.createElement('canvas');
    c.width = P; c.height = P;
    const g = c.getContext('2d', { willReadFrequently: true });
    let flat = 0, tot = 0, alpha = false;
    const colors = new Set();
    try {
      for (const [fx, fy] of spots) {
        const w = Math.min(P, img.width), h = Math.min(P, img.height);
        const sx = Math.max(0, Math.min(img.width - w, Math.round(img.width * fx - w / 2)));
        const sy = Math.max(0, Math.min(img.height - h, Math.round(img.height * fy - h / 2)));
        g.clearRect(0, 0, P, P);
        g.drawImage(img, sx, sy, w, h, 0, 0, w, h);   // 1:1，不缩放
        const d = g.getImageData(0, 0, w, h).data;
        for (let y = 0; y < h; y++) for (let x = 0; x < w - 1; x++) {
          const i = (y * w + x) * 4;
          if (d[i + 3] < 250) alpha = true;
          const df = Math.abs(d[i] - d[i+4]) + Math.abs(d[i+1] - d[i+5]) + Math.abs(d[i+2] - d[i+6]);
          if (df <= 6) flat++;                        // 和右邻居几乎一样 → 平坦（界面大色块）
          tot++;
          colors.add((d[i] >> 3 << 10) | (d[i+1] >> 3 << 5) | (d[i+2] >> 3));
        }
      }
    } catch (e) { return null; }                      // 取样失败就走保守分支
    return { flat: tot ? flat / tot : 1, colors: colors.size, alpha };
  }

  function drawScaled(img, cap) {
    const scale = Math.min(1, cap / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';               // 高质量重采样，小字更清楚
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  }

  async function processImage(file) {
    const dataUrl = await readFileAsDataURL(file);
    if (typeof dataUrl !== 'string') return dataUrl;
    return new Promise((resolve) => {
      const img = new Image();
      img.onerror = () => resolve(dataUrl);           // 解码失败就退回原图
      img.onload = () => {
        try {
          const a = analyzeImage(img);
          const srcIsPng = /^data:image\/png/.test(dataUrl);
          // 判定偏保守：只有【明显像照片】才降档，其余一律按界面截图保画质。
          // 判错方向也只是文件大一点，不会把小字压糊。
          const hasAlpha = !!(a && a.alpha);
          const isPhoto = !!a && !hasAlpha && a.colors >= 2500 && a.flat < 0.20;
          const cap = isPhoto ? IMG_CAP_PHOTO : IMG_CAP_UI;

          const needShrink = Math.max(img.width, img.height) > cap;
          // 不透明的 PNG 大得离谱（平滑渐变、或照片被存成了 PNG）→ 就算尺寸没超标也要换 JPEG，
          // 体积能差十几倍。这一条必须在"原样返回"之前判，否则会被捷径绕过去。
          const pngTooBig = srcIsPng && !hasAlpha && dataUrl.length > IMG_PNG_LIMIT;
          const photoAsPng = isPhoto && srcIsPng;

          if (!needShrink && !pngTooBig && !photoAsPng) {
            resolve(dataUrl); return;                 // 尺寸没超、格式也合适 → 原样存，零损失
          }
          const canvas = drawScaled(img, cap);
          // 有透明必须 PNG；否则 PNG 源且不是照片才保持 PNG（保住文字边缘），其余走 JPEG
          let usePng = hasAlpha || (srcIsPng && !isPhoto);
          let out = canvas.toDataURL(usePng ? 'image/png' : 'image/jpeg', IMG_JPEG_Q);

          // 兜底一：平滑渐变类的图又平坦又颜色少，会被判成"界面"，但存 PNG 大得离谱
          //（实测一张 3000x3000 的渐变图：PNG 13.4MB vs JPEG 1.0MB）。
          // 所以 PNG 结果过大且没有透明时，改用 JPEG 重编一次。
          if (usePng && !hasAlpha && out.length > IMG_PNG_LIMIT) {
            const jpg = canvas.toDataURL('image/jpeg', IMG_JPEG_Q);
            if (jpg.length < out.length) { out = jpg; usePng = false; }
          }
          // 兜底二：重新编码反而比原图还大（原图本身压得更好），那就别换
          resolve(out.length < dataUrl.length ? out : dataUrl);
        } catch (e) { resolve(dataUrl); }
      };
      img.src = dataUrl;
    });
  }

  async function insertImageFiles(files) {
    const note = findNote(view.noteId);
    if (!note || note.trashed) { showToast('请先选择一条可编辑的备忘录'); return; }
    for (const file of files) {
      if (!file.type.startsWith('image/')) continue;
      try {
        const url = await processImage(file);
        Editor.insertImage(url);
      } catch (e) { console.error(e); }
    }
  }

  // 把笔记里的图片复制到系统剪贴板（可粘贴到微信/Word 等别处）
  async function copyImageToClipboard(img) {
    const src = img && (img.currentSrc || img.src);
    if (!src) return;
    // 桌面端：走 Electron 系统原生剪贴板，最稳，能粘贴进微信/聊天/Word 等原生应用
    if (window.notesAPI && window.notesAPI.image && window.notesAPI.image.copy) {
      try {
        const ok = await window.notesAPI.image.copy(src);
        if (ok) { showToast('图片已复制，可粘贴到别处'); return; }
      } catch (_) { /* 落到下面的浏览器兜底 */ }
    }
    // 浏览器兜底：Canvas → ClipboardItem
    try {
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth || img.width;
      canvas.height = img.naturalHeight || img.height;
      canvas.getContext('2d').drawImage(img, 0, 0);
      const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
      if (blob && navigator.clipboard && window.ClipboardItem) {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        showToast('图片已复制，可粘贴到别处');
        return;
      }
      throw new Error('clipboard API 不可用');
    } catch (e) {
      // 再兜底：选中图片，让用户自己按 Ctrl/⌘+C
      const range = document.createRange();
      range.selectNode(img);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      showToast('已选中图片，按 Ctrl/⌘+C 复制');
    }
  }

  // 判断当前选区是否恰好是单张图片（用于 Cmd/Ctrl+C 时复制真图片而非 alt 文本"图片"）
  function selectedSingleImage() {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return null;
    const range = sel.getRangeAt(0);
    const sc = range.startContainer;
    // 点击图片后是 selectNode(img)：同一父节点内恰好选中一个 img 子节点
    if (sc.nodeType === 1 && range.endContainer === sc && (range.endOffset - range.startOffset) === 1) {
      const node = sc.childNodes[range.startOffset];
      if (node && node.tagName === 'IMG') return node;
    }
    // 兜底：选区内容只有一张 img、没有文字
    try {
      const frag = range.cloneContents();
      const imgs = Array.from(frag.querySelectorAll('img'));
      if (imgs.length === 1 && !(frag.textContent || '').trim()) {
        return Array.from(Editor.el.querySelectorAll('img')).find((i) => i.src === imgs[0].src) || null;
      }
    } catch (_) {}
    return null;
  }

  // ---------- 右键菜单 ----------
  function showContextMenu(x, y, items) {
    contextMenu.innerHTML = '';
    items.forEach((it) => {
      if (it.sep) {
        const s = document.createElement('div');
        s.className = 'cm-sep';
        contextMenu.appendChild(s);
        return;
      }
      const b = document.createElement('button');
      if (it.danger) b.className = 'danger';
      // radio=true：单选项，当前生效的那个左边打勾（状态菜单用）
      if (it.radio) {
        b.classList.add('cm-radio');
        const mark = document.createElement('span');
        mark.className = 'cm-check' + (it.checked ? ' on' : '');
        mark.textContent = '✓';
        b.appendChild(mark);
        // 图标位固定占宽（"默认"没有图标也留空位），三项文字才能对齐
        const i = document.createElement('span');
        i.className = 'cm-ico' + (it.ico ? ' cm-ico-' + it.ico : '');
        if (it.ico) i.innerHTML = ICON[it.ico];
        b.appendChild(i);
      }
      b.appendChild(document.createTextNode(it.label));
      b.addEventListener('click', () => { hideContextMenu(); it.onClick(); });
      contextMenu.appendChild(b);
    });
    contextMenu.hidden = false;
    const w = contextMenu.offsetWidth, h = contextMenu.offsetHeight;
    contextMenu.style.left = Math.min(x, window.innerWidth - w - 8) + 'px';
    contextMenu.style.top = Math.min(y, window.innerHeight - h - 8) + 'px';
  }
  function hideContextMenu() { contextMenu.hidden = true; }

  function noteContextItems(note) {
    if (note.trashed) {
      return [
        { label: '恢复备忘录', onClick: () => restoreNote(note.id) },
        { sep: true },
        { label: '立即永久删除', danger: true, onClick: () => {
          if (confirm('永久删除这条备忘录？此操作不可恢复。')) deleteForever(note.id);
        } }
      ];
    }
    const st = noteStatus(note);
    const items = [
      { label: note.pinned ? '取消置顶' : '置顶备忘录', onClick: () => togglePin(note.id) },
      // 状态（单选）：进行中 / 已完成 / 默认，决定在列表里的排序权重
      { sep: true },
      { label: '进行中', radio: true, checked: st === 'doing', ico: 'doing',
        onClick: () => setNoteStatus(note.id, 'doing') },
      { label: '已完成', radio: true, checked: st === 'done', ico: 'done',
        onClick: () => setNoteStatus(note.id, 'done') },
      { label: '默认（无状态）', radio: true, checked: !st,
        onClick: () => setNoteStatus(note.id, '') }
    ];
    // 移动到...
    const targets = [];
    if (note.folderId) targets.push({ label: '移出文件夹（所有备忘录）', onClick: () => moveNote(note.id, null) });
    data.folders.filter((f) => f.id !== note.folderId).forEach((f) => {
      targets.push({ label: `移动到「${f.name}」`, onClick: () => moveNote(note.id, f.id) });
    });
    if (targets.length) { items.push({ sep: true }); items.push(...targets); }
    items.push({ sep: true });
    items.push({ label: '删除', danger: true, onClick: () => moveNoteToTrash(note.id) });
    return items;
  }

  function folderContextItems(folder) {
    return [
      { label: '重命名', onClick: () => startRenameFolder(folder.id) },
      { sep: true },
      { label: '删除文件夹', danger: true, onClick: () => {
        if (confirm(`删除文件夹「${folder.name}」？里面的备忘录会移到最近删除。`)) deleteFolder(folder.id);
      } }
    ];
  }

  // ---------- 事件绑定 ----------
  function wireUI() {
    // 文件夹点击
    folderListEl.addEventListener('click', (e) => {
      const item = e.target.closest('.folder-item');
      if (!item) return;
      selectFolder(item.dataset.id);
    });
    folderListEl.addEventListener('dblclick', (e) => {
      const item = e.target.closest('.folder-item.user');
      if (item) startRenameFolder(item.dataset.id);
    });
    folderListEl.addEventListener('contextmenu', (e) => {
      const item = e.target.closest('.folder-item.user');
      if (!item) return;
      e.preventDefault();
      const folder = findFolder(item.dataset.id);
      if (folder) showContextMenu(e.clientX, e.clientY, folderContextItems(folder));
    });

    // 笔记列表点击
    noteListEl.addEventListener('click', (e) => {
      const item = e.target.closest('.note-item');
      if (!item) return;
      selectNote(item.dataset.id, false);
    });
    noteListEl.addEventListener('contextmenu', (e) => {
      const item = e.target.closest('.note-item');
      if (!item) return;
      e.preventDefault();
      const note = findNote(item.dataset.id);
      if (note) showContextMenu(e.clientX, e.clientY, noteContextItems(note));
    });

    // ---- 拖动笔记：拖到左侧文件夹归类 / 在列表里上下拖动排序 ----
    let draggingNoteId = null;
    let dropMark = null;   // { targetId, before } —— 当前要插入的位置
    const clearDropHints = () => folderListEl.querySelectorAll('.folder-item.drop-target').forEach((el) => el.classList.remove('drop-target'));
    const clearInsertMark = () => {
      noteListEl.querySelectorAll('.drop-before, .drop-after').forEach((el) => el.classList.remove('drop-before', 'drop-after'));
      dropMark = null;
    };
    // 搜索中 / 回收站里不排序：看到的只是部分列表，算出来的位置没有意义
    const canReorder = () => !view.query.trim() && view.folderId !== SPECIAL.TRASH;

    noteListEl.addEventListener('dragstart', (e) => {
      const item = e.target.closest('.note-item');
      if (!item) return;
      draggingNoteId = item.dataset.id;
      item.classList.add('dragging');
      try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', item.dataset.id); } catch (_) {}
    });
    noteListEl.addEventListener('dragend', (e) => {
      const item = e.target.closest('.note-item'); if (item) item.classList.remove('dragging');
      draggingNoteId = null; clearDropHints(); clearInsertMark();
    });
    noteListEl.addEventListener('dragover', (e) => {
      if (!draggingNoteId || !canReorder()) return;
      const item = e.target.closest('.note-item');
      if (!item || item.dataset.id === draggingNoteId) { clearInsertMark(); return; }
      e.preventDefault();                                   // 不 preventDefault 就不会触发 drop
      try { e.dataTransfer.dropEffect = 'move'; } catch (_) {}
      const r = item.getBoundingClientRect();
      const before = (e.clientY - r.top) < r.height / 2;    // 落在上半部分=插到它前面
      if (dropMark && dropMark.targetId === item.dataset.id && dropMark.before === before) return;
      clearInsertMark();
      item.classList.add(before ? 'drop-before' : 'drop-after');
      dropMark = { targetId: item.dataset.id, before };
    });
    noteListEl.addEventListener('dragleave', (e) => {
      if (!noteListEl.contains(e.relatedTarget)) clearInsertMark();
    });
    noteListEl.addEventListener('drop', (e) => {
      const id = draggingNoteId, mark = dropMark;
      draggingNoteId = null; clearInsertMark(); clearDropHints();
      if (!id || !mark || !canReorder()) return;
      e.preventDefault();
      reorderNote(id, mark.targetId, mark.before);
    });
    folderListEl.addEventListener('dragover', (e) => {
      if (!draggingNoteId) return;
      const item = e.target.closest('.folder-item');
      if (!item) return;
      e.preventDefault();
      try { e.dataTransfer.dropEffect = 'move'; } catch (_) {}
      if (!item.classList.contains('drop-target')) { clearDropHints(); item.classList.add('drop-target'); }
    });
    folderListEl.addEventListener('dragleave', (e) => {
      const item = e.target.closest('.folder-item');
      if (item && !item.contains(e.relatedTarget)) item.classList.remove('drop-target');
    });
    folderListEl.addEventListener('drop', (e) => {
      const item = e.target.closest('.folder-item');
      const noteId = draggingNoteId;
      draggingNoteId = null; clearDropHints();
      if (!item || !noteId) return;
      e.preventDefault();
      const target = item.dataset.id;
      if (target === SPECIAL.TRASH) { moveNoteToTrash(noteId); return; }   // 拖到「最近删除」= 删除
      moveNote(noteId, target === SPECIAL.ALL ? null : target);            // 拖到「所有备忘录」= 移出文件夹
    });

    // 新建
    $('newNoteBtn').addEventListener('click', newNote);
    $('newFolderBtn').addEventListener('click', newFolder);

    // 搜索
    searchInput.addEventListener('input', () => {
      view.query = searchInput.value;
      searchWrap.classList.toggle('has-text', !!searchInput.value);
      const list = sortNotes(currentListNotes(), view.folderId === SPECIAL.TRASH);
      view.noteId = list.length ? list[0].id : null;
      renderNoteList();
      renderEditor();
    });
    searchClear.addEventListener('click', () => {
      searchInput.value = '';
      view.query = '';
      searchWrap.classList.remove('has-text');
      selectFolder(view.folderId);
      searchInput.focus();
    });

    // 主题
    themeBtn.addEventListener('click', toggleTheme);

    // 边栏收起 / 展开
    sidebarToggle.addEventListener('click', () => toggleSidebar());

    // 局域网同步
    syncBtn.addEventListener('click', openSyncModal);
    $('syncClose').addEventListener('click', closeSyncModal);
    $('syncToggle').addEventListener('click', toggleSync);
    $('syncForce').addEventListener('click', forceSyncFromHere);
    $('syncPull').addEventListener('click', doPullNow);
    syncModal.addEventListener('click', (e) => { if (e.target === syncModal) closeSyncModal(); });

    // 扫码分享
    $('shareClose').addEventListener('click', closeShareModal);
    shareModal.addEventListener('click', (e) => { if (e.target === shareModal) closeShareModal(); });
    $('shareStop').addEventListener('click', toggleShareCurrent);
    $('shareStopAll').addEventListener('click', () => {
      Share.stopAll().then(() => { showToast('已停止所有分享'); if (!shareModal.hidden) renderShare(); });
    });
    $('shareIface').addEventListener('change', (e) => { sharePick = parseInt(e.target.value, 10) || 0; renderShare(); });
    $('shareCopy').addEventListener('click', () => {
      const input = $('shareUrl');
      if (!input.value) return;
      const done = () => {
        const b = $('shareCopy');
        b.classList.add('done'); b.textContent = '已复制';
        clearTimeout(b._t);
        b._t = setTimeout(() => { b.classList.remove('done'); b.textContent = '复制'; }, 1400);
      };
      // 剪贴板 API 偶尔会被拒（没焦点等），退回老办法，别让"复制"点了没反应
      const fallback = () => { input.select(); try { document.execCommand('copy'); } catch (_) {} done(); };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(input.value).then(done, fallback);
      } else fallback();
    });

    // 拖动分隔线调整列表宽度（编辑区自动填充剩余空间）
    const LIST_MIN = 240;
    // 上限跟着窗口走，和样式里的 min(var(--list-w), 38vw/46vw) 对齐。
    // 不对齐的话：窗口窄时 CSS 已经把列表卡住了，鼠标却还能往右拖，手感像卡死，
    // 而且存下来的宽度在换大窗口时会突然跳一下。
    const listMax = () => {
      const ratio = appEl.classList.contains('sidebar-collapsed') ? 0.46 : 0.38;
      return Math.max(LIST_MIN, Math.min(640, Math.round(window.innerWidth * ratio)));
    };
    let resizing = false;
    listResizer.addEventListener('mousedown', (e) => {
      e.preventDefault();
      resizing = true;
      appEl.classList.add('resizing');
    });
    window.addEventListener('mousemove', (e) => {
      if (!resizing) return;
      const left = listPaneEl.getBoundingClientRect().left;
      let w = Math.round(e.clientX - left);
      w = Math.max(LIST_MIN, Math.min(listMax(), w));
      appEl.style.setProperty('--list-w', w + 'px');
    });
    window.addEventListener('mouseup', () => {
      if (!resizing) return;
      resizing = false;
      appEl.classList.remove('resizing');
      const w = appEl.style.getPropertyValue('--list-w');
      if (w) localStorage.setItem('qingji-listw', w.trim());
    });
    // 双击分隔线恢复默认宽度
    listResizer.addEventListener('dblclick', () => {
      appEl.style.removeProperty('--list-w');
      localStorage.removeItem('qingji-listw');
    });

    // 工具栏：mousedown 阻止默认，保住编辑器选区
    toolbar.addEventListener('mousedown', (e) => {
      if (e.target.closest('.tb-btn') || e.target.closest('.popover')) e.preventDefault();
    });
    toolbar.addEventListener('click', (e) => {
      const btn = e.target.closest('.tb-btn');
      if (!btn) return;
      handleToolbarCmd(btn.dataset.cmd, btn);
    });

    // 文字样式弹出面板
    formatPopover.addEventListener('mousedown', (e) => e.preventDefault());
    formatPopover.addEventListener('click', (e) => {
      const it = e.target.closest('.pop-item');
      if (!it) return;
      Editor.setBlock(it.dataset.style);
      hidePopover();
      updateToolbarState();
    });

    // 图片选择
    imageInput.addEventListener('change', async () => {
      await insertImageFiles(Array.from(imageInput.files));
      imageInput.value = '';
    });

    // 离开输入状态（编辑器失焦 / 窗口切走）→ 立刻把打字期间攒下的对端版本合并进来
    Editor.el.addEventListener('blur', () => {
      flushEditor();
      clearTimeout(metaTimer);
      if (editorNoteId) updateListMeta(editorNoteId);
      flushDeferred();
    });
    window.addEventListener('blur', () => flushDeferred());
    window.addEventListener('focus', () => flushDeferred());

    // 编辑器焦点/选区 → 更新工具栏、列表焦点态
    Editor.el.addEventListener('focus', () => listPaneEl.classList.remove('focused'));
    Editor.el.addEventListener('keyup', updateToolbarState);
    Editor.el.addEventListener('mouseup', updateToolbarState);
    // 只听 keyup/mouseup 会漏掉一些选区变化，最典型的是：已经选中一段文字后，
    // 再点进选区内部放光标 —— Chrome 把 mousedown 当成"可能要拖动选中文本"，
    // 要到 mouseup【之后】才收起选区，于是 mouseup 时读到的还是旧选区，
    // 工具栏高亮就不跟手了。改成选区一变就刷新，用 rAF 合并连续变化（拖选时每帧最多一次）。
    let tbRaf = 0;
    document.addEventListener('selectionchange', () => {
      if (tbRaf) return;
      tbRaf = requestAnimationFrame(() => {
        tbRaf = 0;
        if (document.activeElement === Editor.el) updateToolbarState();
      });
    });

    // ---- 标题框 ----
    Find.wire();
    const focusBodyStart = () => {
      Editor.el.focus();
      const r = document.createRange();
      r.setStart(Editor.el, 0); r.collapse(true);
      const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
    };
    const focusTitleEnd = () => {
      titleEl.focus();
      const r = document.createRange();
      r.selectNodeContents(titleEl); r.collapse(false);
      const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
    };
    titleEl.addEventListener('input', () => { syncTitlePlaceholder(); onEditorChange(); });
    titleEl.addEventListener('blur', syncTitlePlaceholder);
    titleEl.addEventListener('keydown', (e) => {
      // 标题就一行，回车/向下/Tab 都是「去写正文」
      if (e.key === 'Enter' || e.key === 'Tab' || (e.key === 'ArrowDown' && !e.shiftKey)) {
        e.preventDefault(); focusBodyStart();
      }
    });
    // 标题只收纯文本：从网页上复制一段过来不该把一堆标签塞进标题
    titleEl.addEventListener('paste', (e) => {
      e.preventDefault();
      const t = (e.clipboardData && e.clipboardData.getData('text/plain')) || '';
      document.execCommand('insertText', false, t.replace(/\r?\n/g, ' ').trim());
    });
    // 正文最开头按退格 / 向上 → 回到标题（只移光标，不删东西）
    const caretAtBodyStart = () => {
      const sel = window.getSelection();
      if (!sel || !sel.isCollapsed || !sel.rangeCount || !sel.anchorNode) return false;
      if (!Editor.el.contains(sel.anchorNode)) return false;
      const r = document.createRange();
      r.selectNodeContents(Editor.el);
      try { r.setEnd(sel.anchorNode, sel.anchorOffset); } catch (_) { return false; }
      return r.toString().length === 0;
    };
    Editor.el.addEventListener('keydown', (e) => {
      if ((e.key === 'Backspace' || e.key === 'ArrowUp') && caretAtBodyStart()) {
        if (titleEl.contentEditable === 'false') return;
        e.preventDefault(); focusTitleEnd();
      }
    });

    // 粘贴：图片 → 插入；富文本 → 清理内联样式后插入（避免把标题字号等带进来）
    Editor.el.addEventListener('paste', async (e) => {
      const cd = e.clipboardData;
      const items = (cd || {}).items || [];
      const imgs = [];
      for (const it of items) if (it.type && it.type.startsWith('image/')) { const f = it.getAsFile(); if (f) imgs.push(f); }
      if (imgs.length) { e.preventDefault(); await insertImageFiles(imgs); return; }
      const html = cd && cd.getData && cd.getData('text/html');
      if (html && html.trim()) {
        e.preventDefault();
        Editor.insertCleanHTML(html);
      }
    });

    // 右键图片 → 复制 / 删除
    Editor.el.addEventListener('contextmenu', (e) => {
      if (e.target.tagName !== 'IMG') return;
      e.preventDefault();
      const img = e.target;
      const items = [{ label: '复制图片', onClick: () => copyImageToClipboard(img) }];
      const note = findNote(view.noteId);
      if (note && !note.trashed) {
        items.push({ sep: true });
        items.push({ label: '删除图片', danger: true, onClick: () => { img.remove(); onEditorChange(); } });
      }
      showContextMenu(e.clientX, e.clientY, items);
    });

    // 选中图片按 Cmd/Ctrl+C → 复制真图片（否则默认只会复制 alt 文本"图片"）
    Editor.el.addEventListener('copy', (e) => {
      const img = selectedSingleImage();
      if (!img) return;            // 普通文字复制照旧
      e.preventDefault();
      copyImageToClipboard(img);
    });

    // 点击图片 → 放大预览（灯箱）
    Editor.el.addEventListener('click', (e) => {
      if (e.target && e.target.tagName === 'IMG') openLightbox(e.target.currentSrc || e.target.src);
    });

    // 把图片拖到其它应用（微信、访达等）→ 走 Electron 原生拖拽，拖出真的图片文件
    let ownImageDragUntil = 0; // 正在把"自己的图片"往外拖的时间窗，用于抑制编辑区的"松开以插入"提示
    Editor.el.addEventListener('dragstart', (e) => {
      if (e.target && e.target.tagName === 'IMG' &&
          window.notesAPI && window.notesAPI.image && window.notesAPI.image.startDrag) {
        ownImageDragUntil = Date.now() + 5000;
        e.preventDefault();
        window.notesAPI.image.startDrag(e.target.currentSrc || e.target.src);
      }
    });
    document.addEventListener('dragend', () => { ownImageDragUntil = 0; });

    // 拖拽图片到编辑区（仅当从外部拖入文件时提示插入；拖自己的图出去不提示、也不重复插回）
    editorPaneEl.addEventListener('dragover', (e) => {
      if (Date.now() < ownImageDragUntil) return;
      if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) {
        e.preventDefault();
        editorPaneEl.classList.add('drag-over');
      }
    });
    editorPaneEl.addEventListener('dragleave', (e) => {
      if (e.target === editorPaneEl) editorPaneEl.classList.remove('drag-over');
    });
    editorPaneEl.addEventListener('drop', async (e) => {
      editorPaneEl.classList.remove('drag-over');
      if (Date.now() < ownImageDragUntil) { ownImageDragUntil = 0; return; }
      if (e.dataTransfer && e.dataTransfer.files.length) {
        e.preventDefault();
        // 把光标定位到拖放落点，图片就插在鼠标松开的位置，而不是上次的光标处
        const r = document.caretRangeFromPoint ? document.caretRangeFromPoint(e.clientX, e.clientY) : null;
        if (r && Editor.el.contains(r.startContainer)) {
          Editor.el.focus();
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(r);
          Editor.saveSelection();
        }
        await insertImageFiles(Array.from(e.dataTransfer.files));
      }
    });

    // 全局点击关闭菜单/弹层
    document.addEventListener('click', (e) => {
      if (!contextMenu.hidden && !contextMenu.contains(e.target)) hideContextMenu();
      if (!formatPopover.hidden && !formatPopover.contains(e.target) && !e.target.closest('[data-cmd="format"]')) hidePopover();
    });
    // ---- 灯箱：滚轮缩放 / 拖动平移 / 双击复位 / 点背景关闭 ----
    const lb = $('lightbox');
    const lbImg = $('lightboxImg');
    if (lb) {
      // 滚轮缩放。触控板双指捏合在 Chromium 里也是 wheel + ctrlKey，一并走这里。
      // passive:false 才能 preventDefault，否则会把整页滚动带起来。
      lb.addEventListener('wheel', (e) => {
        e.preventDefault();
        const step = e.ctrlKey ? 0.01 : 0.0022;          // 捏合的 deltaY 粒度更细
        lbZoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * step));
      }, { passive: false });

      // 放大后按住拖动平移
      lbImg.addEventListener('mousedown', (e) => {
        if (lbScale <= 1) return;
        e.preventDefault();
        lbDragging = true; lbMoved = false;
        lbFromX = e.clientX - lbX; lbFromY = e.clientY - lbY;
        lbApply(false);
      });
      window.addEventListener('mousemove', (e) => {
        if (!lbDragging) return;
        lbX = e.clientX - lbFromX; lbY = e.clientY - lbFromY;
        lbMoved = true;
        lbClampPan();
        lbApply(false);
      });
      window.addEventListener('mouseup', () => {
        if (!lbDragging) return;
        lbDragging = false;
        lbApply(false);
        setTimeout(() => { lbMoved = false; }, 0);       // 让紧跟着的 click 知道刚才是在拖动
      });

      // 双击：在 1 倍和 2.5 倍之间切换（放大时以光标为中心）
      lbImg.addEventListener('dblclick', (e) => {
        e.preventDefault(); e.stopPropagation();
        clearTimeout(lbCloseTimer);                       // 撤销上一下 click 排的"关闭"
        if (lbScale > 1) lbReset();
        else lbZoomAt(e.clientX, e.clientY, 2.5);
      });

      lb.addEventListener('click', (e) => {
        if (lbMoved) return;                              // 刚拖完，别误关
        if (e.target !== lbImg) { closeLightbox(); return; }   // 点背景：立刻关
        if (lbScale > 1) return;                          // 放大状态下点图片：在看图，不关
        // 点图片本身仍沿用"点一下关掉"的老习惯，但要给双击留机会：
        // 浏览器的事件顺序是 click → dblclick，直接关的话双击放大永远触发不了。
        clearTimeout(lbCloseTimer);
        lbCloseTimer = setTimeout(closeLightbox, 260);
      });
    }
    document.addEventListener('keydown', (e) => {
      // 灯箱里的键盘缩放：+ / - / 0 复位
      if (lightboxOpen() && !e.metaKey && !e.ctrlKey) {
        const cx = window.innerWidth / 2, cy = window.innerHeight / 2;
        if (e.key === '+' || e.key === '=') { e.preventDefault(); lbZoomAt(cx, cy, 1.25); return; }
        if (e.key === '-' || e.key === '_') { e.preventDefault(); lbZoomAt(cx, cy, 1 / 1.25); return; }
        if (e.key === '0') { e.preventDefault(); lbReset(); return; }
      }
      if (e.key === 'Escape') { hideContextMenu(); hidePopover(); if (!syncModal.hidden) closeSyncModal(); if (!shareModal.hidden) closeShareModal(); if (lb && !lb.hidden) closeLightbox(); if (Find.isOpen()) { Find.close(); Editor.focus(); } }
      // Ctrl/Cmd + \ 收起/展开边栏（Electron 与浏览器都可用，无菜单冲突）
      if ((e.metaKey || e.ctrlKey) && e.key === '\\') { e.preventDefault(); toggleSidebar(); }
    });

    // 快捷键：浏览器预览时用 keydown；Electron 里交给原生菜单以免重复触发
    if (!Storage.hasElectron) {
      document.addEventListener('keydown', (e) => {
        const mod = e.metaKey || e.ctrlKey;
        if (mod && !e.shiftKey && e.key.toLowerCase() === 'n') { e.preventDefault(); newNote(); }
        else if (mod && e.shiftKey && e.key.toLowerCase() === 'n') { e.preventDefault(); newFolder(); }
        // Ctrl/Cmd+F 按记事本的习惯用作「在当前这条里查找」，搜全部笔记挪到 Shift+F
        else if (mod && e.shiftKey && e.key.toLowerCase() === 'f') { e.preventDefault(); searchInput.focus(); searchInput.select(); }
        else if (mod && e.key.toLowerCase() === 'f') { e.preventDefault(); Find.open(); }
        else if (mod && e.shiftKey && e.key.toLowerCase() === 'l') { e.preventDefault(); toggleTheme(); }
      });
    } else if (window.notesAPI.onMenuAction) {
      window.notesAPI.onMenuAction((ch) => {
        if (ch === 'menu:new-note') newNote();
        else if (ch === 'menu:new-folder') newFolder();
        else if (ch === 'menu:search') { searchInput.focus(); searchInput.select(); }
        else if (ch === 'menu:find') Find.open();
        else if (ch === 'menu:toggle-theme') toggleTheme();
      });
    }

    // 关闭前同步落盘，确保最后一次编辑不因异步 IPC 竞态丢失
    window.addEventListener('beforeunload', () => {
      clearTimeout(saveTimer);
      flushEditor();        // 最后一次输入必须写回再落盘
      Storage.saveSync(data);
    });
  }

  function handleToolbarCmd(cmd, btn) {
    switch (cmd) {
      case 'format': togglePopover(btn); return;
      case 'bold': Editor.exec('bold'); break;
      case 'italic': Editor.exec('italic'); break;
      case 'underline': Editor.exec('underline'); break;
      case 'strike': Editor.exec('strikeThrough'); break;
      case 'bullet': Editor.toggleBullet(); break;
      case 'checklist': Editor.toggleChecklist(); break;
      case 'image': Editor.saveSelection(); imageInput.click(); break;
      case 'pin': if (view.noteId) togglePin(view.noteId); return;
      case 'delete': handleDeleteCurrent(); return;
      case 'share': openShareModal(); return;
      case 'sync-now': doForceSync(false); return;
      case 'pull-now': doPullNow(); return;
    }
    updateToolbarState();
  }

  function handleDeleteCurrent() {
    const note = findNote(view.noteId);
    if (!note) return;
    if (note.trashed) {
      if (confirm('永久删除这条备忘录？此操作不可恢复。')) deleteForever(note.id);
    } else {
      moveNoteToTrash(note.id);
    }
  }

  function togglePopover(btn) {
    if (!formatPopover.hidden) { hidePopover(); return; }
    formatPopover.hidden = false;
    formatPopover.style.left = (btn.offsetLeft) + 'px';
    // 标记当前样式
    const s = Editor.queryState();
    formatPopover.querySelectorAll('.pop-item').forEach((it) => {
      it.classList.toggle('active', it.dataset.style === s.block);
    });
  }
  function hidePopover() { formatPopover.hidden = true; }

  // 清理超过保留期的回收站笔记。render=true 时刷新界面（用于常驻运行时的定时清理）。
  function purgeTrash(render) {
    let changed = false;
    const trashCutoff = now() - TRASH_KEEP_DAYS * 86400000;
    const tombCutoff = now() - TOMBSTONE_KEEP_DAYS * 86400000;
    // 回收站里超过保留期的 → 转成删除墓碑（这样删除也能同步到其它设备）
    data.notes.forEach((n) => {
      if (n.trashed && !n.deleted && n.trashedAt && n.trashedAt < trashCutoff) {
        n.deleted = true; n.deletedAt = now(); bumpSync(n); n.content = '';
        pendingSync.add(n.id); changed = true;
      }
    });
    // 非常久以前的墓碑 → 真正移除（此时各设备早已同步过这条删除）
    const bn = data.notes.length, bf = data.folders.length;
    data.notes = data.notes.filter((n) => !(n.deleted && n.deletedAt && n.deletedAt < tombCutoff));
    data.folders = data.folders.filter((f) => !(f.deleted && f.deletedAt && f.deletedAt < tombCutoff));
    if (data.notes.length !== bn || data.folders.length !== bf) changed = true;
    if (!changed) return;
    if (view.noteId && !findNote(view.noteId)) view.noteId = null;
    if (render) { renderFolders(); renderNoteList(); renderEditor(); }
    scheduleSave();
  }

  // ---------- 查找 / 替换（Ctrl/Cmd+F，只作用于正文）----------
  // 高亮走 CSS Custom Highlight API：它只是给 Range 上色，一个标签都不往正文里插。
  // 换成插 <mark> 的话，note.content 会跟着脏掉，存盘、同步、冲突合并全要受牵连。
  const Find = (() => {
    const HL_ALL = 'qj-find', HL_CUR = 'qj-find-current';
    const MAX_MATCHES = 5000;      // 封顶，免得在超大笔记里搜一个「的」把界面卡死
    let matches = [], current = -1, caseSensitive = false, opened = false, runTimer = null;

    const q = () => $('findInput'), rp = () => $('replaceInput');
    const canHL = () => !!(window.CSS && CSS.highlights && window.Highlight);
    const trashed = () => { const n = findNote(view.noteId); return !n || !!n.trashed; };

    function clearPaint() { if (canHL()) { CSS.highlights.delete(HL_ALL); CSS.highlights.delete(HL_CUR); } }
    function paint() {
      if (!canHL()) return;
      if (!matches.length) return clearPaint();
      CSS.highlights.set(HL_ALL, new Highlight(...matches));
      if (current >= 0 && matches[current]) CSS.highlights.set(HL_CUR, new Highlight(matches[current]));
      else CSS.highlights.delete(HL_CUR);
    }

    // 把正文里所有文本节点拼成一整条字符串，同时记下每个节点在这条串里的起点，
    // 这样跨越加粗/链接等标签的匹配也能还原成一个 Range
    function buildIndex() {
      const walker = document.createTreeWalker(Editor.el, NodeFilter.SHOW_TEXT, null);
      let text = ''; const map = []; let n;
      while ((n = walker.nextNode())) {
        const v = n.nodeValue || '';
        if (!v) continue;
        map.push({ node: n, start: text.length });
        text += v;
      }
      return { text, map };
    }
    function locate(map, pos) {
      let lo = 0, hi = map.length - 1, ans = 0;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (map[mid].start <= pos) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
      return map[ans];
    }
    function makeRange(map, start, end) {
      const a = locate(map, start), b = locate(map, end - 1);
      if (!a || !b) return null;
      try {
        const r = document.createRange();
        r.setStart(a.node, start - a.start);
        r.setEnd(b.node, end - b.start);
        return r;
      } catch (_) { return null; }
    }

    function run(keepCurrent) {
      const needleRaw = q() ? q().value : '';
      matches = [];
      if (!opened || !needleRaw) { current = -1; clearPaint(); updateUI(); return; }
      const idx = buildIndex();
      if (!idx.map.length) { current = -1; clearPaint(); updateUI(); return; }
      const hay = caseSensitive ? idx.text : idx.text.toLowerCase();
      const needle = caseSensitive ? needleRaw : needleRaw.toLowerCase();
      let i = 0;
      while (matches.length < MAX_MATCHES) {
        const at = hay.indexOf(needle, i);
        if (at === -1) break;
        const r = makeRange(idx.map, at, at + needle.length);
        if (r) matches.push(r);
        i = at + needle.length;
      }
      if (!matches.length) current = -1;
      else if (!keepCurrent || current < 0 || current >= matches.length) current = 0;
      paint(); updateUI();
      if (!keepCurrent) reveal();
    }

    function reveal() {
      const r = matches[current];
      if (!r) return;
      const rect = r.getBoundingClientRect();
      if (!rect.width && !rect.height) return;
      const box = editorScrollEl.getBoundingClientRect();
      if (rect.top < box.top + 48 || rect.bottom > box.bottom - 48) {
        editorScrollEl.scrollTop += rect.top - box.top - box.height / 3;
      }
    }
    function go(d) {
      if (!matches.length) return;
      current = (current + d + matches.length) % matches.length;
      paint(); reveal(); updateUI();
    }

    function updateUI() {
      const c = $('findCount');
      if (c) {
        c.textContent = matches.length ? (current + 1) + '/' + matches.length +
          (matches.length >= MAX_MATCHES ? '+' : '') : '0/0';
        c.classList.toggle('none', !!(q() && q().value) && !matches.length);
      }
      const noHit = !matches.length;
      $('findPrev').disabled = noHit;
      $('findNext').disabled = noHit;
      $('replaceOne').disabled = noHit || trashed();
      $('replaceAll').disabled = noHit || trashed();
    }

    // 用 execCommand 而不是直接改 DOM：这样走的是浏览器自己的编辑管线，Cmd+Z 还能撤销
    function applyReplace(range, to) {
      Editor.el.focus();
      const sel = window.getSelection();
      sel.removeAllRanges(); sel.addRange(range);
      if (to) document.execCommand('insertText', false, to);
      else document.execCommand('delete');   // insertText 传空串在 Chromium 下是空操作，删不掉
    }

    function replaceCurrent() {
      if (trashed() || current < 0 || !matches[current]) return;
      const at = current;
      applyReplace(matches[at], rp().value);
      onEditorChange();
      current = at;          // 这一处没了，原位自然就落到下一处
      run(true);
      reveal();
      q().focus();
    }

    function replaceAll() {
      if (trashed() || !matches.length) return;
      const to = rp().value, n = matches.length;
      // 倒着替换：先改后面的，前面那些 Range 的位置就不会被挪动
      for (let i = n - 1; i >= 0; i--) applyReplace(matches[i], to);
      onEditorChange();
      current = -1;
      run(false);
      showToast('已替换 ' + n + ' 处');
      q().focus();
    }

    function open() {
      if (!findNote(view.noteId)) { showToast('请先选择一条备忘录'); return; }
      opened = true;
      findBar.hidden = false;
      // 正文里选中了一小段 → 直接拿它当搜索词，和各类编辑器的习惯一致
      const sel = String(window.getSelection() || '');
      if (sel && sel.length <= 80 && sel.indexOf('\n') === -1 && Editor.el.contains(window.getSelection().anchorNode)) q().value = sel;
      q().focus(); q().select();
      run(false);
    }
    function close() {
      opened = false;
      findBar.hidden = true;
      matches = []; current = -1;
      clearPaint();
    }
    function refresh() { if (opened) run(true); }

    function wire() {
      q().addEventListener('input', () => { clearTimeout(runTimer); runTimer = setTimeout(() => run(false), 120); });
      q().addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); go(e.shiftKey ? -1 : 1); }
        else if (e.key === 'Escape') { e.preventDefault(); close(); Editor.focus(); }
      });
      rp().addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); replaceCurrent(); }
        else if (e.key === 'Escape') { e.preventDefault(); close(); Editor.focus(); }
      });
      $('findNext').addEventListener('click', () => go(1));
      $('findPrev').addEventListener('click', () => go(-1));
      $('findClose').addEventListener('click', () => { close(); Editor.focus(); });
      $('findCase').addEventListener('click', (e) => {
        caseSensitive = !caseSensitive;
        e.currentTarget.classList.toggle('active', caseSensitive);
        run(false);
      });
      $('replaceOne').addEventListener('click', replaceCurrent);
      $('replaceAll').addEventListener('click', replaceAll);
      // 点面板上的按钮不该抢走正文里的选区
      findBar.addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
    }

    return { wire, open, close, refresh, isOpen: () => opened };
  })();

  // ---------- 启动 ----------
  async function init() {
    applyTheme(currentTheme());
    // 显示版本号（右下角），便于区分当前用的是哪个版本
    const verEl = document.getElementById('appVersion');
    if (verEl) {
      const v = (window.notesAPI && window.notesAPI.appVersion) || '';
      verEl.textContent = v ? 'v' + v : '';
    }
    // 恢复边栏收起状态（加载时不播放动画，避免闪一下）
    appEl.classList.add('no-anim');
    if (localStorage.getItem('qingji-sidebar') === '1') {
      appEl.classList.add('sidebar-collapsed');
      sidebarToggle.classList.add('active');
    }
    // 恢复上次拖动的列表宽度
    const savedListW = localStorage.getItem('qingji-listw');
    if (savedListW) appEl.style.setProperty('--list-w', savedListW);
    requestAnimationFrame(() => requestAnimationFrame(() => appEl.classList.remove('no-anim')));

    data = await Storage.load();
    if (!data.folders) data.folders = [];
    if (!data.notes) data.notes = [];

    // 启动时清理一次过期回收站，并每 6 小时清理一次（应对长时间常驻不重启）
    purgeTrash(false);
    setInterval(() => purgeTrash(true), 6 * 60 * 60 * 1000);

    Editor.setOnChange(onEditorChange);
    wireUI();

    // 首次使用：放一条欢迎笔记
    if (!data.notes.length && !data.folders.length && !localStorage.getItem('qingji-seeded')) {
      localStorage.setItem('qingji-seeded', '1');
      data.notes.push({
        id: genId('n'), folderId: null,
        content: '<h1>欢迎使用轻记 👋</h1><p>这是一个类似苹果备忘录的小工具。</p>' +
          '<ul class="checklist"><li>点这个圆圈可以打勾</li><li class="checked">支持可勾选的清单</li></ul>' +
          '<p>试试上方工具栏：<b>加粗</b>、<i>斜体</i>、标题、清单、插入图片。</p>' +
          '<p>左侧可以新建文件夹分类，右上角放大镜旁能搜索。所有内容都会<b>自动保存</b>。</p>',
        pinned: false, trashed: false, createdAt: now(), updatedAt: now()
      });
      saveNow();
    }

    renderFolders();
    const first = sortNotes(currentListNotes(), false)[0];
    view.noteId = first ? first.id : null;
    renderNoteList();
    renderEditor();

    // 局域网同步：接入（若上次开着会自动开始）
    Sync.init({ getData: () => { flushEditor(); return data; }, applyIncoming: applyIncoming, onStatusChange: onSyncStatus, onPullDone: onPullDone });
    renderSyncStatus(Sync.getStatus());

    // 扫码分享：接入（应用启动时不会有任何分享，必须由用户点开才开服务）
    Share.init({ getNote: sharePayload, applyIncoming: onWebEdit, onStatusChange: onShareStatus });
    updateShareBtn();
  }

  init();
})();
