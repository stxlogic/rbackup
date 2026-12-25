#!/usr/bin/env bash
set -euo pipefail

version=$(node -p 'require("./package.json").version')
image="src-tauri/target/release/bundle/appimage/rbackup_${version}_amd64.AppImage"
work=$(mktemp -d "$(dirname "$image")/repair.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
offset=$("$image" --appimage-offset)
unsquashfs -quiet -no-progress -o "$offset" -d "$work/root" "$image"

# linuxdeploy-plugin-gtk rewrites every /usr in WebKit to ././. Restore
# host sandbox helpers and mount points, keeping WebKit's own processes
# relative to the AppImage. Equal-length replacements preserve ELF offsets.
webkit="$work/root/usr/lib/libwebkit2gtk-4.1.so.0"
LC_ALL=C sed -z -E -i 's@^\./\.//(bin(/(bwrap|xdg-dbus-proxy))?|(local/)?(lib(64)?|share)|lib/x86_64-linux-gnu)$@/usr/\1@' "$webkit"
for helper in bwrap xdg-dbus-proxy; do
    grep -aFq "/usr/bin/$helper" "$webkit"
done

# Preserve the unsigned runtime and replace the image only after packing succeeds.
mksquashfs "$work/root" "$work/fs" -noappend -all-root -quiet -no-progress -comp gzip
head -c "$offset" "$image" > "$work/image"
cat "$work/fs" >> "$work/image"
chmod --reference="$image" "$work/image"
mv "$work/image" "$image"
