// store.js —— 企业空间管理 + 按企业读写授权状态
const fs = require('fs');
const path = require('path');
const { writeJsonAtomic } = require('../lib/atomic-write');
const alias = require('../lib/enterprise-alias');   // 账号位→主企业（配图库/底账共用一份别名表）

const ROOT = path.resolve(__dirname, '..');            // publish-pipeline/
const ENT_FILE = path.join(__dirname, 'enterprises.json');
const STATE_DIR = path.join(__dirname, 'auth-state');
const PROFILES_ROOT = path.join(ROOT, 'profiles');

// 企业名白名单：中英文/数字/-_，1-30 字符，防路径穿越
function validName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9\u4e00-\u9fa5_-]{1,30}$/.test(name);
}

function loadEnterprises() {
  try {
    const e = JSON.parse(fs.readFileSync(ENT_FILE, 'utf8'));
    if (Array.isArray(e.list) && e.list.every(validName)
        && (e.list.length ? e.list.includes(e.active) : e.active === null)) return e;
    throw new Error('企业注册表格式错误，请检查 enterprises.json（未自动覆盖）');
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const def = { list: [], active: null, portOffsets: {} };
  saveEnterprises(def);
  return def;
}

function saveEnterprises(e) {
  writeJsonAtomic(ENT_FILE, e);
}

function addEnterprise(name) {
  if (!validName(name)) throw new Error('企业名非法（仅中英文/数字/-/_，1-30字）');
  const e = loadEnterprises();
  if (e.list.includes(name)) throw new Error('企业已存在: ' + name);
  e.list.push(name);
  if (!e.active) e.active = name;
  saveEnterprises(e);
  // 0902 起：新增企业同步创建企业配图文件夹，发布配图直接可用
  let imageDirNote = null;
  try {
    const dir = enterpriseImageDir(name);
    fs.mkdirSync(dir, { recursive: true });
    imageDirNote = '已创建配图文件夹: ' + dir;
  } catch (_) { imageDirNote = '配图文件夹创建失败，请手动创建: ' + (enterpriseImageDir(name) || ''); }
  return { ...e, imageDirNote };
}

function removeEnterprise(name, alsoCleanProfiles) {
  const e = loadEnterprises();
  const i = e.list.indexOf(name);
  if (i < 0) throw new Error('企业不存在: ' + name);
  if (alsoCleanProfiles) {
    const pd = path.join(PROFILES_ROOT, name);
    try {
      fs.rmSync(pd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      if (fs.existsSync(pd)) throw new Error('目录仍然存在');
    } catch (err) {
      throw new Error('未能清理 profiles 登录态，企业仍保留；部分文件可能已清理，请关闭占用后重试：' + err.message);
    }
  }
  const sf = stateFile(name);
  if (fs.existsSync(sf)) fs.unlinkSync(sf);
  e.list.splice(i, 1);
  if (e.active === name) e.active = e.list[0] || null;
  if (e.portOffsets) delete e.portOffsets[name];
  saveEnterprises(e);
  // 0902 起：同步处理企业配图文件夹——空则删，有图保留（防误删素材）
  let imageDirNote = null;
  const imgDir = enterpriseImageDir(name);
  if (imgDir && fs.existsSync(imgDir)) {
    let left;
    try { left = fs.readdirSync(imgDir); }
    catch (err) { return { ...e, imageDirNote: '配图目录无法读取，已保留：' + imgDir }; }
    if (!left.length) {
      try { fs.rmdirSync(imgDir); imageDirNote = '已删除空配图文件夹: ' + imgDir; }
      catch (_) { imageDirNote = '配图文件夹删除失败（可能被占用）: ' + imgDir; }
    } else {
      imageDirNote = '⚠ 配图文件夹含 ' + left.length + ' 个文件，已保留未删: ' + imgDir;
    }
  }
  return { ...e, imageDirNote };
}

function setActive(name) {
  const e = loadEnterprises();
  if (!e.list.includes(name)) throw new Error('企业不存在: ' + name);
  e.active = name;
  saveEnterprises(e);
  return e;
}

function stateFile(ent) { return path.join(STATE_DIR, ent + '.json'); }

// 1029 P1/A2：读失败不再一律吞成 {}。旧实现把「文件被截断/解析失败」也当空状态，
// 下一次 setPlatformState 就整文件覆盖，同企业其它 14 个平台的授权登记被静默抹掉。
// 处理：不存在→{}；解析失败→先改名留底（*.corrupt-<ts>）再返回 {}；读不了（权限/占用）→抛出。
function loadState(ent) {
  const file = stateFile(ent);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return {};
    console.error(`[state] ${path.basename(file)} 读取失败（${e.code || e.message}）；拒绝把它当空状态继续写`);
    throw e;
  }
  try {
    const obj = JSON.parse(text);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('state 顶层不是对象');
    return obj;
  } catch (e) {
    const dest = file + '.corrupt-' + Date.now();
    try {
      fs.renameSync(file, dest);
      console.error(`[state] ${path.basename(file)} 解析失败（${e.message}），已改名留底: ${path.basename(dest)}；本次按空状态继续`);
    } catch (e2) {
      console.error(`[state] ${path.basename(file)} 解析失败且留底失败（${e2.message}）；为避免覆盖，按空状态只读处理`);
      throw e;
    }
    return {};
  }
}

function saveState(ent, state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  writeJsonAtomic(stateFile(ent), state);
}

// 更新某平台状态（merge）
function setPlatformState(ent, platform, patch) {
  const s = loadState(ent);
  s[platform] = { ...(s[platform] || {}), ...patch, ts: Date.now() };
  saveState(ent, s);
  return s[platform];
}

// profile 目录：profiles/<企业>/<平台>
function profileDir(ent, platform) {
  return path.join(PROFILES_ROOT, ent, platform);
}

// ===== 企业配图（v3.1）=====
// 每个企业一个配图文件夹：工作空间/企业配图/<企业名>/。
// 发布时封面/正文配图优先从该企业文件夹取；企业文件夹空或缺时，封面回退全局 cfg.imageDir。
const IMAGES_ROOT = path.resolve(ROOT, '..', '企业配图');

// 企业配图文件夹路径（企业名非法返回 null）。⚠ 这是「字面目录」，供建/删企业用；
// 发布与挑图请用 imageLibraryDir()——账号位要共用主企业的图库。
function enterpriseImageDir(ent) {
  return ent && validName(ent) ? path.join(IMAGES_ROOT, ent) : null;
}

// 发布取图用的库根：账号位（enterprise-aliases.json 的 imageLibOf）→ 主企业图库
function imageLibraryDir(ent) {
  const lib = ent ? alias.imageLibOf(ent) : '';
  return lib && validName(lib) ? path.join(IMAGES_ROOT, lib) : null;
}

// 列出图片文件（绝对路径数组；目录不存在/读失败返回空数组）
// 1029 G6：改为**递归但跳过 `_` / `.` 开头的目录**。旧版「只扫一层」本意是挡住
//   `<企业>/_一次性/`（人工补发时上传、仅本次使用）不进随机池，但一刀切导致
//   按品类建子目录的企业（东莞示例企业E：`产品图/A-…` 六类 + `厂区实景` + `厂区实拍`）只剩顶层
//   1 张「营业执照.jpg」可挑 —— 几乎无图可用，而且真挑中就等于拿执照当文章配图。
//   新不变量＝**下划线前缀即不进池**（`_一次性` / `_一次性_*` / `_watermark-backup` / `_PPT素材`
//   都以此开头），与 `配图标签.json` 的候选面口径一致；深度上限 3 层防病态目录。
//   另排除证照类文件名（营业执照不是文章配图）。
const IMAGE_EXT = /\.(png|jpe?g|webp)$/i;
const NON_ARTICLE_IMAGE = /营业执照|执照|license/i;
// 不含 `_` 前缀但要排除的目录名（精确匹配）。来源＝示例企业A `配图标签.json` 的 `_说明` 现行口径：
// 「②③之外的目录（_watermark-backup、_一次性_*、总裁班实操班）不是候选面」——
// 前两类靠 `_` 前缀已排除，这里补非下划线的那一类（实为外部下载素材，不是本企业拍摄/产品图）。
const NON_POOL_DIRS = new Set(['总裁班实操班']);
function listImages(dir, depth, out) {
  if (!dir) return [];
  const acc = out || [];
  const d = depth || 0;
  if (d > 3) return acc;
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return acc; }
  for (const e of ents) {
    if (!e.name || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name.startsWith('_') || NON_POOL_DIRS.has(e.name)) continue;   // _一次性 / _watermark-backup / _PPT素材 / 总裁班实操班 …
      listImages(p, d + 1, acc);
      continue;
    }
    if (!IMAGE_EXT.test(e.name)) continue;
    if (NON_ARTICLE_IMAGE.test(e.name)) continue;    // 企业证照不是文章配图
    acc.push(p);
  }
  return acc;
}

