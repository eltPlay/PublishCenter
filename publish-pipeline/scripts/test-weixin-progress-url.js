'use strict';
// 公众号草稿 URL 不得把后台 token / appmsg_edit 动作写进 progress.json（1214 定）。
// 根因：weixin.v4.js 旧实现直接拼 `…/appmsg?t=media/appmsg_edit&…&token=REDACTED` 作为 url 返回，
//   progress.json 落盘后 token 随台账扩散。这里钉住「只保留 appmsgid」的新形态。
const assert = require('assert');
const { draftAdminUrl } = require('../platforms/weixin.v4');

const id = '100003432';
const url = draftAdminUrl(id);
assert.strictEqual(url, 'https://mp.weixin.qq.com/cgi-bin/appmsg?appmsgid=' + id);
assert(!/appmsg_edit/i.test(url), 'URL 不得含 appmsg_edit 动作');
assert(!/[?&]token=/i.test(url), 'URL 不得含 token 查询参数');
assert(url.includes('appmsgid=' + id), '必须保留 appmsgid 供草稿核对');

const encoded = draftAdminUrl('a b&c');
assert(!/[?&]token=/i.test(encoded) && !/appmsg_edit/i.test(encoded), '特殊字符也必须安全编码');
assert(encoded.includes('appmsgid=a%20b%26c'), 'appmsgid 必须 URL 编码');

console.log('OK: 公众号 progress URL 仅保留 appmsgid，无 token / appmsg_edit');
