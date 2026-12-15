// instance-naming.js —— 「一个 user-data-dir 属于哪家企业的哪个平台」的**唯一解析处**
//
// 为什么单独一个文件：这道认账判据原先只有 auth-manager/server.js 里的 listOurInstances() 一份，
//   0921 又要加一个只读的实例/内存盘点脚本（scripts/chrome-instances.js）。两处各写一遍就是
//   「GEO 9222 连挂 5 天」那个洞的形状——认账条件对不上时，一边看得见、另一边永远收不掉。
//
// 与 server.js 原实现的差别（一处收紧）：原来用 path.relative(profilesRoot, udd) 再判
//   是否以 '..' 开头——**跨盘符时 path.relative 直接返回绝对路径**（D: 根下的 profiles 对
//   C:\Users\...\chrome-profile-geo 返回 'C:\Users\...'，不以 .. 开头），于是把 'C:' 当成企业名、
//   把 '.workbuddy' 当成平台名。原实现靠后面那道 `platforms[platform]` 名单兜住了，所以没出事；
//   这里改成前缀比对，从源头判掉，server.js 侧的行为对现网实例一字不变（内部实例仍解析出企业/平台，
//   外部/根外实例仍返回 null → 交给 config.externalInstances 那条路认账）。
const path = require('path');

// profilesRoot = publish-pipeline/profiles
// 返回 { ent, platform, inside }
function parseProfileDir(udd, profilesRoot) {
  const abs = path.resolve(String(udd || ''));
  const root = path.resolve(String(profilesRoot || ''));
  // Windows 路径大小写不敏感
  if (abs.toLowerCase() !== root.toLowerCase()
    && !abs.toLowerCase().startsWith(root.toLowerCase() + path.sep)) {
    return { ent: null, platform: null, inside: false };
  }
  const parts = abs.slice(root.length).split(/[\\/]/).filter(Boolean);
  return { ent: parts[0] || null, platform: parts[1] || null, inside: true };
}

module.exports = { parseProfileDir };
