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

# Preserve the unsigned runtime and replace the image only after packing succeeds.
mksquashfs "$work/root" "$work/fs" -noappend -all-root -quiet -no-progress -comp gzip
head -c "$offset" "$image" > "$work/image"
cat "$work/fs" >> "$work/image"
chmod --reference="$image" "$work/image"

# Check the repacked payload without requiring user namespaces on the runner.
offset=$("$work/image" --appimage-offset)
unsquashfs -o "$offset" -cat "$work/image" usr/lib/libwebkit2gtk-4.1.so.0 > "$work/packed-webkit"
for path in /usr/bin/{bwrap,xdg-dbus-proxy} /usr/{bin,lib,lib/x86_64-linux-gnu,share} ././/lib/x86_64-linux-gnu/webkit2gtk-4.1; do
    if ! LC_ALL=C grep -azFxq "$path" "$work/packed-webkit"; then
        echo "Missing WebKit path in repacked AppImage: $path" >&2
        exit 1
    fi
done
mv "$work/image" "$image"
