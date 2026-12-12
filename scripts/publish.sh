#!/bin/bash
# Builds the site and pushes it to the gh-pages branch (GitHub Pages serves that branch).
# The downloaded data (public/batiments, public/terrain) goes into the site but never into main.
set -euo pipefail
cd "$(dirname "$0")/.."
NODE_BIN="${NODE_BIN:-$HOME/.nvm/versions/node/v24.23.0/bin}"
export PATH="$NODE_BIN:$PATH"
NODE_ENV=production "$NODE_BIN/npx" vite build --logLevel warn
touch dist/.nojekyll
rm -rf .publish && mkdir .publish
cp -R dist/. .publish/
cd .publish
git init -q -b gh-pages
git add -A
git -c core.hooksPath=/dev/null commit -qm "Site build $(date +%Y-%m-%d)"
git push -f "$(git -C .. remote get-url origin)" gh-pages
cd .. && rm -rf .publish
