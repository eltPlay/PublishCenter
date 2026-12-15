// lib/machine-role.js —— 「这台机是公司机还是客户机」的唯一判定器（1023 第二轮 P0：跨机承接闸收紧）
//
// 为什么要单独成模块：client-scope.js 原来直接跑 `schtasks /query /tn WorkBuddy-DeployHttp` 判公司机。
//   计划任务只是**历史信号**：任务被改名、被删、或换机后没人重建，判定就会静默翻面；而翻面的后果是
//   公司机把已交给客户机的平台再发一遍（同账号双机并用挤掉客户机会话，1012 示例企业D头条事故）。
//   角色文件把「这台机是什么」变成显式事实；任务探测只作 legacy 兜底，两者矛盾一律抛错，不猜。
//
// 优先级（高 → 低）：
//   1) opts.role（测试/调用方注入；source='option'）
//   2) env WB_MACHINE_ROLE=company|client（排障/换机临时覆盖；source='env'）
//   3) 角色文件 opts.roleFile / env WB_MACHINE_ROLE_FILE / <WS>/publish-pipeline/auth-state/machine-role.json
//      （schema 严格校验；损坏/未知字段/权限错误一律抛错，**不回落**；source='file'）
//   4) legacy 计划任务 PublishCenter-DeployHttp（旧名 WorkBuddy-DeployHttp）存在 → company（source='task'）
//   5) 都没有 → client（source='default'）
//
// 矛盾判定：角色文件说 client 但本机有公司任务、或说 company 但探测不到任务 → MACHINE_ROLE_CONFLICT。
//   env/opts 显式覆盖不参与矛盾抛错（排障要能用），但返回值带 warnings 标注与任务信号不一致。
//
// 角色文件 schema（严格，多一个键都算坏文件）：
//   { "schema": 1, "role": "company" | "client", "machineId"?: "非空字符串", "updatedAt"?: "ISO 时间" }
//
// CLI（本文件 require.main）：
//   node lib/machine-role.js --show                         打印判定 JSON（不写盘）
//   node lib/machine-role.js --init company|client [--machine-id id] [--force]
//                                                           原子写角色文件；已存在且不同则拒绝（--force 覆盖）
//   ⚠ 路径基于 wsroot，不写死盘符；测试用 opts.roleFile / WB_MACHINE_ROLE_FILE 指到临时目录。
const fs = require('fs');
const path = require('path');
const { ws } = require('./wsroot');
const { writeJsonAtomic } = require('./atomic-write');

// 1103 公司机任务改名：新名 PublishCenter-DeployHttp 优先，旧名 WorkBuddy-DeployHttp 兜底，
// 两个都算「公司机信号」（改名过渡期内外都判得对）。
const COMPANY_TASKS = ['PublishCenter-DeployHttp', 'WorkBuddy-DeployHttp'];
const COMPANY_TASK_LABEL = COMPANY_TASKS.join(' / ');
const ROLE_FILE_REL = ['publish-pipeline', 'auth-state', 'machine-role.json'];
const VALID_ROLES = ['company', 'client'];
const ALLOWED_KEYS = new Set(['schema', 'role', 'machineId', 'updatedAt']);

function roleError(code, message, extra) {
  const e = new Error(message);
  e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}

function normalizeRole(raw, label) {
  if (typeof raw !== 'string') {
    throw roleError('MACHINE_ROLE_INVALID', `${label} 必须是字符串 company|client，实际是 ${typeof raw}`);
  }
  const v = raw.trim().toLowerCase();
  if (!VALID_ROLES.includes(v)) {
    throw roleError('MACHINE_ROLE_INVALID', `${label} 的值非法：${JSON.stringify(raw)}（只接受 company|client）`);
  }
  return v;
}

function roleFilePath(opts) {
  const o = opts || {};
  if (o.roleFile !== undefined && o.roleFile !== null) {
    const raw = String(o.roleFile).trim();
    if (!raw) throw roleError('MACHINE_ROLE_INVALID', 'opts.roleFile 不能是空字符串');
    return path.resolve(raw);
  }
  const envFile = (process.env.WB_MACHINE_ROLE_FILE || '').trim();
  if (envFile) return path.resolve(envFile);
  return ws(...ROLE_FILE_REL);
}

