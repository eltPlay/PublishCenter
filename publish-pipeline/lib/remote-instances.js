'use strict';
// lib/remote-instances.js —— 外部机「OpenChamber 远程实例」策略与实例状态的唯一正本（1112）。
//
// 背景（1112 用户定）：外部机**不再把发布批次状态回传到公司机**；外部机上装的 OpenChamber
// 经服务器 relay 中转，作为公司机 OpenChamber 的**远程实例**被控制。于是「交付底账」不能再拿
// 8443 回传的告警行 / 裸仓 progress / 心跳 / 回执当发布状态的判据——那批证据会永远停在 1110，
// 变成恒真的 CLIENT_* 告警与 not-started（1110 FlightWatch 已灰化，底账没跟上）。
//
// 本模块只做三件事，**不碰发布动作**：
//   ①读策略正本（publish-pipeline/cron/flight-watch-no-return.json，1112 扩成机器策略源）；
//   ②读/写实例状态快照（publish-pipeline/auth-state/remote-instances.json，运行态、不进 git）；
//   ③给出「这台机器的状态该不该由公司机判定」的判据 modeFor()/isRemote()。
//
// ⚠ 读不到策略＝fail-closed 回退 local（不抑制任何告警）并把错误显式带出，
//   绝不「读不到就当远程、把告警全压掉」——那正是静默失效的形状。
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { WS_ROOT } = require('./wsroot');
const { writeJsonAtomic } = require('./atomic-write');

const CONTROL_MODE = 'openchamber-remote';
const POLICY_PATH = path.join(WS_ROOT, 'publish-pipeline', 'cron', 'flight-watch-no-return.json');
const SNAPSHOT_PATH = path.join(WS_ROOT, 'publish-pipeline', 'auth-state', 'remote-instances.json');
const PROBE_TIMEOUT_MS = 2500;

function readJson(file) {
  try { return { data: JSON.parse(fs.readFileSync(file, 'utf8')), error: null }; }
  catch (e) { return { data: null, error: `${file}: ${e.code === 'ENOENT' ? '不存在' : e.message}` }; }
}

/** 策略正本。opts.policyFile 只给夹具/排查用；生产一律读仓内正本。 */
function loadPolicy(opts = {}) {
  const file = opts.policyFile ? path.resolve(opts.policyFile) : POLICY_PATH;
  const { data, error } = readJson(file);
  if (error) {
    return { mode: 'legacy-return', decidedAt: null, relay: { url: null, health: null }, statusSource: null,
      machines: [], errors: [`远程实例策略读不到（不抑制任何交付告警）：${error}`] };
  }
  const control = (data && data.control) || {};
  const relay = control.relay || {};
  const machines = [];
  const raw = (data && data.machines && typeof data.machines === 'object') ? data.machines : {};
  for (const [machine, v] of Object.entries(raw)) {
    const row = v && typeof v === 'object' ? v : {};
    machines.push({
      machine,
      label: String(row.label || machine),
      control: String(row.control || (row.noReturn === true ? CONTROL_MODE : 'legacy-return')),
      noReturn: row.noReturn !== false,
      since: String(row.since || (control.since || '')),
      reason: String(row.reason || '')
    });
  }
  return {
    mode: String(control.mode || (machines.some((m) => m.control === CONTROL_MODE) ? CONTROL_MODE : 'legacy-return')),
    decidedAt: String(control.decidedAt || ''),
    relay: {
      url: String(relay.url || ''), health: String(relay.health || ''),
      externalUrl: String(relay.externalUrl || ''), externalHealth: String(relay.externalHealth || '')
    },
    statusSource: String(control.statusSource || ''),
    machines,
    errors: []
  };
}

