/* ============================================================
   轻记 — 内置二维码编码器（纯 JS、离线、零依赖）

   为什么要自己写：
   分享链接里带着你家局域网的 IP、端口和访问 token。如果调一个在线二维码接口
   生成图片，等于把这串东西原封不动发到外网去，而且断网就用不了。
   所以这里自带一份实现 —— 只做够用的那一部分：
     · 字节模式（UTF-8），不做数字/字母数字的压缩模式
     · 纠错等级 L / M
     · 版本 1–10（最多约 270 个字符，分享链接大约 60–80 个）
   算法按 ISO/IEC 18004 实现：RS 纠错 → 分块交织 → 排布 → 八种掩模取最优。
   ============================================================ */
const QRCode = (() => {

  // ---------- GF(256) 伽罗瓦域：RS 纠错的算术基础 ----------
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  (function initGF() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;   // 本原多项式 x^8+x^4+x^3+x^2+1
    }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  })();
  const gfMul = (a, b) => (a === 0 || b === 0) ? 0 : EXP[LOG[a] + LOG[b]];

  // 生成多项式 (x-α^0)(x-α^1)…(x-α^(n-1))，系数按次数从高到低
  function rsGenerator(n) {
    let poly = [1];
    for (let i = 0; i < n; i++) {
      const next = new Array(poly.length + 1).fill(0);
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];                      // × x
        next[j + 1] ^= gfMul(poly[j], EXP[i]);   // × α^i
      }
      poly = next;
    }
    return poly;
  }

  // 对一块数据算出 ecLen 个纠错码字
  function rsEncode(data, ecLen) {
    const gen = rsGenerator(ecLen);
    const res = new Uint8Array(ecLen);
    for (let i = 0; i < data.length; i++) {
      const factor = data[i] ^ res[0];
      res.copyWithin(0, 1);
      res[ecLen - 1] = 0;
      if (factor !== 0) {
        for (let j = 0; j < ecLen; j++) res[j] ^= gfMul(gen[j + 1], factor);
      }
    }
    return res;
  }

  // ---------- 规格表（版本 1–10）----------
  // [每块纠错码字数, [组1块数, 组1每块数据码字], (可选)[组2块数, 组2每块数据码字]]
  const EC_TABLE = {
    L: [
      [7, [1, 19]], [10, [1, 34]], [15, [1, 55]], [20, [1, 80]], [26, [1, 108]],
      [18, [2, 68]], [20, [2, 78]], [24, [2, 97]], [30, [2, 116]], [18, [2, 68], [2, 69]]
    ],
    M: [
      [10, [1, 16]], [16, [1, 28]], [26, [1, 44]], [18, [2, 32]], [24, [2, 43]],
      [16, [4, 27]], [18, [4, 31]], [22, [2, 38], [2, 39]], [22, [3, 36], [2, 37]],
      [26, [4, 43], [1, 44]]
    ]
  };
  // 校正图形的中心坐标（版本 1 没有）
  const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
    [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
  const MAX_VERSION = 10;

  const specOf = (version, ec) => EC_TABLE[ec][version - 1];
  const dataCapacity = (version, ec) => {
    const spec = specOf(version, ec);
    let n = 0;
    for (let i = 1; i < spec.length; i++) n += spec[i][0] * spec[i][1];
    return n;                                   // 数据码字总数
  };
  const countBits = (version) => version < 10 ? 8 : 16;  // 字节模式的字符计数位宽

  function pickVersion(byteLen, ec) {
    for (let v = 1; v <= MAX_VERSION; v++) {
      if (dataCapacity(v, ec) * 8 >= 4 + countBits(v) + byteLen * 8) return v;
    }
    return 0;
  }

  // ---------- 数据编码 ----------
  function buildCodewords(bytes, version, ec) {
    const spec = specOf(version, ec);
    const ecLen = spec[0];
    const totalData = dataCapacity(version, ec);
    const cap = totalData * 8;

    const bits = [];
    const push = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1); };
    push(0b0100, 4);                       // 模式指示符：字节
    push(bytes.length, countBits(version));
    for (let i = 0; i < bytes.length; i++) push(bytes[i], 8);
    for (let i = 0; i < 4 && bits.length < cap; i++) bits.push(0);   // 结束符
    while (bits.length % 8) bits.push(0);                            // 补齐到整字节
    const PAD = [0xec, 0x11];
    for (let i = 0; bits.length < cap; i++) push(PAD[i % 2], 8);     // 填充码字

    const dataWords = new Uint8Array(totalData);
    for (let i = 0; i < totalData; i++) {
      let v = 0;
      for (let j = 0; j < 8; j++) v = (v << 1) | bits[i * 8 + j];
      dataWords[i] = v;
    }

    // 分块 → 每块各自算纠错 → 交织
    const blocks = [], ecBlocks = [];
    let off = 0;
    for (let g = 1; g < spec.length; g++) {
      const [count, size] = spec[g];
      for (let i = 0; i < count; i++) {
        const blk = dataWords.subarray(off, off + size);
        off += size;
        blocks.push(blk);
        ecBlocks.push(rsEncode(blk, ecLen));
      }
    }
    const out = [];
    const maxLen = blocks.reduce((m, b) => Math.max(m, b.length), 0);
    for (let i = 0; i < maxLen; i++) blocks.forEach((b) => { if (i < b.length) out.push(b[i]); });
    for (let i = 0; i < ecLen; i++) ecBlocks.forEach((b) => out.push(b[i]));
    return Uint8Array.from(out);
  }

  // ---------- 矩阵 ----------
  function newMatrix(version) {
    const size = 17 + 4 * version;
    return { size, mods: new Uint8Array(size * size), fn: new Uint8Array(size * size) };
  }
  const idx = (m, x, y) => y * m.size + x;
  function setFn(m, x, y, v) {
    if (x < 0 || y < 0 || x >= m.size || y >= m.size) return;
    m.mods[idx(m, x, y)] = v ? 1 : 0;
    m.fn[idx(m, x, y)] = 1;
  }

  function drawFinder(m, ox, oy) {
    for (let dy = -1; dy <= 7; dy++) {
      for (let dx = -1; dx <= 7; dx++) {
        const d = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));   // 到中心的切比雪夫距离
        setFn(m, ox + dx, oy + dy, d !== 2 && d <= 3);            // 3×3 实心 + 一圈暗环
      }
    }
  }
  function drawAlign(m, cx, cy) {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        setFn(m, cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }

  function drawFunctionPatterns(m, version) {
    const size = m.size;
    drawFinder(m, 0, 0);
    drawFinder(m, size - 7, 0);
    drawFinder(m, 0, size - 7);
    for (let i = 8; i < size - 8; i++) {          // 定位图形（黑白相间）
      setFn(m, i, 6, i % 2 === 0);
      setFn(m, 6, i, i % 2 === 0);
    }
    const centers = ALIGN[version] || [];
    centers.forEach((cy) => centers.forEach((cx) => {
      // 跳过和三个探测图形重叠的那三处
      if ((cx === 6 && cy === 6) || (cx === 6 && cy === size - 7) || (cx === size - 7 && cy === 6)) return;
      drawAlign(m, cx, cy);
    }));
    drawFormat(m, 'M', 0);                        // 先占位，选定掩模后会重画
    drawVersion(m, version);
  }

  function drawFormat(m, ec, mask) {
    const ecBits = { L: 1, M: 0, Q: 3, H: 2 }[ec];
    const data = (ecBits << 3) | mask;            // 5 位
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);  // BCH(15,5)
    const bits = ((data << 10) | rem) ^ 0x5412;   // 固定掩码，避免全 0
    const b = (i) => (bits >> i) & 1;
    const size = m.size;
    for (let i = 0; i <= 5; i++) setFn(m, 8, i, b(i));
    setFn(m, 8, 7, b(6));
    setFn(m, 8, 8, b(7));
    setFn(m, 7, 8, b(8));
    for (let i = 9; i < 15; i++) setFn(m, 14 - i, 8, b(i));
    for (let i = 0; i < 8; i++) setFn(m, size - 1 - i, 8, b(i));
    for (let i = 8; i < 15; i++) setFn(m, 8, size - 15 + i, b(i));
    setFn(m, 8, size - 8, 1);                     // 恒为暗的那一格
  }

  function drawVersion(m, version) {
    if (version < 7) return;                      // 版本 7 起才有版本信息区
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);  // BCH(18,6)
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = (bits >> i) & 1;
      const a = m.size - 11 + (i % 3), c = Math.floor(i / 3);
      setFn(m, a, c, bit);
      setFn(m, c, a, bit);
    }
  }

  // 数据码字按"右下角起、每两列一组、蛇形上下"填入非功能区
  function drawCodewords(m, words) {
    const size = m.size;
    let bit = 0;
    const total = words.length * 8;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;                 // 第 6 列是定位图形，跳过
      for (let vert = 0; vert < size; vert++) {
        for (let j = 0; j < 2; j++) {
          const x = right - j;
          const upward = ((right + 1) & 2) === 0;
          const y = upward ? size - 1 - vert : vert;
          if (m.fn[idx(m, x, y)] || bit >= total) continue;  // 多出来的"剩余位"留 0
          m.mods[idx(m, x, y)] = (words[bit >>> 3] >> (7 - (bit & 7))) & 1;
          bit++;
        }
      }
    }
  }

  const MASKS = [
    (x, y) => (x + y) % 2 === 0,
    (x, y) => y % 2 === 0,
    (x) => x % 3 === 0,
    (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
    (x, y) => (x * y) % 2 + (x * y) % 3 === 0,
    (x, y) => ((x * y) % 2 + (x * y) % 3) % 2 === 0,
    (x, y) => ((x + y) % 2 + (x * y) % 3) % 2 === 0
  ];
  function applyMask(m, mask) {
    const f = MASKS[mask];
    for (let y = 0; y < m.size; y++) {
      for (let x = 0; x < m.size; x++) {
        if (m.fn[idx(m, x, y)]) continue;
        if (f(x, y)) m.mods[idx(m, x, y)] ^= 1;
      }
    }
  }

  // 掩模评分：分越低越好（规则来自标准，N1=3 N2=3 N3=40 N4=10）
  const FINDER_A = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const FINDER_B = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  function penalty(m) {
    const size = m.size, get = (x, y) => m.mods[y * size + x];
    let score = 0;

    // 规则 1：同色连续 5 格以上
    const runScan = (read) => {
      for (let a = 0; a < size; a++) {
        let run = 1;
        for (let b = 1; b < size; b++) {
          if (read(a, b) === read(a, b - 1)) { run++; }
          else { if (run >= 5) score += 3 + (run - 5); run = 1; }
        }
        if (run >= 5) score += 3 + (run - 5);
      }
    };
    runScan((y, x) => get(x, y));
    runScan((x, y) => get(x, y));

    // 规则 2：2×2 同色方块
    for (let y = 0; y < size - 1; y++) {
      for (let x = 0; x < size - 1; x++) {
        const v = get(x, y);
        if (v === get(x + 1, y) && v === get(x, y + 1) && v === get(x + 1, y + 1)) score += 3;
      }
    }

    // 规则 3：形似探测图形的 1:1:3:1:1 + 四格空白
    const match = (read, a, b) => {
      for (let i = 0; i < 11; i++) if (read(a, b + i) !== FINDER_A[i]) return false;
      return true;
    };
    const match2 = (read, a, b) => {
      for (let i = 0; i < 11; i++) if (read(a, b + i) !== FINDER_B[i]) return false;
      return true;
    };
    for (let a = 0; a < size; a++) {
      for (let b = 0; b + 10 < size; b++) {
        const row = (p, q) => get(q, p), col = (p, q) => get(p, q);
        if (match(row, a, b) || match2(row, a, b)) score += 40;
        if (match(col, a, b) || match2(col, a, b)) score += 40;
      }
    }

    // 规则 4：暗色占比偏离 50%
    let dark = 0;
    for (let i = 0; i < m.mods.length; i++) dark += m.mods[i];
    const pct = dark * 100 / (size * size);
    score += Math.floor(Math.abs(pct - 50) / 5) * 10;
    return score;
  }

  /**
   * 生成二维码。
   * @returns { size, version, modules: Uint8Array }  modules[y*size+x] 为 1 表示暗格
   *          文本太长装不下时返回 null
   */
  function encode(text, opts) {
    const o = opts || {};
    const bytes = new TextEncoder().encode(String(text == null ? '' : text));
    let ec = o.ec || 'M';
    let version = pickVersion(bytes.length, ec);
    if (!version && ec !== 'L') { ec = 'L'; version = pickVersion(bytes.length, ec); }  // 退一档容错换容量
    if (!version) return null;

    const words = buildCodewords(bytes, version, ec);
    const m = newMatrix(version);
    drawFunctionPatterns(m, version);
    drawCodewords(m, words);

    // 八种掩模都试一遍，留分数最低的
    let best = null, bestScore = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      applyMask(m, mask);
      drawFormat(m, ec, mask);
      const s = penalty(m);
      if (s < bestScore) { bestScore = s; best = { mask, mods: m.mods.slice() }; }
      applyMask(m, mask);                 // 异或两次 = 还原
    }
    return { size: m.size, version, ec, mask: best.mask, modules: best.mods };
  }

  /** 把二维码画到 canvas 上（自动适配高分屏，带静区）*/
  function draw(canvas, text, opts) {
    const o = opts || {};
    const qr = encode(text, o);
    if (!qr) return null;
    const quiet = o.quiet == null ? 4 : o.quiet;            // 静区：标准要求 4 格
    const cells = qr.size + quiet * 2;
    const dpr = o.dpr || window.devicePixelRatio || 1;
    // 每格取整像素，否则缩放时会出现摩尔纹，相机反而扫不出来
    const cell = Math.max(1, Math.floor((o.size || 240) * dpr / cells));
    const px = cell * cells;
    canvas.width = px;
    canvas.height = px;
    canvas.style.width = Math.round(px / dpr) + 'px';
    canvas.style.height = Math.round(px / dpr) + 'px';
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = o.light || '#ffffff';
    ctx.fillRect(0, 0, px, px);
    ctx.fillStyle = o.dark || '#000000';
    for (let y = 0; y < qr.size; y++) {
      for (let x = 0; x < qr.size; x++) {
        if (qr.modules[y * qr.size + x]) {
          ctx.fillRect((x + quiet) * cell, (y + quiet) * cell, cell, cell);
        }
      }
    }
    return qr;
  }

  return { encode, draw };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = QRCode;
