#!/bin/sh
# keel-test-e2e <ENV_PREFIX> [playwright test arguments]
# Runs an app's end-to-end tests (Firefox, and WebKit as on the iPhone) in Microsoft's Playwright
# image, the same way on a developer's machine and in CI, so both render alike (same browsers, same
# fonts). Playwright's WebKit build also needs Ubuntu's libraries (ICU 74, …), which e.g. Arch
# doesn't have. The image matches the installed Playwright version. Extra arguments go to
# `playwright test` (e.g. --project=iphone, a spec, -g "<test>"). Passes CI and E2E_WORKERS into the
# container, and sets <ENV_PREFIX>_IN_CONTAINER=1 (e.g. to skip what only runs on the host) and
# <ENV_PREFIX>_VERSION.
set -eu
if [ $# -lt 1 ]; then
	echo "usage: keel-test-e2e <ENV_PREFIX> [playwright test arguments]" >&2
	exit 2
fi
prefix=$1
shift
# the app's folder: npm sets it for `npm run` and `npx`, also when called from a subfolder
cd "${npm_config_local_prefix:-.}"
if [ ! -f playwright.config.ts ]; then
	echo "keel-test-e2e: no playwright.config.ts in $PWD (run it from the app's folder)" >&2
	exit 2
fi
version=$(node -p "require('@playwright/test/package.json').version")
# the app's version (keel/updates/vite) is read here: the image may not be able to run git on the
# checkout, and every build would then be "unknown" (updates never seen)
app_version=$(git log -1 --format="%cd %h" --date=format:%Y-%m-%d)
exec docker run --rm --init --ipc=host \
	--user "$(id -u):$(id -g)" --env HOME=/tmp --env CI --env E2E_WORKERS \
	--env "${prefix}_IN_CONTAINER=1" --env "${prefix}_VERSION=$app_version" \
	--volume "$PWD:/work" --workdir /work \
	"mcr.microsoft.com/playwright:v$version-noble" \
	npx playwright test "$@"