// 企业简称（配图入库的命名前缀）：用户 0918 定「示例企业B库里的配图全叫 示例企业B配图+数字，示例企业A同理」
// ⇒ 命名成 `<简称>配图<N>`，让文件名自带归属（手工复制文件时一眼看出是哪家的，也是防混库的第一道）。
// 剥后缀的顺序按长度降序，避免「香港歌手」被「歌手」这类短后缀先吃掉（这里只列公司类型后缀）。
const ENT_SUFFIXES = ['香港歌手', '有限公司', '知识库', '大数据', '网络', '集团', '科技', '传媒', '保洁', '文化'];
function shortNameOf(ent) {
  const s0 = String(ent || '').trim();
  let s = s0;
  for (const suf of [...ENT_SUFFIXES].sort((a, b) => b.length - a.length)) {
    if (s.endsWith(suf) && s.length > suf.length) { s = s.slice(0, -suf.length); break; }
  }
  return s || s0;
}

// 上传的配图「入库」时的命名：`<企业简称>配图<数字><后缀>.<ext>`，
// 数字＝该库里所有 `配图<数字>` 的最大号 + 1（与 工具脚本/rename_screenshots.py 同源口径，但放宽成
// "名字里含 配图N"，以便同时承接 示例企业B配图N / 示例企业A配图N 这类带前缀的库）；同名已存在就往后顶一个空号。
// suffix：可选描述后缀（如 `-门店实拍`），由调用方决定要不要加——见 server.js 里对"垃圾文件名"的过滤。
function nextImageName(dir, ext, prefix, suffix) {
  const pre = prefix || '';
  const suf = suffix || '';
  let max = 0;
  try {
    for (const f of fs.readdirSync(dir)) {
      const m = f.match(/配图(\d+)/);
      if (m) max = Math.max(max, Number(m[1]));
    }
  } catch (_) {}
  let n = max + 1;
  while (fs.existsSync(path.join(dir, `${pre}配图${n}${suf}${ext}`))) n++;
  return `${pre}配图${n}${suf}${ext}`;
}

