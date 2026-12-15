#!/usr/bin/env node
// check_version_freshness.js —— 断言 VERSION.json/CHANGELOG.md 没有落后于 git 历史（1013 重写为派生校验薄壳）
// 用法:
//   runtime\node\node.exe publish-pipeline\scripts\check_version_freshness.js [--ws <目录>] [--json]
//   runtime\node\node.exe publish-pipeline\scripts\check_version_freshness.js --selftest
// 退出码: 0=不滞后/在途/降级 1=滞后或派生形态被破坏 2=--selftest 有断言失败
//
// ⚠ 1013 重写（交接阶段 2-A/3.2）：判据正本已迁到 gen_release.py（版本号与 CHANGELOG 从 git 历史派生），
//   本文件只剩「调 gen_release --check --json → 翻译状态 → 按旧契约退出」这层薄壳，保留文件名与
//   selfcheck 1c 接线不动（历史文档/规则册大量按名引用，改名＝悬空）。
//   旧实现的 two 件已退役：
//   ① 「基准=最后一次动 VERSION.json 的提交、数其后的代码提交」——派生一致性（版本串==git 派生值）
//      直接覆盖该判据，且不再依赖提交序与 VERSION.json 的写入时机；
//   ② 「孤儿升号三态（悬空 30min/2h/idle 的 mtime+墙钟启发式）」——派生模式下不再手工升号，
//      「收尾在途」由 ahead 态表达（在库版本 > HEAD 派生值，纯 git 状态可判，不用墙钟）。
//      墙钟只在提示文案里做参考信息，不参与判据（审计原则：契约优于字面/墙钟）。
//   CODE_PATHSPEC 与仪式提交模式的唯一正本也随之迁到 gen_release.py，本文件不再持有一份（防漂）。
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const WS_DEFAULT = path.join(__dirname, '..', '..');
const PY_REL = path.join('runtime', 'python', 'python.exe');
const GEN_REL = path.join('publish-pipeline', 'scripts', 'gen_release.py');

function runCheck(ws, genPath) {
  // 返回 {status:'ok'|'stale'|'ahead'|'skip'|'bad', raw:object|null, note:string}
  // ⚠ gen_release.py 与 python 都取**本脚本所在工作空间**的（--ws 只是被检查的仓库，可能是临时仓/副本，
  //   里面没有 runtime 与脚本——1013 自测端到端段实测踩过：相对 ws 找 gen 会让全部端到端例假红）。
  const gen = genPath || path.join(__dirname, 'gen_release.py');
  if (!fs.existsSync(gen)) return { status: 'bad', raw: null, note: 'gen_release.py 不存在（' + gen + '）——判据正本丢失，不许静默通过' };
  const pyLocal = path.join(WS_DEFAULT, PY_REL);
  const pyArgs = fs.existsSync(pyLocal) ? [pyLocal] : [process.platform === 'win32' ? 'python' : 'python3'];
  const r = spawnSync(pyArgs[0], pyArgs.slice(1).concat([gen, '--check', '--json', '--repo', ws]), {
    encoding: 'utf8', timeout: 180000,
    env: Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }),  // 管道下 Python 退回 cp936，中文/emoji 会崩成假红（0920 定论）
  });
  if (r.error && r.error.code === 'ENOENT') return { status: 'skip', raw: null, note: 'python 不可用（runtime\\python 与 PATH 都取不到）——环境不满足，可安全跳过：版本判据只在收尾/体检时需要' };
  if (r.error) return { status: 'bad', raw: null, note: 'gen_release.py 调用失败：' + String(r.error.message || r.error).slice(0, 120) };
  let j = null;
  try { j = JSON.parse((r.stdout || '').trim()); } catch (_) {}
  if (!j || !j.status) return { status: 'bad', raw: null, note: 'gen_release --check 没吐出可解析 JSON（退出码 ' + r.status + '）——生成器本身可疑，先修它：' + ((r.stdout || '') + (r.stderr || '')).trim().split(/\r?\n/).slice(-2).join(' | ').slice(0, 200) };
  return { status: j.status, raw: j, note: '' };
}

