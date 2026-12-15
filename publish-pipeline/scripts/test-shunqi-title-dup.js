#!/usr/bin/env node
// test-shunqi-title-dup.js —— 顺企网「标题重复」判因回归（1207 立）。
//
// 真事故：2026-12-07 示例企业E 1 篇新闻（深圳企业舞台音响线2芯与4芯怎么选）连投 4 次全失败，
//   报错是「顺企字段取证: [{...}] ｜ 回调=」，看起来像「提交没触达 / 没回执」。
//   人工复核真因＝**平台判标题重复**：标题框下方一行内联提示「贵公司已经发布过此标题的产品了，
//   请勿重复发布」。这行字既不进 layui toast，也不走 dialog，旧实现只抓两者 ⇒ 判因落黑箱，
//   还白跑 90–120s/次。改标题（怎么选→的区别）后 9 秒发布成功（ID 21840159）。
//
// 断言面（两段）：
//   A. titleDupText 纯判据：真提示必命中（含换行/多空白变体）、页脚免责声明与成功回执必不命中、
//      片段可回填到报错文案；
//   B. 源码顺序：判重早退必须排在「toast 轮询」与「后台 6 轮列表刷新」之前——一旦有人把它挪到
//      列表轮询之后，就等于恢复成白跑 90s 的旧行为，这里直接判红。
const fs = require('fs');
const path = require('path');
const { __test } = require(path.join(__dirname, '..', 'platforms', 'shunqi.v4.js'));
const titleDupText = __test.titleDupText;

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (extra === undefined ? '' : ' → ' + JSON.stringify(extra))); }
}

console.log('A. 判据分支');
// A1 平台原话（1207 后台实抓，含标题被平台回填后的真实措辞）
const realMsg = '贵公司已经发布过此标题的产品了，请勿重复发布';
ok('A1 平台原话命中', !!titleDupText(realMsg));
// A2 innerText 带换行/缩进（页面实际情况）
ok('A2 换行缩进变体命中', !!titleDupText('文章标题\n\n  ' + realMsg + '\n\n 分类'));
// A3 简写「标题重复」
ok('A3 「标题重复」命中', !!titleDupText('标题重复，请更换后重试'));
// A4 「已有相同标题」
ok('A4 「已有相同标题」命中', !!titleDupText('已有相同标题的新闻，请修改'));
// A5 片段回填：返回串要带关键词，报错文案才能直接给人看
const snip = titleDupText('分类 文章标题 ' + realMsg + ' 封面');
ok('A5 片段含关键词且非空', snip.length > 0 && /已经发布过此标题|请勿重复发布/.test(snip), snip);
// A6 失败样本①：页面常驻免责声明里有「请勿发布，产品信息，疑问句」——绝不能当拒因
const footer = '温馨提示：请您发布与您公司或产品相关的新闻资讯，请勿发布，产品信息，疑问句，'
  + '（标题中出现：多少钱，价格，怎么样等相关句子，一旦发布将会删除）';
ok('A6 页脚免责声明不命中', titleDupText(footer) === '', titleDupText(footer));
// A7 失败样本②：成功回执含「请」，不得被当拒因（与 cbVerdict 的老坑同形）
ok('A7 成功回执不命中', titleDupText('产品添加成功请等待审核推送百度') === '');
// A8 失败样本③：空/undefined 不命中
ok('A8 空值不命中', titleDupText('') === '' && titleDupText(undefined) === '');
// A10 1207 实测：标题 blur 后平台给的**另一句**文案（与提交时那句不同源，两句都得认）
ok('A10 「名称已存在，请勿重复发送」命中', !!titleDupText('您输入的新闻名称已存在，请勿重复发送'));
// A11 失败样本⑤：封面拒因「请选择图片」不是标题重复——别把 check_post 的另一条拒因认成判重
ok('A11 「请选择图片」不命中', titleDupText('请选择图片') === '');
// A9 失败样本④：「不重复」这类否定句不该命中（防词表写松）
ok('A9 否定句不命中', titleDupText('本文标题不重复，内容与上一篇不同') === '');

console.log('B. 源码顺序（早退必须在轮询之前）');
const src = fs.readFileSync(path.join(__dirname, '..', 'platforms', 'shunqi.v4.js'), 'utf8');
const iEarly = src.indexOf('标题判重早退');
const iPre = src.indexOf('填标题后即命中判重');
const iToast = src.indexOf('轮询最多 10s 收 layui toast');
const iList = src.indexOf('列表未命中,第 ');
ok('B1 提交后判重早退存在', iEarly > 0);
ok('B2 提交前探测存在', iPre > 0);
ok('B3 早退排在 toast 轮询之前', iEarly > 0 && iToast > 0 && iEarly < iToast, { iEarly, iToast });
ok('B4 早退排在列表刷新之前', iEarly > 0 && iList > 0 && iEarly < iList, { iEarly, iList });
ok('B5 词表只定义一处（判据函数内），调用方全走 titleDupText',
  (src.match(/TITLE_DUP_RE\s*=/g) || []).length === 1
  && (src.match(/titleDupText\(/g) || []).length >= 2,
  { def: (src.match(/TITLE_DUP_RE\s*=/g) || []).length, calls: (src.match(/titleDupText\(/g) || []).length });

console.log('C. requestSubmit 过闸（1207 追加：check_post 的三处静默 return false）');
const iGate = src.indexOf('提交前过闸');
const iSubmit = src.indexOf('f.requestSubmit()');
ok('C1 过闸段存在', iGate > 0);
ok('C2 过闸排在 requestSubmit 之前', iGate > 0 && iSubmit > 0 && iGate < iSubmit, { iGate, iSubmit });
ok('C3 封面字段兜底 img->#img_pro 存在', /img->img_pro/.test(src));
ok('C4 setDataId 已接（#inputnum 取值来源）', /window\.setDataId\(btn\)/.test(src));
ok('C5 封面两字段皆空时显式抛 coverMissing（不再白跑一轮）', /e\.coverMissing = true/.test(src));
ok('C6 清 .my_errorC 只在「无判重文案」时做', /if \(errNodes && allowClear\)/.test(src));
// C7 产品页无 #img_pro（走 imglist）：封面判空必须按「节点存在」分流，否则会整批误拦产品稿
ok('C7 封面判空按 #img_pro 节点存在分流（产品页不受影响）',
  /hasImgPro: !!proNode/.test(src) && /preSubmit\.gate\.hasImgPro && !preSubmit\.gate\.imgPro/.test(src));

console.log('\n' + (fail ? '❌ 失败 ' + fail + ' / 通过 ' + pass : '✅ 全绿 ' + pass + ' 项'));
process.exit(fail ? 1 : 0);