function validateRoleObject(j, file) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) {
    throw roleError('MACHINE_ROLE_FILE_INVALID', `角色文件内容必须是 JSON 对象：${file}`);
  }
  for (const k of Object.keys(j)) {
    if (!ALLOWED_KEYS.has(k)) {
      throw roleError('MACHINE_ROLE_FILE_INVALID', `角色文件含未知字段 ${JSON.stringify(k)}：${file}（schema 严格，不许夹带）`);
    }
  }
  if (j.schema !== 1) {
    throw roleError('MACHINE_ROLE_FILE_INVALID', `角色文件 schema 必须是数字 1，实际是 ${JSON.stringify(j.schema)}：${file}`);
  }
  if (j.role !== 'company' && j.role !== 'client') {
    throw roleError('MACHINE_ROLE_FILE_INVALID', `角色文件 role 必须是 company|client（小写），实际是 ${JSON.stringify(j.role)}：${file}`);
  }
  if (j.machineId !== undefined && (typeof j.machineId !== 'string' || !j.machineId.trim())) {
    throw roleError('MACHINE_ROLE_FILE_INVALID', `角色文件 machineId 必须是非空字符串：${file}`);
  }
  if (j.updatedAt !== undefined && (typeof j.updatedAt !== 'string' || Number.isNaN(Date.parse(j.updatedAt)))) {
    throw roleError('MACHINE_ROLE_FILE_INVALID', `角色文件 updatedAt 必须是 ISO 时间字符串：${file}`);
  }
  return {
    schema: 1,
    role: j.role,
    machineId: j.machineId === undefined ? null : j.machineId.trim(),
    updatedAt: j.updatedAt === undefined ? null : j.updatedAt,
    file
  };
}

// ENOENT → null（没初始化过，允许继续走 legacy 探测）；其余读盘错误一律抛（权限/目录/EISDIR 都是异常）
function readRoleFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw roleError('MACHINE_ROLE_FILE_READ', `角色文件读不了（${e.code || e.message}）：${file}`, { cause: e, file });
  }
  let j;
  try {
    j = JSON.parse(raw);
  } catch (e) {
    throw roleError('MACHINE_ROLE_FILE_INVALID', `角色文件不是合法 JSON（${e.message}）：${file}`, { cause: e, file });
  }
  return validateRoleObject(j, file);
}

// 1130：schtasks 探测的兜底——计划任务的**定义本身就是文件**（%SystemRoot%\System32\Tasks\<名>），
// 读文件不需要 schtasks.exe。为什么必须兜：宿主安全策略会把 schtasks.exe 列进程序黑名单，
// 这时 `schtasks /query` 一律失败，旧实现把「跑不了」当成「任务不存在」⇒ 角色文件 role=company
// 的公司机被判 MACHINE_ROLE_CONFLICT（1130 实测：两项任务定义都在，自检却报冲突、MCP 门禁止步）。
// 判据顺序仍是 schtasks 优先（它有真实运行态语义），只有它整个跑不动时才看文件。
function taskFileExists() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  for (const name of COMPANY_TASKS) {
    try {
      if (fs.existsSync(path.join(root, 'System32', 'Tasks', name))) return true;
    } catch (_) { /* 读不到就继续看下一个 */ }
  }
  return false;
}

function defaultTaskProbe() {
  for (const name of COMPANY_TASKS) {
    try {
      // 走共享 exec-safe：0924 实测本机进程树里 execSync 的管道会 EBUSY，它内部有文件 fd 兜底。
      require('./exec-safe').execSync(`schtasks /query /tn "${name}"`, { stdio: 'ignore' });
      return true;
    } catch (_) {
      // try the legacy name
    }
  }
  // schtasks 全失败：可能是「任务确实不存在」，也可能是「schtasks 被禁/不可用」。
  // 任务定义文件在 ⇒ 任务存在（前者排除）；不在 ⇒ 才判「不存在」。
  return taskFileExists();
}

function probeCompanyTask(opts) {
  const o = opts || {};
  const fn = typeof o.taskProbe === 'function' ? o.taskProbe : defaultTaskProbe;
  try {
    return { taskCompany: !!fn(), error: null };
  } catch (e) {
    return { taskCompany: false, error: e };
  }
}

function explicitRole(opts) {
  const o = opts || {};
  if (Object.prototype.hasOwnProperty.call(o, 'role') && o.role !== undefined && o.role !== null) {
    return { role: normalizeRole(o.role, 'opts.role'), source: 'option', label: 'opts.role' };
  }
  const envRaw = process.env.WB_MACHINE_ROLE;
  if (envRaw !== undefined && String(envRaw).trim() !== '') {
    return { role: normalizeRole(envRaw, 'WB_MACHINE_ROLE'), source: 'env', label: 'env WB_MACHINE_ROLE' };
  }
  return null;
}