/** 运行态快照（relay 探活结果 + 各实例在线位）。缺文件不是错误：只是「尚未核验」。 */
function loadSnapshot(opts = {}) {
  const file = opts.snapshotFile ? path.resolve(opts.snapshotFile) : SNAPSHOT_PATH;
  if (!fs.existsSync(file)) return { relay: null, instances: {}, checkedAt: null };
  const { data, error } = readJson(file);
  if (error || !data || typeof data !== 'object') {
    return { relay: { status: 'error', note: error }, instances: {}, checkedAt: null };
  }
  return {
    relay: data.relay && typeof data.relay === 'object' ? data.relay : null,
    instances: data.instances && typeof data.instances === 'object' ? data.instances : {},
    checkedAt: data.checkedAt || null
  };
}

function norm(s) { return String(s == null ? '' : s).trim().toLowerCase(); }

/** ws://host:port/ws 与 http://host:port/health 归一成 host:port，用来判两侧是不是同一台 relay。 */
function relayHost(u) {
  const m = /^[a-z]+:\/\/([^/]+)/i.exec(String(u || '').trim());
  return m ? norm(m[1]) : '';
}
function relayAlignment(policy) {
  const local = relayHost(policy.relay && policy.relay.url);
  const external = relayHost(policy.relay && policy.relay.externalUrl);
  if (!external) return { aligned: true, checked: false, local, external: null, warning: '' };
  const aligned = !!local && local === external;
  return {
    aligned, checked: true, local, external,
    warning: aligned ? '' : '两台 relay 不一致：公司机 ' + local + ' ／ 外部机 ' + external
      + ' 连的不是同一台中转，远程实例互相看不见；换 relay 需手机与公司机重新配对（用户决策）'
  };
}

/** 这台机器在新架构里是否由远程实例承接（公司机不再用回传证据判它的发布状态）。 */
function isRemote(machine, remote) {
  const p = remote || loadPolicy();
  // 同时接受 loadPolicy() 的 machines[] 与 summarize() 的 instances[]：两者都是同一份名单的形状，
  // 不另抄一份判定清单（AGENTS.md「同一事实写在多处时，必须有一处机器断言」）。
  const list = (p && p.machines && p.machines.length) ? p.machines : ((p && p.instances) || []);
  if (!p || p.mode !== CONTROL_MODE || !list.length) return false;
  return list.some((m) => norm(m.machine) === norm(machine) && (m.control === CONTROL_MODE || m.noReturn));
}

function modeFor(machine, remote) {
  return isRemote(machine, remote) ? CONTROL_MODE : 'local';
}

/** 给页面 /api/delivery 用的汇总：策略 + relay 状态 + 每台实例一行。 */
function summarize(opts = {}) {
  const policy = opts.policy || loadPolicy(opts);
  const snap = opts.snapshot || loadSnapshot(opts);
  const relayFromSnap = snap.relay || {};
  const align = relayAlignment(policy);
  const relay = {
    url: policy.relay.url || null,
    health: policy.relay.health || null,
    externalUrl: policy.relay.externalUrl || null,
    aligned: align.aligned, alignmentChecked: align.checked, alignmentWarning: align.warning,
    externalStatus: String(relayFromSnap.externalStatus || ''),
    status: String(relayFromSnap.status || 'unverified'),
    checkedAt: snap.checkedAt || relayFromSnap.checkedAt || null,
    note: String(relayFromSnap.note || (snap.checkedAt ? '' : '尚未探活／尚未写入实例快照：在线状态未核验'))
  };
  const instances = policy.machines.map((m) => {
    const s = snap.instances[norm(m.machine)] || snap.instances[m.machine] || {};
    return {
      machine: m.machine, label: m.label, control: m.control, since: m.since,
      status: String(s.status || 'unverified'),
      lastSeen: s.lastSeen || null,
      note: String(s.note || m.reason || '')
    };
  });
  return {
    mode: policy.mode, decidedAt: policy.decidedAt, statusSource: policy.statusSource,
    relay, instances, errors: policy.errors || []
  };
}

