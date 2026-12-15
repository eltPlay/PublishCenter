#!/usr/bin/env node
// test-xhs-result.js —— 小红书「成功/链接」判据的夹具（1102 B2）。
//
// 要钉住的三条：
//   ① 跳成功页＝成功；跳主页＝失败；跳登录/风控页＝失败（旧实现「离开编辑页即成功」）；
//   ② 链接只认 noteId，取不到就留空并标 link-unavailable（旧实现硬编码 /publish/success）；
//   ③ 笔记管理页有候选时优先标题相同的那条。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-xhs-result.js
'use strict';
const assert = require('assert');
const x = require('../lib/xhs-result');

let pass = 0;
const total = 10;
const t = (name, fn) => { fn(); pass++; console.log('  ok   ' + name); };

const ID = '64f0a1b2c3d4e5f60718293a';

t('跳成功页 ⇒ published', () => {
  const d = x.decide({ draft: false, actionOk: true, finalUrl: 'https://creator.xiaohongshu.com/publish/success', successMsg: '' });
  assert.strictEqual(d.ok, true);
  assert.strictEqual(d.via, 'success-route');
});
t('跳主页 ⇒ 失败（旧实现记成功）', () => {
  const d = x.decide({ draft: false, actionOk: true, finalUrl: 'https://creator.xiaohongshu.com/new/home', successMsg: '' });
  assert.strictEqual(d.ok, false);
  assert.strictEqual(d.reason, 'left-to-unknown');
});
t('跳登录页 ⇒ 失败，且成功文案也不能救', () => {
  const d = x.decide({ draft: false, actionOk: true, finalUrl: 'https://creator.xiaohongshu.com/login', successMsg: '发布成功' });
  assert.strictEqual(d.ok, false);
  assert.strictEqual(d.reason, 'kicked-out');
});
t('被踢到验证码页 ⇒ 失败', () => {
  const d = x.decide({ draft: false, actionOk: true, finalUrl: 'https://creator.xiaohongshu.com/website-login/captcha?x=1', successMsg: '' });
  assert.strictEqual(d.ok, false);
  assert.strictEqual(d.reason, 'kicked-out');
});
t('没检测到提交动作 ⇒ 失败（页面停在编辑页）', () => {
  const d = x.decide({ draft: false, actionOk: false, finalUrl: 'https://creator.xiaohongshu.com/publish/publish', successMsg: '' });
  assert.strictEqual(d.ok, false);
  assert.strictEqual(d.reason, 'no-action');
});
t('留在编辑页但有成功文案 ⇒ 成功（marker 兜底）', () => {
  const d = x.decide({ draft: false, actionOk: true, finalUrl: 'https://creator.xiaohongshu.com/publish/publish', successMsg: '发布成功' });
  assert.strictEqual(d.ok, true);
  assert.strictEqual(d.via, 'marker');
});
t('noteId 解析：笔记页 / explore / query 三种形态', () => {
  assert.strictEqual(x.extractNoteId('https://creator.xiaohongshu.com/note/' + ID), ID);
  assert.strictEqual(x.extractNoteId('https://www.xiaohongshu.com/explore/' + ID + '?xsec=1'), ID);
  assert.strictEqual(x.extractNoteId('https://creator.xiaohongshu.com/new/note-manager?noteId=' + ID), ID);
  assert.strictEqual(x.extractNoteId('https://creator.xiaohongshu.com/publish/success'), '');
});
t('笔记候选里优先标题相同的那条', () => {
  const r = x.pickNote([
    { href: 'https://creator.xiaohongshu.com/note/' + ID, text: '别的笔记标题' },
    { href: 'https://creator.xiaohongshu.com/note/aaaaaaaaaaaaaaaaaaaaaaaa', text: '示例企业A 官网建设实录' },
  ], '示例企业A 官网建设实录');
  assert.strictEqual(r.noteId, 'aaaaaaaaaaaaaaaaaaaaaaaa');
  assert.strictEqual(r.reason, 'title');
  assert.strictEqual(r.url, 'https://www.xiaohongshu.com/explore/aaaaaaaaaaaaaaaaaaaaaaaa');
});
t('没有标题命中 ⇒ 取最新一条（第一候选）', () => {
  const r = x.pickNote([{ href: 'https://www.xiaohongshu.com/explore/' + ID, text: '随手记' }], '对不上的标题');
  assert.strictEqual(r.noteId, ID);
  assert.strictEqual(r.reason, 'latest');
});
t('取不到 noteId ⇒ url 留空并标 link-unavailable（绝不写假链接）', () => {
  const none = x.pickNote([], '任何标题');
  assert.deepStrictEqual(x.linkFields(none), { url: '', articleId: null, linkUnavailable: true });
  const ok = x.linkFields({ noteId: ID, url: 'https://www.xiaohongshu.com/explore/' + ID });
  assert.strictEqual(ok.url, 'https://www.xiaohongshu.com/explore/' + ID);
  assert.strictEqual(ok.linkUnavailable, false);
});

console.log(`\ntest-xhs-result：${pass}/${total} 通过`);
process.exit(pass === total ? 0 : 1);