function probeWarning(probe) {
  if (!probe.error) return null;
  return `计划任务探测失败（${probe.error.message || probe.error}），按「无该任务」处理；若本机确为公司机请检查 schtasks 权限`;
}

/**
 * 判定本机角色。返回：
 *   { role:'company'|'client', source:'option'|'env'|'file'|'task'|'default',
 *     machineId:string|null, updatedAt:string|null, file:string, taskCompany:boolean, warnings:string[] }
 * 角色文件损坏/结构非法/读写失败/与任务信号冲突 → 抛错（带 code），绝不静默回落。
 */
function resolveMachineRole(opts) {
  const o = opts || {};
  const file = roleFilePath(o);
  const explicit = explicitRole(o);

  if (explicit) {
    const probe = probeCompanyTask(o);
    const warnings = [];
    const pw = probeWarning(probe);
    if (pw) warnings.push(pw);
    if (probe.taskCompany !== (explicit.role === 'company')) {
      warnings.push(
        `${explicit.label}=${explicit.role} 与任务信号不一致（${COMPANY_TASK_LABEL} ${probe.taskCompany ? '存在' : '不存在'}）；` +
        `以显式覆盖为准（排障/测试），完成后请修正角色文件或计划任务`
      );
    }
    return {
      role: explicit.role,
      source: explicit.source,
      machineId: null,
      updatedAt: null,
      file,
      taskCompany: probe.taskCompany,
      warnings
    };
  }

  const fromFile = readRoleFile(file);
  if (fromFile) {
    const probe = probeCompanyTask(o);
    const warnings = [];
    const pw = probeWarning(probe);
    if (pw) warnings.push(pw);
    if (probe.taskCompany && fromFile.role === 'client') {
      throw roleError(
        'MACHINE_ROLE_CONFLICT',
        `角色文件与任务信号冲突：${file} 声明 role=client，但本机存在公司机计划任务 ${COMPANY_TASK_LABEL}` +
        `（角色文件 machineId=${fromFile.machineId || '(未填)'}）。确认角色后：改角色文件（node lib/machine-role.js --init ... --force）或删掉多余的计划任务`,
        { file, taskCompany: true }
      );
    }
    if (!probe.taskCompany && fromFile.role === 'company') {
      throw roleError(
        'MACHINE_ROLE_CONFLICT',
        `角色文件与任务信号冲突：${file} 声明 role=company，但探测不到计划任务 ${COMPANY_TASK_LABEL}` +
        `（${probe.error ? '探测失败：' + (probe.error.message || probe.error) : '任务不存在'}）。` +
        `确认这台机是否还承担公司机职责：重建计划任务，或改角色文件为 client`,
        { file, taskCompany: false }
      );
    }
    return {
      role: fromFile.role,
      source: 'file',
      machineId: fromFile.machineId,
      updatedAt: fromFile.updatedAt,
      file,
      taskCompany: probe.taskCompany,
      warnings
    };
  }

  const probe = probeCompanyTask(o);
  const warnings = [];
  const pw = probeWarning(probe);
  if (pw) warnings.push(pw);
  if (!probe.taskCompany) {
    // 1029 B6：默认 client 会让「公司机不得碰客户机承接平台」的闸直接放行。显式点名，
    // 装机序列里补 `--init company`（角色文件缺失且任务也缺失时，这是唯一线索）。
    warnings.push('未找到机器角色文件与 ' + COMPANY_TASK_LABEL + ' 任务，按 client 处理；若这台是公司机，请在装机序列执行 --init company（否则公司机会发客户机承接的平台）');
  }
  return {
    role: probe.taskCompany ? 'company' : 'client',
    source: probe.taskCompany ? 'task' : 'default',
    machineId: null,
    updatedAt: null,
    file,
    taskCompany: probe.taskCompany,
    warnings
  };
}

function isCompanyMachine(opts) {
  return resolveMachineRole(opts).role === 'company';
}

/**
 * 原子写角色文件（只用于初始化/运维；调用方测试请指 opts.roleFile 到临时目录）。
 * 不做「已存在不同则拒绝」——那是 CLI --init 的策略，本函数只负责安全落盘。
 */
