# push_git_backup.ps1 -- push the workspace repo to the local bare backup repo, then to GitHub.
#
# Why the path is a git config key, not a remote (2026-11-02):
#   OpenChamber's source-control binding rejects a repository whose remotes include a local
#   filesystem path, so the panel could not read this repo while 'backup' / 'usb' were remotes.
#   The path now lives in repo-local git config:
#       git config publishcenter.backupPath "D:/.../git/PublishCenter.git"
#   Same property as before: after a drive-letter move you change one value and every script
#   that derives the media root follows. A legacy 'backup' remote is still honoured, so other
#   machines keep working until they migrate.
#
# The GitHub leg is independent: it runs even when the local media is absent, and a GitHub
# failure never prevents the local backup (the script exits 1 at the end so the failure is loud).
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File push_git_backup.ps1            # local + GitHub
#   powershell -NoProfile -ExecutionPolicy Bypass -File push_git_backup.ps1 -Check     # report only
#   powershell -NoProfile -ExecutionPolicy Bypass -File push_git_backup.ps1 -QuietIfAbsent
#   powershell -NoProfile -ExecutionPolicy Bypass -File push_git_backup.ps1 -NoGithub  # local only
#   powershell -NoProfile -ExecutionPolicy Bypass -File push_git_backup.ps1 -BackupPath <bare repo>
#       # explicit target used by multi-target backup_all.ps1; standalone runs still read git config
#
# Notes:
#  - ASCII-only source: Windows PowerShell 5.1 reads .ps1 as GBK, non-ASCII comments break parsing.
#  - No absolute workspace path is hardcoded (0922 M0 rule): everything is derived from $PSScriptRoot.
#  - The backup path contains non-ASCII (the media folder name); it is read from git at runtime,
#    never written here, so the script stays portable across drive letters.

[CmdletBinding()]
param(
  [switch]$Check,
  [switch]$QuietIfAbsent,
  [switch]$NoGithub,
  [string]$BackupPath
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)   # .../publish-pipeline/scripts -> workspace root

function Say($tag, $msg) { Write-Host ("[{0}] {1}" -f $tag, $msg) }

# git prints paths/URLs as UTF-8, but Windows PowerShell decodes native-command stdout with the
# console codepage (this box: 936/GBK). The backup path contains non-ASCII, so without this line the
# path arrives mangled and Test-Path reports a plugged-in drive as "not present" (0923 实测踩到).
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { Say "WARN" "could not set console output encoding" }

# 1) git must be available (portable git lives in runtime\git, registered on PATH by setup-env.ps1)
$gitCmd = Get-Command git -ErrorAction SilentlyContinue
if (-not $gitCmd) { Say "FAIL" "git not on PATH - run 恢复环境.bat or runtime\setup-env.ps1 first"; exit 2 }

