#!/usr/bin/env bash
# Read-only. Pass the numeric run ID from a verify/* push to origin.
set -euo pipefail
sha=$(git rev-parse --verify HEAD)
GH_REPO=$(git remote get-url origin)
export GH_REPO
workflow=$(gh api 'repos/{owner}/{repo}/actions/workflows/pa-verify.yml' --jq .id)
run=$(gh run view "${1:?Supply the candidate run ID}" \
  --json headSha,headBranch,event,workflowDatabaseId,status,conclusion,url,jobs)
jq -r '.url, .headSha, .status, (.jobs[] | [.name, .status, .conclusion] | @tsv)' <<< "$run"
jq -e --arg sha "$sha" --argjson workflow "$workflow" '
  .headSha == $sha and .event == "push" and (.headBranch | startswith("verify/")) and
  .workflowDatabaseId == $workflow and .status == "completed" and .conclusion == "success" and
  ([.jobs[].name] | sort) == ["affected","gtd","inbox-zero","toolsmith","workshop"] and
  all(.jobs[]; .conclusion == "success")
' <<< "$run" >/dev/null
changes=$(git status --porcelain)
if [[ -n "$changes" || "$(git rev-parse HEAD)" != "$sha" ]]; then
  echo "The worktree has changes or HEAD moved. Verify the intended clean revision." >&2
  exit 1
fi
