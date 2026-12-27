#!/usr/bin/env bash
set -euo pipefail
SCRIPT="$(cd "$(dirname "$0")/.." && pwd)/scripts/upstream-sync.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.invalid GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.invalid
init_fixture() {
  path="$tmp/$1"; mkdir "$path"
  git init --bare -q "$path/origin"
  git init --bare -q "$path/upstream"
  git init -q -b main "$path/dev"
  cd "$path/dev"
  printf 'base\n' > common.txt
  git add .; git commit -qm base
  git push -q "$path/origin" main
  git push -q "$path/upstream" main
  git remote add origin "$path/origin"
  git remote add upstream "$path/upstream"
  git update-ref refs/remotes/origin/main HEAD
  cp /dev/null "$path/result"
}
run_prepare() {
  local retry=false expected_base=""
  if (( $# )); then retry="$1"; fi
  if (( $# > 1 )); then expected_base="$2"; fi
  : > "$path/result"
  bash "$SCRIPT" prepare "$path/upstream" "$path/result" "$retry" "$expected_base"
}
field() { sed -n "s/^$1=//p" "$path/result" | tail -1; }
expect() { [[ "$(field "$1")" == "$2" ]] || { echo "Expected $1=$2; actual: $(cat "$path/result")" >&2; exit 1; }; }
prepare_publish() {
  local base="$(field base)" upstream="$(field upstream)" tree="$(field tree)"
  : > "$path/result"
  bash "$SCRIPT" publish "$path/upstream" "$base" "$upstream" "$tree" "$path/result"
}
upstream_change() {
  git fetch -q upstream main
  git checkout -q -B upstream-work FETCH_HEAD
  mkdir -p "$(dirname "$1")"
  printf '%s\n' "$2" > "$1"; git add .; git commit -qm upstream
  git push -q upstream HEAD:main
  git checkout -q main
}
main_change() {
  git checkout -q main
  printf '%s\n' "$2" > "$1"; git add .; git commit -qm custom
  git push -q origin main
}
published_tip() { git ls-remote origin refs/heads/main | cut -f1; }

init_fixture clean
run_prepare; expect status no-update
main_change custom.txt custom
upstream_change upstream.txt upstream
before="$(published_tip)"
run_prepare; expect status candidate
[[ "$(published_tip)" == "$before" ]]
tree="$(field tree)"; [[ "$(git rev-parse HEAD^{tree})" == "$tree" ]]
prepare_publish; expect status published
tip="$(published_tip)"; [[ "$tip" != "$before" ]]
[[ "$(git show "$tip:custom.txt")" == custom && "$(git show "$tip:upstream.txt")" == upstream ]]
[[ "$(git show -s --format=%T "$tip")" == "$tree" ]]
[[ "$(git show -s --format=%P "$tip" | wc -w)" -eq 2 ]]
echo 'PASS clean/no-update/exact tree'

init_fixture conflict
main_change common.txt custom
upstream_change common.txt upstream
before="$(published_tip)"
run_prepare; expect status blocked; expect reason merge-conflict
base="$(field base)"; up="$(field upstream)"
bash "$SCRIPT" block "$base" "$up" merge-conflict
run_prepare; expect status already-blocked; expect reason merge-conflict
run_prepare true; expect status blocked
[[ "$(published_tip)" == "$before" ]]
upstream_change new.txt changed
run_prepare; expect status blocked
[[ "$(field upstream)" != "$up" ]]
echo 'PASS first conflict/state dedup/manual retry/new upstream'

init_fixture protected
upstream_change .github/workflows/evil.yml change
run_prepare; expect status blocked; expect reason workflow-change
echo 'PASS workflow change blocked'

init_fixture mainrace
upstream_change new.txt upstream
run_prepare; expect status candidate
base="$(field base)"; up="$(field upstream)"; tree="$(field tree)"
main_change local.txt new
before="$(published_tip)"
: > "$path/result"; bash "$SCRIPT" publish "$path/upstream" "$base" "$up" "$tree" "$path/result"
expect status stale; [[ "$(published_tip)" == "$before" ]]
echo 'PASS main race'

init_fixture upstreamrace
upstream_change one.txt upstream
run_prepare; expect status candidate
base="$(field base)"; up="$(field upstream)"; tree="$(field tree)"
upstream_change two.txt latest
before="$(published_tip)"
: > "$path/result"; bash "$SCRIPT" publish "$path/upstream" "$base" "$up" "$tree" "$path/result"
expect status stale; [[ "$(published_tip)" == "$before" ]]
echo 'PASS upstream race'

init_fixture invalidtree
upstream_change one.txt upstream
run_prepare; expect status candidate
base="$(field base)"; up="$(field upstream)"
before="$(published_tip)"; bad="$(git rev-parse "$base^{tree}")"
: > "$path/result"
if bash "$SCRIPT" publish "$path/upstream" "$base" "$up" "$bad" "$path/result"; then echo 'Invalid tested tree accepted' >&2; exit 1; fi
[[ "$(published_tip)" == "$before" ]]
echo 'PASS inconsistent tree rejected'

init_fixture failedtest
upstream_change useful.txt upstream
run_prepare; expect status candidate
base="$(field base)"; up="$(field upstream)"
bash "$SCRIPT" block "$base" "$up" test-failed
run_prepare; expect status already-blocked; expect reason test-failed
git checkout -q main
main_change local.txt fix
run_prepare; expect status candidate
echo 'PASS test failure dedup and main changes retried'

init_fixture stale_trigger
old="$(published_tip)"
main_change local.txt advanced
upstream_change useful.txt update
run_prepare false "$old"; expect status stale
echo 'PASS stale trigger revision skipped'

init_fixture badremote
: > "$path/result"
if bash "$SCRIPT" prepare "$path/does-not-exist" "$path/result" false ""; then echo 'Missing remote was incorrectly treated as unchanged' >&2; exit 1; fi
[[ -z "$(field status)" ]]
echo 'PASS unexpected fetch failure visible'