// 「仅本次使用」的上传图落点：企业库下的子目录（**不进自动挑图池**，但仍在企业库内 ⇒
// 过得了 foreignImages() 的跨企业护栏——它的判据是路径前缀，注释明写「允许企业库子目录」）
function onceImageDir(ent) {
  const base = imageLibraryDir(ent);
  return base ? path.join(base, '_一次性') : null;
}

// 从候选图片里随机取 n 张（不重复）；exclude 用于避开已选的封面
function pickImages(files, n, exclude) {
  const pool = files.filter(f => !exclude || !exclude.includes(f));
  const out = [];
  while (out.length < Math.max(0, n) && pool.length) {
    out.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
  }
  return out;
}

// 配图归属校验（0905 用户定：禁跨企业借图）——显式给的封面/正文图必须位于该企业配图文件夹内
// 返回越界路径数组（空数组=通过）；路径规范化后不分大小写比较（Windows），允许企业库子目录
function foreignImages(ent, cover, images) {
  const dir = imageLibraryDir(ent);
  if (!dir) return [];
  const root = path.resolve(dir).toLowerCase();
  const bad = [];
  const list = [cover, ...(Array.isArray(images) ? images : [])].filter(Boolean);
  for (const p of list) {
    const np = path.resolve(String(p)).toLowerCase();
    if (np !== root && !np.startsWith(root + path.sep)) bad.push(String(p));
  }
  return bad;
}

module.exports = {
  validName, loadEnterprises, saveEnterprises, addEnterprise, removeEnterprise, setActive,
  loadState, saveState, setPlatformState, profileDir,
  enterpriseImageDir, imageLibraryDir, listImages, pickImages, foreignImages, nextImageName, onceImageDir, shortNameOf,
  PROFILES_ROOT, STATE_DIR, IMAGES_ROOT
};