function writeRoleFile(role, opts) {
  const o = opts || {};
  const r = normalizeRole(role, 'role');
  let machineId = null;
  if (o.machineId !== undefined && o.machineId !== null) {
    if (typeof o.machineId !== 'string' || !o.machineId.trim()) {
      throw roleError('MACHINE_ROLE_INVALID', 'opts.machineId 必须是非空字符串');
    }
    machineId = o.machineId.trim();
  }
  const file = roleFilePath(o);
  const value = { schema: 1, role: r };
  if (machineId) value.machineId = machineId;
  value.updatedAt = new Date().toISOString();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJsonAtomic(file, value);
  } catch (e) {
    throw roleError('MACHINE_ROLE_WRITE', `写角色文件失败（${e.code || e.message}）：${file}`, { cause: e, file });
  }
  return { file, value };
}

function usage() {
  console.log([
    '用法：',
    '  node lib/machine-role.js --show',
    '  node lib/machine-role.js --init company|client [--machine-id <id>] [--force]',
    '',
    '可注入的环境变量：WB_MACHINE_ROLE（company|client，临时覆盖）、WB_MACHINE_ROLE_FILE（角色文件路径）'
  ].join('\n'));
}

function cliInit(argv) {
  const i = argv.indexOf('--init');
  const roleRaw = argv[i + 1];
  if (!roleRaw || roleRaw.startsWith('--')) {
    usage();
    return 2;
  }
  const role = normalizeRole(roleRaw, '--init');
  const mi = argv.indexOf('--machine-id');
  let machineId;
  if (mi >= 0) {
    machineId = argv[mi + 1];
    if (!machineId || machineId.startsWith('--')) {
      console.error('⛔ --machine-id 后面必须跟非空 id');
      return 2;
    }
    machineId = machineId.trim();
  }
  const force = argv.includes('--force');
  const file = roleFilePath();

  let existing = null;
  let existingErr = null;
  try {
    existing = readRoleFile(file);
  } catch (e) {
    existingErr = e;
  }

  if (fs.existsSync(file)) {
    if (!existing && existingErr) {
      if (!force) {
        console.error(`⛔ 角色文件已存在但不可解析：${existingErr.message}`);
        console.error('   确认要覆盖请加 --force（损坏文件不会被静默改写）');
        return 3;
      }
    } else if (existing) {
      const sameRole = existing.role === role;
      const sameId = (existing.machineId || null) === (machineId || null);
      if (sameRole && sameId && !force) {
        console.log(`ℹ 角色文件已存在且一致，未改写：${file}（role=${existing.role}${existing.machineId ? ', machineId=' + existing.machineId : ''}）`);
        return 0;
      }
      if ((!sameRole || !sameId) && !force) {
        console.error(`⛔ 角色文件已存在且不同：现有 role=${existing.role}${existing.machineId ? ', machineId=' + existing.machineId : ''}` +
          `，目标 role=${role}${machineId ? ', machineId=' + machineId : ''}`);
        console.error('   确认要改请加 --force');
        return 3;
      }
    }
  }

  const w = writeRoleFile(role, { machineId });
  console.log(`✅ 已写入角色文件：${w.file}（role=${w.value.role}${w.value.machineId ? ', machineId=' + w.value.machineId : ''}）`);
  try {
    const r = resolveMachineRole();
    console.log(JSON.stringify(r, null, 2));
    for (const warn of r.warnings) console.error('⚠ ' + warn);
  } catch (e) {
    console.error(`⚠ 写入成功，但当前角色判定不可用：${e.code || ''} ${e.message}`);
  }
  return 0;
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  try {
    if (!argv.length || argv.includes('--help') || argv.includes('-h')) {
      usage();
      process.exit(argv.length ? 0 : 2);
    }
    if (argv.includes('--show')) {
      console.log(JSON.stringify(resolveMachineRole(), null, 2));
      process.exit(0);
    }
    if (argv.includes('--init')) {
      process.exit(cliInit(argv));
    }
    usage();
    process.exit(2);
  } catch (e) {
    console.error(`ROLE-ERROR ${e.code || 'MACHINE_ROLE_ERROR'} ${e.message}`);
    process.exit(1);
  }
}

module.exports = {
  resolveMachineRole,
  isCompanyMachine,
  roleFilePath,
  writeRoleFile,
  // 以下只给测试/门禁引用，业务代码别拿它绕过 resolveMachineRole
  readRoleFile,
  COMPANY_TASKS,
  COMPANY_TASK_LABEL,
  DEFAULT_ROLE_FILE: ws(...ROLE_FILE_REL)
};
