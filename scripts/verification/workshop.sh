#!/usr/bin/env bash
set -euo pipefail

export BB_REVIEW_APP_ROOT="$(npm root -g)/bb-app"
export BB_REVIEW_CHECKLIST_ROOT="$PWD/checklist-source/plugins/checklist"
export BB_REVIEW_ARTIFACTS="$RUNNER_TEMP/workshop-shots"
npm ci --include=dev --prefix "$BB_REVIEW_CHECKLIST_ROOT"
npm --prefix "$BB_REVIEW_CHECKLIST_ROOT" run build

export NODE_PATH="$RUNNER_TEMP/browser/node_modules"
npm install --prefix "$RUNNER_TEMP/browser" playwright@1.60.0
"$NODE_PATH/.bin/playwright" install --with-deps --no-shell chromium
export BB_REVIEW_CHROME="$(node -p "require('playwright').chromium.executablePath()")"
node plugins/inbox-zero/test/rendered-review.mjs --topics
