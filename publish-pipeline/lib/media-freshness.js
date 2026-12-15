'use strict';
// 1112: read-only judgement of "how far the handoff medium is behind this box".
// Pure function on purpose -- the caller does the git reads, this only decides.
// Reason: 1106 had a backup judgement that could never go red (it compared a
// snapshot taken before push with itself). A decision that cannot fail is not a
// gate. Keeping it pure makes "can it go red?" a unit-testable question.
//
// status: ok | behind | unknown.  unknown = fail-closed, NEVER "the stick is clean".
// Config values are passed in, never read here: media paths come from
// `git config --get publishcenter.usbPath` (1102) and must stay caller-owned.

function compute(input) {
  const i = input || {};
  const fail = (reason) => ({
    status: 'unknown', reason, ahead: null,
    localHead: i.localHead || null, mediaHead: i.mediaHead || null,
  });
  if (i.configReadOk === false) return fail('publishcenter.usbPath 读不到');
  if (!i.mediaPresent) return fail('交接介质不在位');
  if (!i.localHead || !i.mediaHead) return fail('裸仓 main 或本机 HEAD 读不到');
  if (i.revListOk !== true) return fail('领先笔数算不出（介质 HEAD 不是本机对象）');
  const n = Number(i.ahead);
  if (!Number.isFinite(n) || n < 0 || Math.floor(n) !== n) return fail('领先笔数不是非负整数');
  return {
    status: n === 0 ? 'ok' : 'behind', reason: null, ahead: n,
    localHead: i.localHead, mediaHead: i.mediaHead,
  };
}

module.exports = { compute };