// ── 正反自测：①翻译层用夹具 JSON 逐态断言 ②端到端在临时 git 仓里证明它能红能绿 ──
function selftest() {
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verfresh-'));
  let pass = 0, fail = 0;
  const assert = (name, cond, got) => { if (cond) { pass++; console.log('  [OK]   ' + name); } else { fail++; console.log('  [NG]   ' + name + ' —— 实测 ' + JSON.stringify(got)); } };
  const exitOf = (st) => (st === 'stale' || st === 'bad') ? 1 : 0;   // 与 main 的退出映射保持同一实现

  try {
    // ① 翻译层：五种状态 → 退出码映射（stale/bad=1，其余=0）
    assert('ok → 退 0', exitOf('ok') === 0);
    assert('stale → 退 1（能红）', exitOf('stale') === 1);
    assert('bad → 退 1（能红）', exitOf('bad') === 1);
    assert('ahead → 退 0（收尾在途是正常中间态）', exitOf('ahead') === 0);
    assert('skip → 退 0（环境降级不误报）', exitOf('skip') === 0);
    // gen_release.py 丢失必须判 bad（判据正本丢失不许静默通过）——显式传不存在的路径触发该分支
    const noGen = runCheck(tmp, path.join(tmp, 'gen_release_missing.py'));
    assert('gen_release.py 不存在 → bad（不静默）', noGen.status === 'bad', noGen);
    // 非 git 目录（--ws 指 tmp 本身）→ skip（新机/整体包降级不误报）
    const noGit = runCheck(tmp);
    assert('非 git 目录 → skip（降级不误报）', noGit.status === 'skip', noGit);

    // ② 端到端：临时 git 仓（代码提交未收尾 → stale；gen_release --write + 收尾提交 → ok）
    const G = (ws, args, envExtra) => spawnSync(path.join(WS_DEFAULT, 'runtime', 'git', 'cmd', 'git.exe'), args, {
      cwd: ws, encoding: 'utf8', env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0' }, envExtra || {}),
    });
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const g0 = G(repo, ['init', '-q', '-b', 'main']);
    if (g0.status !== 0) {
      console.log('  [SKIP] git 不可用，跳过端到端段：' + ((g0.stderr || '').trim() || 'init 失败').slice(0, 80));
    } else {
      const wf = (rel, text) => { const p = path.join(repo, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text, 'utf8'); };
      const commit = (msg) => { G(repo, ['add', '-A']); return G(repo, ['-c', 'user.email=t@t', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', msg]); };
      wf('publish-pipeline/code.js', '// v1\n');
      wf('publish-pipeline/VERSION.json', JSON.stringify({ version: '2020.01.01-r1', date: '2020-01-01' }));
      commit('feat: 代码改动没收尾');
      let r = runCheck(repo);
      assert('端到端：版本停在旧值 + 有新代码提交 → stale（能红）', r.status === 'stale', r);
      // 用真仓的 gen_release.py 对临时仓 --write（--repo 指向临时仓，不碰真工作空间）
      const py = path.join(WS_DEFAULT, PY_REL);
      const gen = path.join(WS_DEFAULT, GEN_REL);
      const wr = spawnSync(py, [gen, '--write', '--repo', repo], {
        encoding: 'utf8', timeout: 120000,
        env: Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }),
      });
      assert('gen_release --write 对临时仓成功', wr.status === 0, (wr.stderr || wr.stdout || '').slice(-160));
      r = runCheck(repo);
      assert('写入后未提交 → ok（1207 起 write 不再盲目 +1，与 HEAD 派生一致）', r.status === 'ok', r);
      commit('chore(收尾): 派生版本随代码提交');
      r = runCheck(repo);
      assert('收尾提交后 → ok（全链路绿）', r.status === 'ok', r);
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch (_) {}
  }
  console.log('\n--selftest ' + pass + '/' + (pass + fail));
  process.exit(fail ? 2 : 0);
}

function main() {
  const A = process.argv.slice(2);
  if (A.includes('--selftest')) return selftest();
  const i = A.indexOf('--ws');
  const ws = path.resolve(i >= 0 && A[i + 1] ? A[i + 1] : WS_DEFAULT);
  const r = runCheck(ws);
  const j = r.raw || {};
  if (A.includes('--json')) {
    console.log(JSON.stringify({ status: r.status, via: 'gen_release.py --check', detail: j, note: r.note }, null, 2));
  } else if (r.status === 'ok') {
    console.log('[OK]   版本号与 CHANGELOG 均为最新派生：' + (j.in_repo || '') + '（判据＝gen_release.py 从 git 历史派生比对，1013 起）');
  } else if (r.status === 'stale') {
    console.log('[NG]   版本/CHANGELOG 滞后：' + (j.reason || '') + '\n       收尾：runtime\\python\\python.exe publish-pipeline\\scripts\\wrapup.py（或 gen_release.py --write 后随代码一笔提交）');
  } else if (r.status === 'bad') {
    console.log('[NG]   派生形态被破坏：' + (r.note || j.reason || '') + (j.fix ? '\n       修复：' + j.fix : ''));
  } else if (r.status === 'ahead') {
    console.log('[WARN] 收尾在途：' + (j.reason || '') + '\n       ' + (j.fix || '把 VERSION.json+CHANGELOG.md 随本轮改动一笔提交'));
  } else {
    console.log('[SKIP] 滞后检查跳过：' + (r.note || j.reason || ''));
  }
  process.exit((r.status === 'stale' || r.status === 'bad') ? 1 : 0);
}

main();