/** 单次 /health 探活，不写盘、不抛异常。返回 { status, checkedAt, httpStatus, note }。 */
function probeOne(health, timeoutMs) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(health); } catch (_) {
      return resolve({ status: 'error', checkedAt: new Date().toISOString(), note: 'URL 不合法：' + health });
    }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.get(u, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < 4096) body += c; });
      res.on('end', () => {
        const good = res.statusCode >= 200 && res.statusCode < 300 && /"ok"\s*:\s*true/i.test(body);
        resolve({ status: good ? 'ok' : 'error', checkedAt: new Date().toISOString(), httpStatus: res.statusCode,
          note: good ? 'relay /health 返回 ok' : `relay /health 非预期：HTTP ${res.statusCode} ${body.slice(0, 120)}` });
      });
    });
    req.setTimeout(timeoutMs || PROBE_TIMEOUT_MS, () => req.destroy(new Error('探活超时')));
    req.on('error', (e) => resolve({ status: 'error', checkedAt: new Date().toISOString(), note: 'relay 探活失败：' + e.message }));
  });
}

/**
 * 探活并写实例快照：公司机 relay 为主位，外部机 relay（若登记且不同址）另探一次作为 extra。
 * 1112 上午：两台 relay 并行时「公司机 /health 在线」不能推出「远程实例可见」，故两端都探、分别记；
 * 1112 12:00 用户拍板统一腾讯云后两侧同址，extra 自然为空（只探一次），不一致判据原样保留以便复发能红。
 * 纯读外部服务，只写 gitignored 运行态快照，不改任何业务文件；opts 可注入夹具地址与落点。
 */
async function probeRelay(opts = {}) {
  const policy = opts.policy || loadPolicy(opts);
  const health = opts.relayHealth || policy.relay.health;
  const file = opts.snapshotFile ? path.resolve(opts.snapshotFile) : SNAPSHOT_PATH;
  if (!health) return { ok: false, error: '策略里没有 relay.health，无法探活' };
  const externalHealth = opts.externalRelayHealth || policy.relay.externalHealth;
  const main = await probeOne(health, opts.timeoutMs);
  const extra = (externalHealth && externalHealth !== health) ? await probeOne(externalHealth, opts.timeoutMs) : null;
  const checkedAt = main.checkedAt;
  const relay = {
    status: main.status, checkedAt, httpStatus: main.httpStatus || null, note: main.note,
    externalStatus: extra ? extra.status : null, externalNote: extra ? extra.note : null
  };
  const instances = {};
  const align = relayAlignment(policy);
  for (const m of policy.machines) {
    instances[norm(m.machine)] = {
      status: main.status === 'ok' ? 'unverified' : 'offline',
      lastSeen: null,
      note: main.status !== 'ok' ? 'relay 不可达，实例离线'
        : (!align.aligned ? '两台 relay 不一致，实例对公司机不可见（需重新配对）' : 'relay 在线；实例配对状态需由 OpenChamber 远程实例列表核验')
    };
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJsonAtomic(file, { schema: 1, checkedAt, relay, instances });
  } catch (e) { return { ok: false, error: '实例快照写盘失败：' + e.message, relay, instances }; }
  return { ok: main.status === 'ok', error: main.status === 'ok' ? undefined : main.note, relay, instances, file };
}

// CLI：node publish-pipeline/lib/remote-instances.js --show | --probe
if (require.main === module) {
  const arg = process.argv[2] || '--show';
  (async () => {
    if (arg === '--probe') {
      const r = await probeRelay();
      console.log(JSON.stringify(r, null, 2));
      process.exitCode = r.ok ? 0 : 1;
    } else {
      console.log(JSON.stringify(summarize(), null, 2));
    }
  })();
}

module.exports = {
  CONTROL_MODE, POLICY_PATH, SNAPSHOT_PATH,
  loadPolicy, loadSnapshot, summarize, isRemote, modeFor, probeOne, probeRelay,
  relayHost, relayAlignment
};
