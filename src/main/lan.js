// 局域网地址探测。
// 扫码分享要拿它生成手机能打开的网址，局域网同步要拿它告诉用户「本机地址是多少」，
// 两边用的是同一套判断，所以单独拎出来，别让两份实现慢慢跑偏。
const os = require('os');

// 虚拟网卡（VPN / 虚拟机 / Docker）的地址往往是通的，但别的设备根本到不了，所以要排到后面。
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

// 返回 [{ name, address, score }]，按「别的设备最可能连得上」排序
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

module.exports = { lanAddresses, scoreAddress };
