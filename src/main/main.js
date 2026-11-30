const { app, BrowserWindow, ipcMain, Menu, shell, clipboard, nativeImage } = require('electron');
// 允许用环境变量指定数据目录（必须在 require ./store 之前——store 在加载时就会读取 userData 路径）
if (process.env.QINGJI_USERDATA) { try { app.setPath('userData', process.env.QINGJI_USERDATA); } catch (_) {} }
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { readData, writeData, writeDataSync } = require('./store');
const sync = require('./sync');
const share = require('./share');

const isDev = process.argv.includes('--dev');
let mainWindow = null;
let deviceId = '';

// 设备 ID 存成文件（主进程同步写盘），闪退/强杀也不丢，保证重启后身份与固定端口不变
function loadDeviceId() {
  const f = path.join(app.getPath('userData'), 'device-id.txt');
  try { const v = fs.readFileSync(f, 'utf8').trim(); if (v) return v; } catch (_) {}
  const id = 'd_' + crypto.randomBytes(9).toString('hex');
  try { fs.writeFileSync(f, id); } catch (_) {}
  return id;
}

// 运行时窗口/任务栏图标：优先根目录 logo.ico / logo.png，否则用自带默认图标
function resolveIcon() {
  const root = path.join(__dirname, '../..');
  for (const name of ['logo.ico', 'logo.png', 'assets/icon.png']) {
    const p = path.join(root, name);
    try { if (fs.existsSync(p)) return p; } catch (_) {}
  }
  return undefined;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1160,
    height: 760,
    minWidth: 720,
    minHeight: 480,
    title: '轻记',
    icon: resolveIcon(),
    backgroundColor: '#f6f6f6',
    // macOS 上用隐藏标题栏获得更贴近原生的观感；Windows 保留系统边框以获得标准最小化/关闭按钮
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: true,
      // 窗口在后台时不要限速定时器：同步场景里"另一台"通常就是后台窗口，
      // 被节流会让它的保存/合并/拉取都变慢（Chromium 默认把定时器压到 1 秒一次）
      backgroundThrottling: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));

  if (isDev) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  // 只允许在系统浏览器打开 http/https/mailto 链接，其它协议一律忽略（防止 file:、
  // 自定义协议处理器等被链接触发）
  const openExternalSafely = (url) => {
    try {
      const proto = new URL(url).protocol;
      if (proto === 'http:' || proto === 'https:' || proto === 'mailto:') {
        shell.openExternal(url);
      }
    } catch (_) { /* 非法 URL，忽略 */ }
  };

  // 处理 window.open / target=_blank 之类的新窗口请求
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafely(url);
    return { action: 'deny' };
  });

  // 阻止应用窗口本身被导航到任何远端页面——点击笔记里的普通链接不应劫持窗口、
  // 也不应让远端页面继承 preload 暴露的 notesAPI。只放行应用自身的本地页面。
  const blockNavigation = (event, url) => {
    let proto = '';
    try { proto = new URL(url).protocol; } catch (_) {}
    if (proto !== 'file:') {
      event.preventDefault();
      openExternalSafely(url);
    }
  };
  mainWindow.webContents.on('will-navigate', blockNavigation);
  mainWindow.webContents.on('will-redirect', blockNavigation);

  mainWindow.on('closed', () => {
    mainWindow = null;
    // 窗口没了，渲染层也就没了，分享出去的页面再也拿不到新内容 —— 直接收摊，
    // 免得留一个谁都管不着的网页地址挂在局域网里
    try { share.stopAll(); } catch (_) {}
  });
}

// ===== IPC：数据读写 =====
ipcMain.handle('data:load', () => {
  return readData();
});

ipcMain.handle('data:save', (_event, data) => {
  return writeData(data);
});

// 同步保存通道：仅供渲染进程在 beforeunload 里调用，保证关窗时最后一次编辑落盘
ipcMain.on('data:save-sync', (event, data) => {
  event.returnValue = writeDataSync(data);
});

// 应用版本号（界面上显示，便于区分版本）
ipcMain.on('app:version-sync', (event) => {
  event.returnValue = app.getVersion();
});
ipcMain.on('app:device-id', (event) => { event.returnValue = deviceId; });

// ===== 图片：复制到系统剪贴板 / 拖拽到其它应用 =====
// 复制：把内嵌的 data:image 写成系统原生图片，粘贴到微信/聊天/Word 等才是真图片
ipcMain.handle('image:copy', (_event, dataUrl) => {
  try {
    const img = nativeImage.createFromDataURL(dataUrl);
    if (img.isEmpty()) return false;
    clipboard.writeImage(img);
    return true;
  } catch (_) { return false; }
});

