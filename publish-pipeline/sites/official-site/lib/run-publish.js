// sites/official-site/lib/run-publish.js —— 官网发文的可测编排层（1102 B3）。
//
// 事故形状（两路审计同时命中）：`saveArticle` 成功就写 `status:'done'`；`publishSite()` 的
// 结果只进报告——`done=false` 不参与失败判定，退出码仍 0。重跑时全部「已发过，跳过」
// ⇒ 官网建了稿但没上线，账本全绿。另一头：`publishSite` 抛错时报告不落盘，
// 已建好的 10 篇反而被记成整批失败、连 id 都查不回来。
//
// 现在的两态：
//   created   = 建稿成功（有 NewsId），但还没证明对外可见
//   done      = `publishSite` 回报完成 **且** `LoadNewsList` 里这篇是已上线
// `created` 重跑只补发布（复用 NewsId），绝不重复建稿。
//
// 本模块只做编排与判定：网络、配图、配置全部由调用方注入（deps），夹具用 stub 就能把
// `done:false → rc=1 → 重跑只补发布` 这条链完整跑一遍，不需要真站点。
'use strict';
const fs = require('fs');
const path = require('path');
const state = require(path.join(__dirname, '..', '..', '..', 'lib', 'state.js'));

const OFFLINE = /下线|草稿|未发布|待发布|隐藏|驳回|删除/;
const ONLINE = /已上线|上线|已发布|发布成功/;

/**
 * 列表行是否证明「这篇已对外可见」。
 * 站点正常返回 StatusDesc=已上线；没给状态字段时按 Published 判，仍没有则按命中认但在报告里标 unknown。
 */
function rowVerdict(row) {
  const s = String((row && (row.StatusDesc != null ? row.StatusDesc : row.Status)) || '');
  if (s) {
    if (OFFLINE.test(s)) return { online: false, reason: 'status:' + s };
    if (ONLINE.test(s)) return { online: true, reason: 'status:' + s };
    return { online: false, reason: 'status-unknown:' + s };
  }
  const p = row && (row.Published != null ? row.Published : row.published);
  if (p !== undefined && p !== null) {
    const on = !/^(false|0|no)$/i.test(String(p));
    return { online: on, reason: 'published:' + p };
  }
  return { online: true, reason: 'no-status-field', unknown: true };
}

function rowId(row) {
  const v = row && (row.Id != null ? row.Id : (row.NewsId != null ? row.NewsId : row.id));
  return v == null ? '' : String(v);
}

