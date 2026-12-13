#!/bin/sh
# Copies the mod, its opener and the Flow layout into the Herdr app's folder and checks them.
set -e
here=$(cd "$(dirname "$0")" && pwd)
app="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
dest="$app/mods/flow"
mkdir -p "$dest" "$app/mods/flow-open" "$app/layouts"
rsync -a --delete --exclude 'gpui-kit.d.ts' --exclude 'jsconfig.json' "$here/mod/" "$dest/"
rsync -a --delete "$here/open/" "$app/mods/flow-open/"
cmp -s "$here/layout/flow.json" "$app/layouts/flow.json" || cp "$here/layout/flow.json" "$app/layouts/flow.json"
herdr-app check "$dest"
herdr-app check "$app/mods/flow-open"
ls "$app"/*.error 2>/dev/null && exit 1
echo "installed: $dest"