// 拖拽：把图片写成临时 PNG 文件，用 Electron 原生拖拽拖到其它应用（访达、聊天窗等）
let dragSeq = 0;
ipcMain.on('image:start-drag', (event, dataUrl) => {
  try {
    const img = nativeImage.createFromDataURL(dataUrl);
    if (img.isEmpty()) return;
    const file = path.join(os.tmpdir(), `qingji-image-${Date.now()}-${dragSeq++}.png`);
    fs.writeFileSync(file, img.toPNG());
    let icon = img.resize({ width: 128 });   // 拖拽时跟随鼠标的缩略图
    if (icon.isEmpty()) icon = img;
    event.sender.startDrag({ file, icon });
  } catch (_) { /* 忽略拖拽失败 */ }
});

// ===== 局域网同步 =====
function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send(channel, payload); } catch (_) {}
  }
}
sync.on('message', (m) => sendToRenderer('sync:message', m));
sync.on('peer-connected', (p) => sendToRenderer('sync:peer-connected', p));
sync.on('peer-disconnected', (p) => sendToRenderer('sync:peer-disconnected', p));
sync.on('status', (s) => sendToRenderer('sync:status', s));

ipcMain.handle('sync:start', (_e, cfg) => { sync.start(cfg); return sync.getStatus(); });
ipcMain.handle('sync:stop', () => { sync.stop(); return sync.getStatus(); });
ipcMain.handle('sync:status', () => sync.getStatus());
ipcMain.on('sync:send', (_e, data) => sync.broadcast(data));
ipcMain.on('sync:send-to', (_e, payload) => sync.sendTo(payload.peerId, payload.data));

// ===== 扫码分享：把一条笔记变成局域网里的网页地址 =====
share.on('incoming', (p) => sendToRenderer('share:incoming', p));   // 手机改完传回来的内容
share.on('status', (s) => sendToRenderer('share:status', s));

ipcMain.handle('share:start', (_e, note) => { share.configure({ deviceId }); return share.start(note); });
ipcMain.handle('share:stop', (_e, noteId) => share.stop(noteId));
ipcMain.handle('share:stop-all', () => share.stopAll());
ipcMain.handle('share:status', () => share.status());
ipcMain.on('share:update', (_e, note) => share.update(note));

// ===== 兜底：别让一次网络抖动弹出"主进程发生 JavaScript 错误"并让应用不可用 =====
// 局域网同步天生要碰网络：切 Wi-Fi、睡眠唤醒、多网卡、VPN 上下线都可能让底层 socket 抛错。
// 对一个记笔记的应用来说，"继续跑着、把错误记到日志"远比弹个致命弹窗要好 —— 弹窗一出，
// 用户没保存的编辑就悬着了。这里只兜底，不掩盖：所有异常都会打到控制台。
const BENIGN_NET_CODES = ['EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'EADDRNOTAVAIL',
  'ECONNRESET', 'EPIPE', 'ECONNREFUSED', 'ETIMEDOUT', 'EPERM', 'EACCES', 'EADDRINUSE'];
process.on('uncaughtException', (err) => {
  const code = (err && err.code) || '';
  if (BENIGN_NET_CODES.includes(code)) {
    console.log('[net] 忽略网络异常：' + code + ' ' + ((err && err.message) || ''));
    return;
  }
  console.error('[未捕获异常]', err);   // 其它异常照样记下来，但不弹窗、不退出
});
process.on('unhandledRejection', (reason) => console.error('[未处理的 Promise 拒绝]', reason));

// ===== 应用生命周期 =====
app.whenReady().then(() => {
  deviceId = loadDeviceId();
  buildMenu();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => { try { sync.stop(); } catch (_) {} try { share.stopAll(); } catch (_) {} });

// ===== 菜单（带常用快捷键）=====
function buildMenu() {
  const isMac = process.platform === 'darwin';
  const send = (channel) => {
    if (mainWindow) mainWindow.webContents.send(channel);
  };

  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: '文件',
      submenu: [
        {
          label: '新建备忘录',
          accelerator: 'CmdOrCtrl+N',
          click: () => send('menu:new-note')
        },
        {
          label: '新建文件夹',
          accelerator: 'CmdOrCtrl+Shift+N',
          click: () => send('menu:new-folder')
        },
        { type: 'separator' },
        {
          // Ctrl/Cmd+F 按记事本的习惯用作「在当前这条里查找」；
          // 原来的「搜全部备忘录」挪到 Shift+F
          label: '在备忘录中查找 / 替换',
          accelerator: 'CmdOrCtrl+F',
          click: () => send('menu:find')
        },
        {
          label: '搜索全部备忘录',
          accelerator: 'CmdOrCtrl+Shift+F',
          click: () => send('menu:search')
        },
        { type: 'separator' },
        isMac ? { role: 'close', label: '关闭窗口' } : { role: 'quit', label: '退出' }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' }
      ]
    },
    {
      label: '视图',
      submenu: [
        {
          label: '切换深色模式',
          accelerator: 'CmdOrCtrl+Shift+L',
          click: () => send('menu:toggle-theme')
        },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
        ...(isDev ? [{ role: 'toggleDevTools', label: '开发者工具' }] : [])
      ]
    }
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
