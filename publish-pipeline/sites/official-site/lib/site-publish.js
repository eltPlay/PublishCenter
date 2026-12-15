/**
 * sites/official-site/lib/site-publish.js —— 触发整站静态发布并轮询到「远程发布完成」
 *
 * 1127 从 publish.js 抽出：新建文章要发一次、回补正文也要发一次，两处逻辑必须一致
 * （含 host 取值、轮询判据），所以做成工厂复用。依赖由调用方注入，本模块不发请求细节之外的事。
 */
'use strict';

function createSitePublisher({ session, cfg, log, sleep }) {
  return async function publishSite() {
    let host = cfg.siteHost;
    try {
      const info = await session.http(session.SITE_HOST + '/Admin/SiteAdmin/LoadPublishInfo', {
        method: 'POST', headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
      const j = await info.json();
      if (j && j.rows && j.rows.length && j.rows[0].Hosts) host = j.rows[0].Hosts;
    } catch (e) { /* 用默认站点域 */ }
    log('触发整站发布 host=' + host);
    const res = await session.http(session.SITE_HOST + '/Admin/SitePublish/PublishSitePages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' },
      body: new URLSearchParams({ publishAllFiles: 'true', host, enableUltronAgent: 'true' }).toString(),
    });
    log('发布响应：' + (await res.text()).slice(0, 200));
    for (let i = 0; i < 40; i++) {
      await sleep(15000);
      const st = await session.http(session.SITE_HOST + '/Designer/SitePublish/GetPublishStatus', { headers: { 'X-Requested-With': 'XMLHttpRequest' } });
      const j = await st.json().catch(() => ({}));
      log('  发布进度 ' + (j.CompletePercentage != null ? j.CompletePercentage + '%' : '?') + ' ' + (j.ExecuteMessage || ''));
      if (j.Status === 1) return { done: true, ...j };
    }
    return { done: false, note: '轮询 10 分钟未见「远程发布完成」' };
  };
}

module.exports = { createSitePublisher };
