#!/bin/sh
# Runs the end-to-end tests (Firefox, and WebKit as on the iPhone) in Microsoft's Playwright image,
# as the apps do. Extra arguments go to `playwright test` (e.g. --project=iphone, -g "<test>").
set -eu
cd "$(dirname "$0")/.."
version=$(node -p "require('@playwright/test/package.json').version")
# the demo's version (src/updates/vite.js) is read here: the image may not be able to run git on
# the checkout, and every build would then be "unknown" (updates never seen)
app_version=$(git log -1 --format="%cd %h" --date=format:%Y-%m-%d)
exec docker run --rm --init --ipc=host \
	--user "$(id -u):$(id -g)" --env HOME=/tmp --env CI --env KEEL_DEMO_VERSION="$app_version" \
	--volume "$PWD:/work" --workdir /work \
	"mcr.microsoft.com/playwright:v$version-noble" \
	npx playwright test "$@"
