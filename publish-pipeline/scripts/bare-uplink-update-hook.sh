#!/bin/sh
# WBOPS-UPLINK-GUARD (1103) -- update hook for customer uplink bare repos.
#
# WHY: on 2026-11-03 the COMPANY repo was force-pushed into the example_d uplink
# bare repo (wbops\example_d\WorkbuddyWorkSpace-ExampleD.git) at ~09:40 and hand-
# reverted at ~09:52. Two unrelated histories kept clobbering refs/heads/main;
# only luck (a surviving bundle + a manual revert) kept the customer ledger.
# The clobber always comes from the wrong author identity, so this hook refuses
# any main update whose tip is not authored by the machine that owns the repo.
#
# SCOPE: machine = the wbops\<machine>\ directory this bare repo lives in; the
# owning machine's commits carry author email *@<machine>.client. The /bundle
# HTTP route fetches server-side and never runs hooks (it stays machine-scoped
# by the PUT path + per-machine token by design). This hook therefore guards the
# only remaining path: direct pushes from a human/agent with filesystem access
# (git push / receive-pack). Deletion of main is refused outright.
#
# Install: publish-pipeline\scripts\install_bare_uplink_guard.ps1 (idempotent).
# Verify:  publish-pipeline\scripts\check_bare_uplink_guard.js (selfcheck 1am).

refname="$1"
new="$3"
zero="0000000000000000000000000000000000000000"

# Only main is the uplink ledger; other refs are not ours to police here.
[ "$refname" = "refs/heads/main" ] || exit 0

# hooks run with cwd = the bare repo dir: wbops\<machine>\<name>.git
machine=$(basename "$(dirname "$(pwd)")")

if [ "$new" = "$zero" ]; then
  echo "WBOPS-UPLINK-GUARD: refuse to delete refs/heads/main on the '$machine' uplink bare repo." >&2
  exit 1
fi

# quarantined objects are visible to this child git via GIT_QUARANTINE_PATH
ae=$(git log -1 --format=%ae "$new" 2>/dev/null)

case "$ae" in
  *@"$machine".client)
    exit 0
    ;;
esac

echo "WBOPS-UPLINK-GUARD: refuse main update on the '$machine' uplink bare repo." >&2
echo "  tip author email '$ae' does not match *@$machine.client." >&2
echo "  公司机仓库禁止推进客户上行裸仓（1103 事故）；恢复/seed 请用该机自己的 bundle。" >&2
exit 1
