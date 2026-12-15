// win-window.js —— OS 层窗口归位（CDP 够不到的那些窗口）
//
// 为什么需要：CDP 的 Browser.setWindowBounds 只能操作"有页面的窗口"。而 Chrome 会把窗口位置
// 持久化进 profile（Preferences → browser.window_placement），发布管线平时把窗口停靠在屏幕外
// （--window-position=-32000,-32000）；下次启动（授权/人工查看）时 Chrome 会**把那个屏外坐标恢复回来**，
// 若启动参数没覆盖位置，登录窗就整块落在屏幕外 —— 用户看到「任务栏有图标、窗口不出现」。
// 0915 实测：微博授权窗坐标 -1410,0,-130,1100（右边缘都在 x<0），而 CDP 侧判据 < -10000 漏掉了它。
//
// 本模块是兜底：用 Win32 枚举该实例的**全部**有标题窗口，把"坐标为负 / 最小化"的 ShowWindow(SW_RESTORE)
// + SetWindowPos 到屏内并置前；位置正常的窗口不动。
const path = require('path');
const { execFile } = require('child_process');

const PS1 = path.join(__dirname, '..', 'scripts', 'normalize_window.ps1');

// 主屏工作区尺寸（宽x高，已扣掉任务栏）。为什么需要：启动参数请求的是 1440x2400 这种"比屏还高"的窗口，
// Chrome 会把它夹到 ~1100 高，结果下边缘仍在屏幕外；判断"要不要缩一缩"必须知道屏到底多大。
// 取一次进程内缓存（同一个 Node 进程里屏幕不会变）。
let workAreaCache = null;
function getWorkArea() {
  if (workAreaCache) return Promise.resolve(workAreaCache);
  return new Promise((resolve) => {
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      "Add-Type -AssemblyName System.Windows.Forms; $w=[System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea; "
      + "Write-Output ($w.Width.ToString() + 'x' + $w.Height.ToString())"],
      { timeout: 15000, windowsHide: true }, (err, stdout) => {
        const m = String(stdout || '').trim().match(/^(\d+)x(\d+)$/);
        workAreaCache = (err || !m) ? null : { w: Number(m[1]), h: Number(m[2]) };
        resolve(workAreaCache);
      });
  });
}

function normalizeInstanceWindows(port, log) {
  return new Promise((resolve) => {
    execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1, '-Port', String(port)],
      { timeout: 25000, windowsHide: true }, (err, stdout) => {
        const out = String(stdout || '').trim();
        if (err) {
          if (log) log(`⚠ 窗口归位（OS 层）失败：${String(err.message).slice(0, 90)}`);
          return resolve(false);
        }
        const m = out.match(/normalized=(\d+)/);
        const fixed = /^fixed /m.test(out);
        const fg = (out.match(/foreground=(True|False)/i) || [])[1];   // 0925: ForceForeground 的置前结果
        if (log) {
          if (/no-instance-on-port/.test(out)) log(`⚠ 端口 ${port} 上没有实例，跳过窗口归位`);
          else if (fixed) log(`🪟 窗口归位：把 ${m ? m[1] : '?'} 个屏幕外/最小化的窗口拉回屏内`);
          else log('🪟 窗口位置正常，无需归位');
          if (fg) log(fg.toLowerCase() === 'true'
            ? '🪟 窗口已置前（无需点任务栏）'
            : '⚠ 窗口置前被系统拒绝（前台锁定），若仍缩在任务栏点一下即可');
        }
        resolve(true);
      });
  });
}

module.exports = { normalizeInstanceWindows, getWorkArea };
