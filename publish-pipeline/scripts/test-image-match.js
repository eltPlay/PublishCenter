#!/usr/bin/env node
'use strict';
/**
 * test-image-match.js —— 配图匹配器回归（1028）。
 * 覆盖：banned 拦截、零交集两级判据、零带名平台、批级重复阈值、选图确定性、使用次数降权。
 * 跑法：runtime\node\node.exe publish-pipeline\scripts\test-image-match.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const im = require('../lib/image-match');
const { rmrfTolerant } = require('./test-cleanup');

const ENT = '示例企业D';
let pass = 0;
function chk(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.log('  ❌ ' + name + ' → ' + e.message); process.exitCode = 1; }
}

console.log('image-match 回归');

chk('标签表可读，含 4 张专属图', () => {
  const t = im.loadTable(ENT);
  assert(t, '标签表读不到');
  assert(Object.keys(t.images).length >= 35);
  // 1009 时是 4 张；1028 万相专属图入库后已增至 10 张 ⇒ 断言「至少 4」，
  // 写死数量会在每次补图后误报（本条只证明表能读、专属图已登记）。
  assert(Object.keys(t.images).filter((k) => k.includes('-专属-')).length >= 4);
  assert(Object.keys(t.synonyms).length >= 20);
});

// 1105：25 号图在 1104 白图重标后 banned 已解除（全库 banned 数=0），banned 判据改用具夹具
// 的临时企业验证，不再依赖真实库里恰有一张 banned 图。夹具目录随用随建随删。
const FIXTURE_ENT = '测试banned门';
const FIXTURE_DIR = path.join(im.IMG_ROOT, FIXTURE_ENT);
function withBannedFixture(fn) {
  fs.mkdirSync(FIXTURE_DIR, { recursive: true });
  fs.writeFileSync(path.join(FIXTURE_DIR, '配图标签.json'), JSON.stringify({
    images: {
      '夹具-banned.jpg': { tags: ['展厅', '展陈'], banned: true, note: '夹具：模拟 banned 图' },
      '夹具-正常.jpg': { tags: ['展厅', '展陈'], banned: false },
    },
  }), 'utf8');
  try { fn(); }
  finally {
    // 1130：清理走容忍式（宿主 safe-delete 按单轮删除量拦批删，整轮自检后半段必然触发；
    // 清理抛异常会把「判据全过」的用例判红）。残留目录由 check_image_labels 按未注册跳过。
    rmrfTolerant(FIXTURE_DIR, FIXTURE_ENT);
  }
}

chk('banned 图直接判负（夹具企业）', () => {
  withBannedFixture(() => {
    const r = im.check({
      enterprise: FIXTURE_ENT, platform: 'shunqi',
      title: '东莞工厂展厅设计施工示例企业D', keywords: '工厂展厅,展厅设计',
      images: ['夹具-banned.jpg'],
    });
    assert(!r.ok);
    assert(r.errors.some((e) => e.code === 'BANNED'), '没拦住 banned');
  });
});

chk('车间稿配 30/31/32 命中，通过', () => {
  const r = im.check({
    enterprise: ENT, platform: 'shunqi',
    title: '东莞电子洁净车间送回风量平衡做法示例企业D',
    keywords: '净化车间,洁净车间,无尘车间,设计施工',
    outline: '一、洁净等级 二、围护结构 三、空调净化与压差',
    images: ['示例企业D配图30-示意-天花综合管线.png', '示例企业D配图31-示意-隐蔽工程五步留痕.png', '示例企业D配图32-示意-厂房机电四回路.png'],
  });
  assert(r.ok, JSON.stringify(r.errors));
  assert(r.best > 0);
});

chk('车间稿配口腔案例图 → 零交集判负', () => {
  const r = im.check({
    enterprise: ENT, platform: 'shunqi',
    title: '东莞电子洁净车间送回风量平衡做法示例企业D',
    keywords: '净化车间,洁净车间,无尘车间',
    images: ['示例企业D配图16-服务案例-东莞远悠口腔.jpg'],
  });
  assert(!r.ok);
  assert(r.errors.some((e) => e.code === 'NO_TOPIC_MATCH'), '零交集没判负');
});

chk('标签表未覆盖的主题只警告不拦（社区养老驿站）', () => {
  const r = im.check({
    enterprise: ENT, platform: 'sohu',
    title: '社区养老驿站的适老化改造清单', keywords: '养老驿站,适老化',
    images: ['示例企业D配图2.png'],   // 1117：搜狐禁带名图，夹具改用非带名文化卡（本用例只验「主题未覆盖」）
  });
  assert(r.ok, '不该判负');
  assert(r.warns.some((w) => w.code === 'TOPIC_NOT_COVERED' || w.code === 'NO_TAGS'), JSON.stringify(r.warns));
});

chk('通用词「动线」不算主题命中：宠物医院稿配展厅动线图不判为相关', () => {
  const r = im.check({
    enterprise: ENT, platform: 'sohu',
    title: '宠物医院装修的三种动线', keywords: '宠物医院',
    images: ['示例企业D配图22-展厅现场02.jpg'],
  });
  assert.strictEqual(r.scores[0].topicScore, 0, '通用词被算成主题分');
});

chk('通用词「动线」在展厅稿里仍能帮助排序', () => {
  const r = im.pick({
    enterprise: ENT, platform: 'shunqi', title: '企业展厅参观动线怎么排', keywords: '展厅,动线', count: 3,
  });
  assert(r.picks[0].name.includes('展厅'), '没优先选展厅图：' + r.picks[0].name);
});

chk('零带名平台（知乎）不可选带企业名图', () => {
  const r = im.check({
    enterprise: ENT, platform: 'zhihu',
    title: '工厂展厅的动线怎么排', keywords: '工厂展厅',
    images: ['示例企业D配图8-服务案例-箭冠汽配东莞总部.jpg'],
  });
  assert(!r.ok);
  assert(r.errors.some((e) => e.code === 'BRAND_ON_ZERO_BRAND'));
});

chk('零带名平台（微博）同样拦带企业名图（规范 3.14：1008 起 weibo/zhihu 同闸）', () => {
  const r = im.check({
    enterprise: ENT, platform: 'weibo',
    title: '工厂展厅的动线怎么排', keywords: '工厂展厅',
    images: ['示例企业D配图8-服务案例-箭冠汽配东莞总部.jpg'],
  });
  assert(!r.ok);
  assert(r.errors.some((e) => e.code === 'BRAND_ON_ZERO_BRAND'));
});

chk('非零带名平台（顺企）不拦带企业名图 —— 防止把 zeroBrand 名单加宽成误伤', () => {
  const r = im.check({
    enterprise: ENT, platform: 'shunqi',
    title: '工厂展厅的动线怎么排', keywords: '工厂展厅',
    images: ['示例企业D配图8-服务案例-箭冠汽配东莞总部.jpg'],
  });
  assert(r.ok);
});

chk('1117 搜狐收紧：案例 banner/现场照/带名图判 PLATFORM_TIGHTEN（数据＝配图标签.json 平台配图限制）', () => {
  const r = im.check({
    enterprise: ENT, platform: 'sohu',
    title: '工厂展厅的动线怎么排', keywords: '工厂展厅',
    images: ['示例企业D配图8-服务案例-箭冠汽配东莞总部.jpg'],
  });
  assert(!r.ok);
  assert(r.errors.some((e) => e.code === 'PLATFORM_TIGHTEN'), JSON.stringify(r.errors));
  const r2 = im.check({
    enterprise: ENT, platform: 'sohu',
    title: '展厅的动线怎么排', keywords: '展厅',
    images: ['示例企业D配图39-专属-产品展厅.jpg'],
  });
  assert(r2.ok, '专属示意图不该被收紧门误伤：' + JSON.stringify(r2.errors));
});

chk('1117 搜狐收紧：pick 候选池排除案例 banner 与现场照', () => {
  const r = im.pick({
    enterprise: ENT, platform: 'sohu', title: '企业展厅参观动线怎么排', keywords: '展厅,动线', count: 3,
  });
  const names = (r.picks || []).map((x) => x.name).join('|');
  assert(!/服务案例|现场/.test(names), '候选池混进收紧图：' + names);
});

chk('pick：车间稿优先车间示意，且排除 banned', () => {
  const r = im.pick({
    enterprise: ENT, platform: 'shunqi',
    title: '东莞电子洁净车间送回风量平衡做法示例企业D',
    keywords: '净化车间,洁净车间,无尘车间,设计施工',
    count: 3,
  });
  assert(r.ok && r.picks.length === 3, JSON.stringify(r));
  assert(!r.picks.some((p) => p.name.includes('配图25')), '挑到 banned');
  assert(r.picks[0].score > 0, '封面 0 分');
});

chk('pick：同参数两次结果一致（确定性）', () => {
  const req = { enterprise: ENT, platform: 'shunqi', title: '工厂展厅设计', keywords: '展厅', count: 3 };
  const a = im.pick(req).picks.map((p) => p.name).join('|');
  const b = im.pick(req).picks.map((p) => p.name).join('|');
  assert.strictEqual(a, b);
});

chk('pick：使用次数高的排后', () => {
  const base = { enterprise: ENT, platform: 'shunqi', title: '工厂展厅设计', keywords: '展厅', count: 3 };
  const plain = im.pick(base).picks.map((p) => p.name);
  const usage = {}; usage[plain[0]] = 9;
  const shifted = im.pick({ ...base, usage }).picks.map((p) => p.name);
  assert.notStrictEqual(shifted[0], plain[0], '高使用图仍排第一');
});

chk('批级重复：30 篇全用同一张图判负', () => {
  const items = Array.from({ length: 30 }, (_, i) => ({
    title: 't' + i, images: ['D:/x/示例企业D配图30-示意-天花综合管线.png'],
  }));
  const r = im.batchReuse(items, { enterprise: ENT, platform: 'shunqi' });
  assert(!r.ok);
  assert(r.errors.some((e) => e.code === 'IMAGE_REUSED'), '没判重复');
});

chk('批级重复：正常分配通过', () => {
  const pool = ['30', '31', '32', '33', '34', '35'].map((n) => `D:/x/示例企业D配图${n}-示意-x.png`);
  const items = Array.from({ length: 6 }, (_, i) => ({ title: 't' + i, images: [pool[i % 6]] }));
  const r = im.batchReuse(items, { enterprise: ENT, platform: 'shunqi' });
  assert(r.ok, JSON.stringify(r.errors));
});

chk('spreadBatch：混合主题（洁净6+展厅8+口腔3），铺开后同批不超用且每篇仍有相关图', () => {
  // 1105 业态门后各业态池容量 = 该业态图数 × 批内上限（2）＋中性图（5 张 × 2）。
  // 篇数按图库真实容量取：业态门的设计本来就是「池不够就 fail-loud 催生新图」，
  // 拿超出容量的篇数要求铺开成功 = 逼算法跨业态硬填，恰是本门要防的事。
  const groups = [
    { title: '东莞电子洁净车间送回风量平衡做法示例企业D', keywords: ['洁净车间', '无尘车间', '净化车间'], n: 6 },
    { title: '东莞工厂展厅设计施工示例企业D', keywords: ['工厂展厅', '展厅', '设计施工'], n: 8 },
    { title: '东莞口腔诊疗室装修工期多久示例企业D', keywords: ['口腔', '牙科', '诊所'], n: 3 },
  ];
  const rows = [];
  for (const g of groups) {
    for (let i = 0; i < g.n; i++) {
      const title = g.title + i;
      const r = im.pick({ enterprise: ENT, platform: 'shunqi', title, keywords: g.keywords, count: 3 });
      rows.push({ title, keywords: g.keywords, outline: '', images: r.picks.map((p) => p.path), minHits: 2 });
    }
  }
  const s = im.spreadBatch(rows, { enterprise: ENT, platform: 'shunqi' });
  assert(s.ok, JSON.stringify(s.errors));
  const rb = im.batchReuse(rows.map((r) => ({ images: r.images })), { enterprise: ENT, platform: 'shunqi' });
  assert(rb.ok, JSON.stringify(rb.errors));
  rows.forEach((r) => {
    assert.strictEqual(new Set(r.images.map((x) => path.basename(x))).size, 3, '同篇配图重复：' + r.title);
    const c = im.check({ enterprise: ENT, platform: 'shunqi', title: r.title, keywords: r.keywords, images: r.images });
    assert(!c.errors.some((e) => e.code === 'BANNED'), '挑到 banned：' + r.title);
    assert(!c.errors.some((e) => e.code === 'CROSS_SECTOR'), '跨业态图：' + r.title);
    assert(c.scores.filter((x) => x.topicScore > 0).length >= 1, '零相关图：' + r.title);
  });
});

chk('业态池不够 ⇒ 少配留空（1106 不凑数），绝不跨业态硬填', () => {
  const rows = [];
  for (let i = 0; i < 10; i++) {
    const title = '东莞口腔诊疗室装修工期多久' + i + '示例企业D';
    const r = im.pick({ enterprise: ENT, platform: 'shunqi', title, keywords: ['口腔', '牙科', '诊所'], count: 3 });
    rows.push({ title, keywords: ['口腔', '牙科', '诊所'], outline: '', images: r.picks.map((p) => p.path), minHits: 2 });
  }
  // 1106 口径：池不够时少配/留空（裸发），不判负、不拿不相关图或跨业态图凑数
  const s = im.spreadBatch(rows, { enterprise: ENT, platform: 'shunqi' });
  assert(s.ok, '少配不应判负：' + JSON.stringify(s.errors));
  const total = rows.reduce((n, r) => n + r.images.length, 0);
  assert(total < 30, '池不够时应少配，却配满 30 个图位：' + total);
  rows.forEach((r) => {
    const c = im.check({ enterprise: ENT, platform: 'shunqi', title: r.title, keywords: r.keywords, images: r.images });
    assert(!c.errors.some((e) => e.code === 'CROSS_SECTOR'), '为凑数跨了业态：' + r.title);
  });
});

chk('spreadBatch：同输入两次结果一致（确定性）', () => {
  const build = () => Array.from({ length: 12 }, (_, i) => {
    const title = '东莞工厂展厅设计施工' + i + '示例企业D';
    const r = im.pick({ enterprise: ENT, platform: 'shunqi', title, keywords: ['工厂展厅', '展厅'], count: 3 });
    return { title, keywords: ['工厂展厅', '展厅'], outline: '', images: r.picks.map((p) => p.path), minHits: 2 };
  });
  const a = build();
  const b = build();
  im.spreadBatch(a, { enterprise: ENT, platform: 'shunqi' });
  im.spreadBatch(b, { enterprise: ENT, platform: 'shunqi' });
  assert.strictEqual(
    a.map((r) => r.images.map((x) => path.basename(x)).join(',')).join('|'),
    b.map((r) => r.images.map((x) => path.basename(x)).join(',')).join('|'),
  );
});

chk('spreadBatch：铺开后仍不选 banned 图（夹具企业）', () => {
  withBannedFixture(() => {
    const rows = Array.from({ length: 6 }, (_, i) => {
      const title = '东莞电子洁净车间送回风量平衡' + i + '示例企业D';
      const r = im.pick({ enterprise: FIXTURE_ENT, platform: 'shunqi', title, keywords: ['洁净车间'], count: 3 });
      return { title, keywords: ['洁净车间'], outline: '', images: r.picks.map((p) => p.path), minHits: 2 };
    });
    const s = im.spreadBatch(rows, { enterprise: FIXTURE_ENT, platform: 'shunqi' });
    assert(s.ok, JSON.stringify(s.errors));
    const all = rows.flatMap((r) => r.images.map((x) => path.basename(x)));
    assert(!all.some((n) => n.includes('banned')), '铺开时挑到 banned');
  });
});

chk('没有标签表的企业：check 放行 + 警告', () => {
  const r = im.check({ enterprise: '不存在的企业', platform: 'sohu', title: 'x', images: ['a.png'] });
  assert(r.ok);
  assert(r.warns.some((w) => w.code === 'NO_LABEL_TABLE'));
});

// ===== 跨业态硬门（1105，两张用户截图定案）=====

chk('今日实例1：机器人产品展厅稿配口腔诊疗室 → CROSS_SECTOR 判负', () => {
  const r = im.check({
    enterprise: ENT, platform: 'shunqi',
    title: '示例企业D：机器人产品展厅动线安排怎么做',
    keywords: '工厂展厅,设计施工,机器人产品展厅参观动线',
    images: ['示例企业D配图26-展厅现场06.jpg', '示例企业D配图27-展厅现场07.jpg', '示例企业D配图37-专属-口腔诊疗室.jpg'],
  });
  assert(!r.ok);
  assert(r.errors.some((e) => e.code === 'CROSS_SECTOR' && e.image.includes('37')), JSON.stringify(r.errors));
  assert(!r.errors.some((e) => e.image && e.image.includes('26')), '展厅现场图被误伤');
});

chk('今日实例2：医美消防预算稿配商业中庭案例图 → CROSS_SECTOR 判负', () => {
  const r = im.check({
    enterprise: ENT, platform: 'shunqi',
    title: '示例企业D：东莞医美消防装修预算怎么分',
    keywords: '医疗美容,消防,设计施工',
    images: ['示例企业D配图34-示意-洁污分区两动线.png', '示例企业D配图49-专属-医美咨询接待区.jpg', '示例企业D配图13-服务案例-莞城文化广场综合楼公区.jpg'],
  });
  assert(!r.ok);
  assert(r.errors.some((e) => e.code === 'CROSS_SECTOR' && e.image.includes('13')), JSON.stringify(r.errors));
  assert(!r.errors.some((e) => e.image && e.image.includes('49')), '同业态的 49 号被误伤');
});

chk('同业态不判负：医美稿配医美专属图', () => {
  const r = im.check({
    enterprise: ENT, platform: 'shunqi',
    title: '示例企业D：东莞医美消防装修预算怎么分',
    keywords: '医疗美容,消防,设计施工',
    images: ['示例企业D配图46-专属-医美洁净诊疗室.jpg', '示例企业D配图47-专属-医美手术室.jpg'],
  });
  assert(!r.errors.some((e) => e.code === 'CROSS_SECTOR'), JSON.stringify(r.errors));
});

chk('无业态词的中性图（品牌页/流程）不判负——filler 仍可用', () => {
  const r = im.check({
    enterprise: ENT, platform: 'shunqi',
    title: '示例企业D：机器人产品展厅动线安排怎么做',
    keywords: '工厂展厅,设计施工',
    images: ['示例企业D配图1.png', '示例企业D配图4.png'],
  });
  assert(!r.errors.some((e) => e.code === 'CROSS_SECTOR'), JSON.stringify(r.errors));
});

chk('pick：展厅稿的 3 张候选不含任何口腔/医美/教培业态图', () => {
  const r = im.pick({
    enterprise: ENT, platform: 'shunqi',
    title: '示例企业D：机器人产品展厅动线安排怎么做',
    keywords: '工厂展厅,设计施工,机器人产品展厅参观动线',
    count: 10,
  });
  assert(r.picks.length >= 3, '候选池被业态门榨干：' + r.picks.length);
  const bad = r.picks.filter((p) => /口腔|医美|教培|托育|酒店|餐饮|书店/.test(p.name));
  assert(!bad.length, '跨业态图混进候选：' + bad.map((b) => b.name).join(','));
  assert(r.picks.slice(0, 3).some((p) => p.name.includes('展厅')), '展厅图没进前 3');
});

chk('pick：医美稿优先医美图，filler 用同业态或中性图', () => {
  const r = im.pick({
    enterprise: ENT, platform: 'shunqi',
    title: '示例企业D：东莞医美消防装修预算怎么分',
    keywords: '医疗美容,消防,设计施工',
    count: 6,
  });
  const bad = r.picks.filter((p) => /口腔|教培|托育|酒店|餐饮|书店|展厅/.test(p.name));
  assert(!bad.length, '跨业态图混进候选：' + bad.map((b) => b.name).join(','));
  assert(r.picks[0].name.includes('医美') || r.picks[0].name.includes('34'), '首图不是医美相关：' + r.picks[0].name);
});

// 1106 用户定「优先图文匹配，不匹配就不上传」：零命中 ⇒ 空 picks，不用不相关图兜底
chk('pick：全库零主题命中 ⇒ picks 为空 + fallback（不兜底配图）', () => {
  const r = im.pick({
    enterprise: ENT, platform: 'shunqi',
    title: '示例企业D：兹克纳 Qwerty 项目怎么做',
    keywords: '兹克纳,Qwerty,Zxcv',
    count: 3,
  });
  assert(r.ok === true, 'ok 应为 true：' + JSON.stringify(r));
  assert(r.picks.length === 0, '零命中应一张不给，给了：' + r.picks.map((p) => p.name).join(','));
  assert(r.fallback === true && r.reason === 'NO_TOPIC_MATCH', 'fallback 标记缺失');
});

chk('spreadBatch：全库无相关图 ⇒ 该篇留空，不拿不相关图凑数', () => {
  const rows = [{
    title: '示例企业D：兹克纳 Qwerty 项目怎么做',
    keywords: '兹克纳,Qwerty',
    outline: '',
    images: [],
    minHits: 2,
  }];
  const r = im.spreadBatch(rows, { enterprise: ENT, platform: 'shunqi' });
  assert(r.ok === true, '应为 ok：' + JSON.stringify(r.errors));
  assert(rows[0].images.length === 0, '零命中应留空，给了：' + rows[0].images.join(','));
});

// 1106 百家号「封面图错误」的同一病根：标签表的键＝基名，文件却可能在子目录（_PPT素材/、_AI生成/）。
// pick() 已改成按「基名→相对路径」索引解析；spreadBatch() 收尾也要走同一张索引，
// 否则计划期铺开会把子目录图写成不存在的根目录路径（存在性校验在别的环节，拦不住）。
const SUB_FIXTURE_ENT = '测试子目录图';
const SUB_FIXTURE_DIR = path.join(im.IMG_ROOT, SUB_FIXTURE_ENT);
function withSubdirFixture(fn) {
  const sub = path.join(SUB_FIXTURE_DIR, '_子目录');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, '夹具-子图.jpg'), 'x');
  fs.writeFileSync(path.join(SUB_FIXTURE_DIR, '配图标签.json'), JSON.stringify({
    images: { '夹具-子图.jpg': { tags: ['展厅', '展陈'], brand_visible: false, banned: false, note: '夹具：子目录里的图' } },
  }, null, 1), 'utf8');
  try { fn(); }
  finally { rmrfTolerant(SUB_FIXTURE_DIR, SUB_FIXTURE_ENT); }
}

chk('spreadBatch：子目录登记的图解析到真实位置（不拼成根目录空路径）', () => {
  withSubdirFixture(() => {
    const title = '东莞工厂展厅设计施工示例企业D';
    const p0 = im.pick({ enterprise: SUB_FIXTURE_ENT, platform: 'shunqi', title, keywords: '工厂展厅,展厅', count: 1 });
    assert(p0.picks.length === 1, 'pick 没给图：' + JSON.stringify(p0));
    assert(fs.existsSync(p0.picks[0].path), 'pick 的路径就不存在：' + p0.picks[0].path);
    const rows = [{ title, keywords: ['工厂展厅', '展厅'], outline: '', images: [p0.picks[0].path], minHits: 1 }];
    const s = im.spreadBatch(rows, { enterprise: SUB_FIXTURE_ENT, platform: 'shunqi' });
    assert(s.ok, '铺开不应判负：' + JSON.stringify(s.errors));
    assert(rows[0].images.length === 1, '图位被铺没了：' + JSON.stringify(rows[0].images));
    assert(/_子目录[\\/]/.test(rows[0].images[0]), '路径没进子目录：' + rows[0].images[0]);
    assert(fs.existsSync(rows[0].images[0]), 'spreadBatch 拼出不存在的路径（还是按根目录拼基名）：' + rows[0].images[0]);
  });
});

console.log(`\n${pass} 项通过${process.exitCode ? '，有失败' : ''}`);
