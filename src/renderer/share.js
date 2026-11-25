/* ============================================================
   扫码分享 —— 渲染层。
   主进程(share.js)负责起网页服务，这里负责：
     · 告诉它分享哪一条、随时把最新内容推过去
     · 把手机改回来的内容交给 applyIncoming，走和局域网同步同一套合并逻辑
   所以手机上改的东西，一样会接着同步到你其它台电脑上。
   ============================================================ */
const Share = (() => {
  let hooks = null;                 // { getNote, applyIncoming, onStatusChange }
  let status = { port: 0, running: false, shares: [] };
  const pushed = new Map();         // noteId -> 上次推给主进程的内容快照，避免白推

  const api = () => (window.notesAPI && window.notesAPI.share) || null;
  const available = () => !!api();

  function init(h) {
    hooks = h;
    if (!available()) return;       // 浏览器预览里没有这个能力
    api().onIncoming((p) => { if (hooks && hooks.applyIncoming && p) hooks.applyIncoming(p); });
    api().onStatus((s) => {
      status = s || status;
      if (hooks && hooks.onStatusChange) hooks.onStatusChange(status);
    });
    // 开场先问一次主进程"现在在分享什么"。
    // 正常启动时当然什么都没有，但界面重载（Cmd+R / 渲染进程崩溃重启）不会走到窗口的
    // closed 事件，主进程那边的分享还挂着。不对一次账的话，界面以为没分享、
    // 不再推送新内容，手机那页就卡在旧版本上，而且用户连「停止分享」都点不到。
    sync();
  }

  async function sync() {
    if (!available()) return status;
    status = (await api().status()) || status;
    if (hooks && hooks.onStatusChange) hooks.onStatusChange(status);
    return status;
  }

  async function start(noteId) {
    if (!available()) return { ok: false, error: '扫码分享只在桌面应用里可用' };
    if (!hooks) return { ok: false, error: '还没准备好' };
    const note = hooks.getNote(noteId);
    if (!note) return { ok: false, error: '找不到这条备忘录' };
    const res = await api().start(note);
    if (res && res.ok) snapshot(noteId, note);
    await sync();
    return res;
  }

  async function stop(noteId) {
    if (!available()) return status;
    pushed.delete(noteId);
    status = (await api().stop(noteId)) || status;
    if (hooks && hooks.onStatusChange) hooks.onStatusChange(status);
    return status;
  }

  async function stopAll() {
    if (!available()) return status;
    pushed.clear();
    status = (await api().stopAll()) || status;
    if (hooks && hooks.onStatusChange) hooks.onStatusChange(status);
    return status;
  }

  function snapshot(noteId, note) {
    pushed.set(noteId, { content: note.content || '', title: note.title || '', trashed: !!note.trashed });
  }
  function unchanged(noteId, note) {
    const p = pushed.get(noteId);
    return !!p && p.content === (note.content || '') && p.title === (note.title || '') && p.trashed === !!note.trashed;
  }

  // 每次落盘后调一次：把正在分享的那几条的最新内容推给主进程。
  // 不区分改动是本机敲的还是别的设备同步过来的 —— 以当前内容为准，手机永远看到最新的。
  function refresh() {
    if (!available() || !hooks) return;
    const list = status.shares || [];
    if (!list.length) return;
    list.forEach((s) => {
      const note = hooks.getNote(s.noteId);
      if (!note) { api().update({ id: s.noteId, deleted: true }); pushed.delete(s.noteId); return; }
      if (unchanged(s.noteId, note)) return;
      snapshot(s.noteId, note);
      api().update(note);
    });
  }

  const infoOf = (noteId) => (status.shares || []).find((s) => s.noteId === noteId) || null;

  return {
    init, start, stop, stopAll, refresh, sync,
    available,
    infoOf,
    isShared: (noteId) => !!infoOf(noteId),
    count: () => (status.shares || []).length,
    getStatus: () => status
  };
})();