async function runPublish(ctx) {
  const opt = ctx.opt || {};
  const deps = ctx.deps || {};
  const log = ctx.log || (() => {});
  const platform = ctx.platform || 'official_site';
  const enterprise = ctx.enterprise || '';
  const progressFile = ctx.progressFile;

  const items = Array.isArray(ctx.items) ? ctx.items : [];
  let list = items.slice(opt.skip || 0);
  if (opt.limit) list = list.slice(0, opt.limit);

  const report = {
    time: new Date().toISOString(), input: opt.input || null, total: list.length,
    ok: 0, created: 0, skipped: 0, fail: 0, pendingPublish: 0, items: [],
  };
  const pending = [];   // 「有 NewsId、待确认上线」的篇目（本次新建 + 上轮遗留）

  try {
    const st = state.load(progressFile);
    for (let k = 0; k < list.length; k++) {
      const it = list[k];
      const sk = state.key(it.title, platform);
      const rec = { i: k + 1, title: it.title };
      const prev = st[sk];

      if (!opt.force && state.isDone(st, sk)) {
        rec.skipped = true;
        report.skipped++;
        log('  ⏭ 已发过，跳过：' + it.title);
        report.items.push(rec);
        continue;
      }
      // 1102 B3：上轮建了稿但没确认上线 ⇒ 这次只补发布，绝不重复建稿。
      if (!opt.force && prev && prev.status === 'created' && prev.newsId) {
        rec.id = String(prev.newsId);
        rec.reused = true;
        pending.push({ sk, id: String(prev.newsId), title: it.title, i: k + 1 });
        log('  ↻ 已有稿件待发布（NewsId=' + prev.newsId + '），跳过建稿、只补整站发布：' + it.title);
        report.items.push(rec);
        continue;
      }

      try {
        const imgs = deps.pickImages(k, it);
        const up = [];
        for (const f of imgs) {
          const r = await deps.uploadImage(f);
          up.push(r);
          log('  [图] ' + path.basename(f) + (r.shrunk ? '（已压缩）' : '') + ' -> ' + (r.url || r.id));
          await deps.sleep(400);
        }
        // 1127：批次素材的历史字段名是 content（title/summary/images/content），
        // 旧实现只认 html ⇒ 1124-1126 批次正文只剩 summary 一段。这里按 html→content 取。
        const srcHtml = it.html || it.content || '<p>' + (it.summary || '') + '</p>';
        const body = deps.composeBody(srcHtml, up.map((x) => deps.absoluteImg(x.url)));
        if (opt.dryRun) {
          rec.dryRun = true;
          rec.images = up.map((x) => x.url);
          rec.htmlLen = body.length;
          log('[dry-run] ' + it.title + ' 图' + up.length + ' 正文' + body.length + ' 字符');
        } else {
          const r = await deps.saveArticle(it, body, up[0]);
          rec.id = String(r.NewsId || r.Id || '');
          rec.images = up.map((x) => x.url);
          // 1102 B3：建稿成功只到 created。旧实现这里就写 done，整站发布失败也永不补。
          st[sk] = {
            status: 'created', ts: (prev && prev.ts) || Date.now(), newsId: rec.id,
            platform, enterprise, createdAt: Date.now(),
          };
          state.save(progressFile, st);
          report.created++;
          pending.push({ sk, id: rec.id, title: it.title, i: k + 1 });
          log('  [存] ' + it.title + ' -> NewsId=' + rec.id + '（待整站发布）');
        }
      } catch (e) {
        rec.error = e.message;
        const kind = state.classify(e, e.message);
        st[sk] = { status: kind, ts: Date.now(), error: e.message, platform, enterprise };
        state.save(progressFile, st);
        report.fail++;
        log('  ❌ [' + kind + '] ' + it.title + ' : ' + e.message);
      }
      report.items.push(rec);
      await deps.sleep(800);
    }

    if (!opt.dryRun && pending.length) {
      let sitePublish;
      try {
        sitePublish = await deps.publishSite();
      } catch (e) {
        // 报告要留下「为什么没发」——不能让异常把已建稿的 id 一起带走。
        sitePublish = { done: false, error: e.message };
        log('  ❌ 整站发布失败：' + e.message);
      }
      report.sitePublish = sitePublish;

      let rows = [];
      if (sitePublish && sitePublish.done) {
        try {
          rows = await deps.loadNewsList();
          report.verify = { rows: Array.isArray(rows) ? rows.length : 0 };
        } catch (e) {
          report.verify = { error: e.message };
          log('  ⚠ 核验列表读不到（' + e.message + '）——本次不把稿件记成已上线');
        }
      }

      const byId = new Map();
      for (const row of Array.isArray(rows) ? rows : []) {
        const id = rowId(row);
        if (id) byId.set(id, row);
      }
      for (const p of pending) {
        const hit = byId.get(String(p.id));
        const verdict = hit
          ? rowVerdict(hit)
          : { online: false, reason: sitePublish && sitePublish.done ? 'not-in-list' : 'site-publish-incomplete' };
        const rec = report.items.find((x) => x.i === p.i);
        if (verdict.online) {
          st[p.sk] = {
            status: 'done', ts: Date.now(), newsId: p.id, platform, enterprise, publishedAt: Date.now(),
          };
          report.ok++;
          if (rec) { rec.published = true; rec.statusDesc = verdict.reason; }
          log('  ✅ 已上线：' + p.title + ' NewsId=' + p.id
            + (verdict.unknown ? '（列表未给状态字段，按命中认）' : '（' + verdict.reason + '）'));
        } else {
          st[p.sk] = {
            status: 'created', ts: (st[p.sk] && st[p.sk].ts) || Date.now(), newsId: p.id,
            platform, enterprise, pendingPublish: true, lastError: verdict.reason,
          };
          report.pendingPublish++;
          if (rec) { rec.pendingPublish = true; rec.reason = verdict.reason; }
          log('  ⏳ 已建稿但未确认上线：' + p.title + '（' + verdict.reason + '）');
        }
      }
      state.save(progressFile, st);
    }

    const exitCode = (!opt.dryRun && (report.fail > 0 || report.pendingPublish > 0)) ? 1 : 0;
    return { report, exitCode };
  } finally {
    // 1102 B3：任何路径都要落报告——抛错时也要能从文件里找回已建稿的 NewsId。
    if (ctx.reportFile) {
      try {
        fs.mkdirSync(path.dirname(ctx.reportFile), { recursive: true });
        fs.writeFileSync(ctx.reportFile, JSON.stringify(report, null, 2), 'utf8');
      } catch (e) {
        report.writeError = e.message;
        log('  ⚠ 报告写不进去：' + e.message);
      }
    }
  }
}

module.exports = { runPublish, rowVerdict, rowId };