Push-Location $root
try {
  # 2) is this even a repo?
  $isRepo = (& git rev-parse --is-inside-work-tree 2>$null)
  if ($LASTEXITCODE -ne 0 -or $isRepo -ne 'true') { Say "FAIL" "not a git work tree: $root"; exit 2 }

  # 3) resolve the local backup path: explicit target first, then config key, then legacy remote.
  #    -BackupPath is what multi-target backup_all.ps1 uses; standalone runs still read git config.
  if ($BackupPath) {
    $path = $BackupPath
    Say "INFO" "backup path (target override) = $path"
  } else {
    $path = (& git config --get publishcenter.backupPath 2>$null)
    if ($LASTEXITCODE -ne 0 -or -not $path) {
      $path = (& git remote get-url backup 2>$null)
      if ($LASTEXITCODE -ne 0 -or -not $path) {
        Say "FAIL" "no backup path configured. Set it once with: git config publishcenter.backupPath D:/<media>/git/PublishCenter.git"
        exit 2
      }
      Say "WARN" "legacy 'backup' remote in use. Migrate with: git config publishcenter.backupPath <path> ; git remote remove backup"
    }
  }
  # value may be given as a path; strip any file:// prefix and trailing separators
  $path = ([string]$path).Trim() -replace '^file:///', '' -replace '^file://', '' -replace '[\\/]+$', ''
  Say "INFO" "backup path = $path"

  $branch = (& git rev-parse --abbrev-ref HEAD)
  $head = ([string](& git rev-parse HEAD)).Trim()

  # 4) GitHub leg. Independent of the local media: this is the offsite copy that still works
  #    when the USB/staging disk is not plugged in.
  $githubRc = 0
  $githubRemote = (& git config --get publishcenter.githubRemote 2>$null)
  if (-not $githubRemote) { $githubRemote = 'origin' }
  # A missing remote is a configuration state (a client box may have no origin), not a
  # failure. PS 5.1 promotes native stderr to a terminating error under EAP=Stop, so the
  # lookup runs with EAP=Continue and a missing remote falls through to the WARN branch
  # below. -NoGithub skips the lookup entirely.
  $githubUrl = ''
  $githubLookupRc = 1
  if (-not $NoGithub) {
    $prevEAP = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $githubUrl = (& git remote get-url $githubRemote 2>$null)
    $githubLookupRc = $LASTEXITCODE
    $ErrorActionPreference = $prevEAP
  }
  $hasGithub = ($githubLookupRc -eq 0 -and $githubUrl -and ([string]$githubUrl -match 'github'))
  # 1112: -NoGithub means "do not touch GitHub at all". Skipping only the push
  # still ran `git ls-remote`, which starts ssh and reads ~/.ssh/config; a
  # restricted session refuses that read and the caller aborts in phase 1.
  if ($NoGithub) { $hasGithub = $false }
  $ghSha = ''
  if ($hasGithub) {
    $prevEAP = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $ghSha = ([string](& git ls-remote $githubRemote "refs/heads/$branch" 2>$null)).Trim()
    $ErrorActionPreference = $prevEAP
    if ($ghSha) { $ghSha = ($ghSha -split "`t")[0] }
  }

  if ($Check) {
    if ($hasGithub) {
      if (-not $ghSha) { Say "WARN" "GitHub: no remote branch yet ($githubRemote/$branch)" }
      elseif ($ghSha -eq $head) { Say "OK  " "GitHub is current: $branch = $($head.Substring(0,7)) ($githubRemote)" }
      else {
        $ghAhead = (& git rev-list --count "$ghSha..HEAD" 2>$null)
        if ($LASTEXITCODE -ne 0) { $ghAhead = '?' }
        Say "WARN" "GitHub is behind: $branch local $($head.Substring(0,7)) vs $githubRemote $($ghSha.Substring(0,7)); ahead = $ghAhead"
      }
    }
  } elseif ($hasGithub -and -not $NoGithub) {
    $prevEAP = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $ghOut = & git push $githubRemote $branch --follow-tags 2>&1
    $githubRc = $LASTEXITCODE
    $ErrorActionPreference = $prevEAP
    $ghOut | ForEach-Object { Say "github" "$_" }
    if ($githubRc -ne 0) { Say "FAIL" "GitHub push exited $githubRc (local backup will still be attempted)" }
    else { Say "OK  " "GitHub updated: $githubRemote/$branch" }
  } elseif (-not $hasGithub -and -not $NoGithub) {
    Say "WARN" "no GitHub remote configured (expected remote '$githubRemote' with a github URL)"
  }

  # 5) media present? Distinguish "drive gone" from "drive here but path wrong" - the second case used
  #    to be reported as the first (console-encoding note above), which sent people hunting a USB that
  #    was already plugged in.
  if (-not (Test-Path -LiteralPath $path)) {
    $qual = ($path -replace '^([A-Za-z]:).*$', '$1')
    $driveOk = $false
    if ($qual -and $qual -ne $path) { $driveOk = Test-Path -LiteralPath ($qual + '\') }
    if ($QuietIfAbsent -and -not $driveOk) {
      Say "SKIP" "backup media not present - local push skipped (GitHub rc=$githubRc; exit follows GitHub)"
      exit $githubRc
    }
    if ($driveOk) {
      Say "FAIL" "drive '$qual' IS mounted but the repo path is missing: '$path'"
      Say "HINT" "the medium was re-formatted/moved, or the path text arrived mangled. Re-create + re-point with: git config publishcenter.backupPath <new path>"
    } else {
      Say "FAIL" "backup media NOT present: '$path' is unreachable. Plug it in and re-run."
      Say "HINT" "if it mounted under a different letter: git config publishcenter.backupPath <new>\path\PublishCenter.git"
    }
    exit 1
  }

  # 6) removable media (exFAT/FAT) records no ownership -> git refuses unless whitelisted.
  #    Add the exact path only; never use '*' (that disables the check repo-wide).
  $safe = (& git config --global --get-all safe.directory 2>$null)
  if ($safe -notcontains $path) {
    & git config --global --add safe.directory $path
    Say "FIX " "added safe.directory exception for the backup path (removable FS has no ownership)"
  }

  # 7) refresh refs/remotes/backup/<branch> so -Check and selfcheck can compare locally.
  #    A missing remote branch (first push) is not an error.
  $prevEAP = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $fetchOut = & git fetch --no-tags $path ("refs/heads/{0}:refs/remotes/backup/{0}" -f $branch) 2>&1
  $fetchRc = $LASTEXITCODE
  $ErrorActionPreference = $prevEAP
  if ($fetchRc -ne 0) { Say "INFO" "no local remote-tracking ref yet for $branch (first push, or branch renamed)" }

  if ($Check) {
    $ahead = (& git rev-list --count "backup/$branch..HEAD" 2>$null)
    if ($LASTEXITCODE -ne 0) { $ahead = '?' }
    Say "OK  " "media present, repo reachable. Unpushed commits ahead of backup/$branch = $ahead  (-Check mode: nothing pushed)"
    exit $githubRc
  }

  # 8) push the current branch + tags.
  #    git writes normal progress ("Everything up-to-date", "-> main") to **stderr**; under
  #    $ErrorActionPreference='Stop' PowerShell turns native stderr into a terminating error, so a
  #    *successful* push used to exit 1 (0923 实测). Relax it just around the push and judge by exit code.
  $before = $head.Substring(0,7)
  $prevEAP = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $pushOut = & git push $path $branch --follow-tags 2>&1
  $pushRc = $LASTEXITCODE
  $ErrorActionPreference = $prevEAP
  $pushOut | ForEach-Object { Say "push" "$_" }
  if ($pushRc -ne 0) { Say "FAIL" "git push exited $pushRc"; exit 1 }

  # refresh the tracking ref after the push (kept for -Check / selfcheck consumers), but judge by the
  # bare repo's OWN pointer: refs/remotes/backup/<branch> is a fetch product, and a rejected
  # non-fast-forward update leaves it stale - that reads as "backup is old" even when the push worked.
  # 1106 实测的另一种假红更常见：并行会话在 push 那几秒里又落一笔，于是拿第 69 行的 HEAD 快照比
  # 必然不等（push 明明成功、脚本却退 1），而 usb_full_refresh 只把它记成表格里一句「git backup rc=1」，
  # 整轮仍退 0——不报错的失败。两处一起改：判据读现指针对现读 HEAD。
  $prevEAP = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  & git fetch --no-tags $path ("refs/heads/{0}:refs/remotes/backup/{0}" -f $branch) 2>&1 | Out-Null
  $after = ([string](& git ls-remote $path "refs/heads/$branch" 2>$null)).Trim()
  $ErrorActionPreference = $prevEAP
  if ($after) { $after = ($after -split "`t")[0] }
  if (-not $after) { $after = ([string](& git rev-parse "backup/$branch" 2>$null)).Trim() }
  $headNow = ([string](& git rev-parse HEAD)).Trim()
  if (-not $headNow) { Say "FAIL" "读不到本机 HEAD＝这条判据本身失效，不猜「已备份」"; exit 1 }
  if (-not $after) { Say "FAIL" "读不到备份裸仓的 $branch 指针（备份位没建好或不可达）；不判「已备份」"; exit 1 }
  $moved = ''
  if ($headNow -ne $head) { $moved = "  (HEAD moved during push: $before -> $($headNow.Substring(0,7)) by a parallel session)" }
  if ($after -eq $headNow) { Say "OK  " "backup is current: $branch = $($headNow.Substring(0,7)) (HEAD at start $before)$moved" }
  else { Say "FAIL" "HEAD $($headNow.Substring(0,7)) != backup $($after.Substring(0,7)) after push - investigate before trusting this backup$moved"; exit 1 }
  if ($githubRc -ne 0) { Say "FAIL" "local backup is current, but GitHub failed (rc=$githubRc)"; exit 1 }
  exit 0
}
finally { Pop-Location }
