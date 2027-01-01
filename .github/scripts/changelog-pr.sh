#!/usr/bin/env bash
# The changelog commit of a release, through a pull request (publish.yml → job `changelog`).
#
# main only takes pull requests whose checks passed (.github/rulesets/main.json). After a release, "## Unreleased" in
# CHANGELOG.md / CHANGELOG.ko.md is renamed to the version (scripts/release-notes.mjs); that commit goes in like any
# other change:
#   branch changelog/v<version> → pull request → the workflows with a required check run on its commit → their results
#   written on the commit → merge (squash) → branch deleted
#
# Why the results are written by hand: a push or pull request made with the workflow's GITHUB_TOKEN starts no
# workflow, and runs started with workflow_dispatch are not counted as a pull request's checks. So the workflows are
# started here on the branch, and once each passed, a commit status per required check points to the run that passed on
# that very commit. A required check missing here would keep the pull request open for good: test/workflows.test.ts
# compares `checks` below with the ruleset.
#
# If anything stops it (main moved on, a check failed), the pull request stays open: close and reopen it to run the
# checks the usual way, then merge it.
#
# Needs: VERSION, GH_TOKEN, GITHUB_REPOSITORY; permissions contents/pull-requests/actions/statuses: write.
set -euo pipefail
: "${VERSION:?}" "${GH_TOKEN:?}" "${GITHUB_REPOSITORY:?}"
repo="$GITHUB_REPOSITORY"
branch="changelog/v$VERSION"

node scripts/release-notes.mjs "$VERSION" "${RUNNER_TEMP:-/tmp}/notes.md"
if git diff --quiet -- CHANGELOG.md CHANGELOG.ko.md; then
  echo "nothing under Unreleased: no changelog commit"
  exit 0
fi

git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git switch -c "$branch"
git add CHANGELOG.md CHANGELOG.ko.md
git commit -q -m "Changelog: v$VERSION"
git fetch -q origin main
git rebase -q origin/main
git push -q --force origin "$branch"
sha=$(git rev-parse HEAD)

pr=$(gh api "repos/$repo/pulls" \
  -f title="Changelog: v$VERSION" -f head="$branch" -f base=main \
  -f body="The notes of v$VERSION moved under its number in CHANGELOG.md and CHANGELOG.ko.md. Opened by the Publish workflow, which merges it once the required checks passed on it." \
  --jq .number)
echo "pull request #$pr for $sha"

# workflow → the required checks it stands for
declare -A checks=([ci.yml]="test lint ui" [visual.yml]="visual" [perf.yml]="perf")
for wf in "${!checks[@]}"; do gh workflow run "$wf" --ref "$branch"; done

for wf in "${!checks[@]}"; do
  id=""
  for _ in $(seq 60); do
    id=$(gh api "repos/$repo/actions/workflows/$wf/runs?event=workflow_dispatch&head_sha=$sha" --jq '.workflow_runs[0].id // empty')
    [ -n "$id" ] && break
    sleep 5
  done
  [ -n "$id" ] || { echo "::error::$wf did not start on $branch"; exit 1; }
  # wait for it to end
  while :; do
    read -r status conclusion < <(gh api "repos/$repo/actions/runs/$id" --jq '"\(.status) \(.conclusion)"')
    [ "$status" = completed ] && break
    sleep 20
  done
  url="https://github.com/$repo/actions/runs/$id"
  if [ "$conclusion" != success ]; then
    echo "::error::$wf ended with $conclusion on $branch: $url — pull request #$pr stays open"
    exit 1
  fi
  for ctx in ${checks[$wf]}; do
    gh api "repos/$repo/statuses/$sha" -f state=success -f context="$ctx" -f target_url="$url" \
      -f description="passed on this commit (run started by Publish)" >/dev/null
  done
  echo "$wf passed: $url"
done

gh api -X PUT "repos/$repo/pulls/$pr/merge" -f merge_method=squash -f sha="$sha" \
  -f commit_title="Changelog: v$VERSION [skip ci]" -f commit_message="" >/dev/null
gh api -X DELETE "repos/$repo/git/refs/heads/$branch" >/dev/null || true
echo "merged pull request #$pr"
