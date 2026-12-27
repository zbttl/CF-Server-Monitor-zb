#!/usr/bin/env bash
# Upstream sync plumbing. Validation may run this with a read-only token;
# publication re-fetches both refs and independently reconstructs the tested tree.
set -euo pipefail

state_ref=refs/heads/automation/upstream-sync-state
main_ref=refs/heads/main
author='github-actions[bot]'
author_email='41898282+github-actions[bot]@users.noreply.github.com'

die() { echo "ERROR: $*" >&2; exit 1; }
is_sha() { [[ "$1" =~ ^[0-9a-f]{40}$ ]]; }
is_reason() {
  case "$1" in
    merge-conflict|workflow-change|dependency-install-failed|test-failed|build-failed|pages-build-failed) return 0;;
    *) return 1;;
  esac
}
emit() { printf '%s=%s\n' "$1" "$2" >> "$output"; }
remote_tip() {
  local result sha ref
  result="$(git ls-remote "$1" "$2")" || die "Unable to inspect remote ref: $2"
  if [[ -z "$result" ]]; then return 0; fi
  read -r sha ref <<< "$result"
  is_sha "$sha" && [[ "$ref" == "$2" ]] || die "Unexpected remote ref: $2"
  printf '%s\n' "$sha"
}
fetch_main_and_upstream() {
  git fetch --no-tags origin "$main_ref" >&2
  base="$(git rev-parse 'FETCH_HEAD^{commit}')"
  git fetch --no-tags "$upstream_url" "$main_ref" >&2
  upstream="$(git rev-parse 'FETCH_HEAD^{commit}')"
}
read_state() {
  state_tip="$(remote_tip origin "$state_ref")"
  marker=''
  if [[ -z "$state_tip" ]]; then return; fi
  git fetch --no-tags origin "$state_ref" >&2
  state_tip="$(git rev-parse 'FETCH_HEAD^{commit}')"
  marker="$(git show "$state_tip:result")"
  local old_base old_upstream old_reason extra
  read -r old_base old_upstream old_reason extra <<< "$marker"
  is_sha "$old_base" && is_sha "$old_upstream" && is_reason "$old_reason" && [[ -z "$extra" ]] &&
    [[ "$marker" == "$old_base $old_upstream $old_reason" ]] || die 'Malformed sync state; refusing to suppress errors'
}
commit_tree() {
  git -c user.name="$author" -c user.email="$author_email" commit-tree "$@"
}
make_merge_tree() {
  local result rc
  if result="$(git merge-tree --write-tree "$base" "$upstream")"; then
    # A successful merge-tree emits precisely its tree object ID.
    is_sha "$result" || die 'Unexpected merge-tree output'
    tree="$result"
  else
    rc=$?
    printf '%s\n' "$result" >&2
    # Git documents exit 1 as a merge conflict; other statuses are infrastructure failures.
    if [[ "$rc" -eq 1 ]]; then return 1; fi
    die "git merge-tree failed unexpectedly (exit $rc)"
  fi
}
protected_change() {
  local rc
  if git diff --quiet "$base" "$tree" -- .github/workflows scripts/upstream-sync.sh test/upstream-sync.test.sh; then
    return 1
  else
    rc=$?
    [[ "$rc" -eq 1 ]] || die "git diff failed (exit $rc)"
    return 0
  fi
}
prepare() {
  upstream_url="$1"; output="$2"; force_retry="$3"
  local expected_base="$4"
  if [[ -n "$expected_base" ]]; then is_sha "$expected_base" || die "Invalid workflow base SHA"; fi
  [[ "$force_retry" == true || "$force_retry" == false ]] || die 'force_retry must be true or false'
  fetch_main_and_upstream
  emit base "$base"; emit upstream "$upstream"
  if [[ -n "$expected_base" && "$base" != "$expected_base" ]]; then
    emit status stale
    return
  fi
  local rc
  if git merge-base --is-ancestor "$upstream" "$base"; then
    emit status no-update
    return
  else
    rc=$?
    [[ "$rc" -eq 1 ]] || die "git merge-base failed (exit $rc)"
  fi
  read_state
  if [[ "$force_retry" != true && "$marker" == "$base $upstream "* ]]; then
    emit status already-blocked
    emit reason "$(printf '%s\n' "$marker" | cut -d' ' -f3)"
    return
  fi
  if ! make_merge_tree; then
    emit status blocked; emit reason merge-conflict
    return
  fi
  if protected_change; then
    emit status blocked; emit reason workflow-change
    return
  fi
  local candidate
  candidate="$(commit_tree "$tree" -p "$base" -p "$upstream" -m "Merge upstream for validation")"
  git checkout --detach "$candidate" >&2
  emit tree "$tree"; emit status candidate
}
publish() {
  upstream_url="$1"; local expected_base="$2" expected_upstream="$3" expected_tree="$4"; output="$5"
  is_sha "$expected_base" && is_sha "$expected_upstream" && is_sha "$expected_tree" || die 'Invalid validation object ID'
  fetch_main_and_upstream
  if [[ "$base" != "$expected_base" || "$upstream" != "$expected_upstream" ]]; then
    emit status stale
    return
  fi
  make_merge_tree || die 'Previously validated merge now conflicts'
  [[ "$tree" == "$expected_tree" ]] || die 'Reconstructed tree differs from tested tree'
  if protected_change; then die 'Protected workflow/sync code changed; publication refused'; fi
  local candidate
  candidate="$(commit_tree "$tree" -p "$base" -p "$upstream" -m "Merge upstream CF-Server-Monitor ($upstream)")"
  local actual_base actual_upstream
  actual_base="$(remote_tip origin "$main_ref")"
  actual_upstream="$(remote_tip "$upstream_url" "$main_ref")"
  if [[ "$actual_base" != "$base" || "$actual_upstream" != "$upstream" ]]; then
    emit status stale
    return
  fi
  # No force push. If main changes between the check and push, Git rejects divergence.
  git push origin "$candidate:$main_ref"
  emit status published; emit commit "$candidate"
}
block() {
  local blocked_base="$1" blocked_upstream="$2" reason="$3"
  is_sha "$blocked_base" && is_sha "$blocked_upstream" && is_reason "$reason" || die 'Invalid block marker'
  read_state
  local new_marker="$blocked_base $blocked_upstream $reason"
  if [[ "$marker" == "$new_marker" ]]; then return; fi
  local blob marker_tree new_tip
  blob="$(printf '%s\n' "$new_marker" | git hash-object -w --stdin)"
  marker_tree="$(printf '100644 blob %s\tresult\n' "$blob" | git mktree)"
  if [[ -n "$state_tip" ]]; then
    new_tip="$(commit_tree "$marker_tree" -p "$state_tip" -m "Record upstream sync blocker")"
  else
    new_tip="$(commit_tree "$marker_tree" -m "Record upstream sync blocker")"
  fi
  # Append-only marker history, isolated from main. No force.
  git push origin "$new_tip:$state_ref"
}
case "$1" in
  prepare) shift; [[ "$#" -eq 4 ]] || die 'prepare arguments'; prepare "$@";;
  publish) shift; [[ "$#" -eq 5 ]] || die 'publish arguments'; publish "$@";;
  block) shift; [[ "$#" -eq 3 ]] || die 'block arguments'; block "$@";;
  *) die 'Expected prepare, publish, or block';;
esac
