#!/usr/bin/env bash
# Makes the .deb and the AppImage from a release build. Needs Bun, dpkg-dev, squashfs-tools, patchelf and curl.
#
#   cargo build --release && packaging/linux/package.sh [output folder]
set -euo pipefail
umask 022

here=$(cd "$(dirname "$0")" && pwd)
desktop=$(cd "$here/../.." && pwd)
name=paper-aero-desktop
id=aero.paper.app
binary=${CARGO_TARGET_DIR:-$desktop/target}/release/$name
output=${1:-$desktop/target/packages}
mkdir -p "$output"
output=$(cd "$output" && pwd)
version=$("$binary" --version | cut -d' ' -f2)
architecture=$(dpkg --print-architecture)
machine=$(uname -m)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
"$here/../computer.sh" "$work/paper-aero-computer"

# The files both packages hold, under usr/.
stage() {
  local usr=$1/usr
  install -Dm755 "$binary" "$usr/bin/$name"
  strip --strip-unneeded "$usr/bin/$name"
  # Stripping this one would cut off the code at its end.
  install -Dm755 "$work/paper-aero-computer" "$usr/bin/paper-aero-computer"
  install -Dm644 "$here/$id.desktop" "$usr/share/applications/$id.desktop"
  for size in 192 512; do
    install -Dm644 "$desktop/assets/icon/icon-$size.png" "$usr/share/icons/hicolor/${size}x$size/apps/$id.png"
  done
  for font in LATO JETBRAINS-MONO; do
    install -Dm644 "$desktop/assets/fonts/$font-OFL.txt" "$usr/share/doc/$name/$font-OFL.txt"
  done
}

make_deb() {
  local root=$work/debian/$name
  stage "$root"
  printf 'Source: %s\n\nPackage: %s\nArchitecture: any\n' "$name" "$name" >"$work/debian/control"
  local linked
  linked=$(cd "$work" && dpkg-shlibdeps -O "-edebian/$name/usr/bin/$name" | sed -n 's/^shlibs:Depends=//p')
  [ -n "$linked" ]
  mkdir "$root/DEBIAN"
  # Vulkan and Wayland are opened while running, so dpkg-shlibdeps can't see them.
  cat >"$root/DEBIAN/control" <<EOF
Package: $name
Version: $version
Architecture: $architecture
Maintainer: Paper Aero <zubair-io@users.noreply.github.com>
Installed-Size: $(du -sk "$root/usr" | cut -f1)
Depends: $linked, libvulkan1, libwayland-client0
Recommends: bubblewrap, mesa-vulkan-drivers | vulkan-icd, xdg-desktop-portal, xdg-utils
Section: net
Priority: optional
Homepage: https://github.com/zubair-io/paper-aero
Description: Paper Aero for the desktop
 The one conversation as a desktop app. It connects to a Paper Aero home,
 on this computer or another one.
EOF
  dpkg-deb --root-owner-group --build "$root" "$output/${name}_${version}_$architecture.deb"
}

# The small program at the front of an AppImage that mounts and starts it.
fetch_runtime() {
  local release=20251108 sum
  case $machine in
    x86_64) sum=2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d ;;
    *) echo "no AppImage runtime is pinned for $machine" >&2; return 1 ;;
  esac
  curl -fsSL --retry 3 -o "$work/runtime" \
    "https://github.com/AppImage/type2-runtime/releases/download/$release/runtime-$machine"
  echo "$sum  $work/runtime" | sha256sum --check --quiet
}

make_appimage() {
  local app=$work/AppDir
  local image=$output/Paper-Aero-$version-$machine.AppImage
  stage "$app"
  # Not every desktop has these installed. The rest (libc, libxcb, Vulkan, Wayland) must be the system's own.
  local library path
  mkdir "$app/usr/lib"
  for library in libxkbcommon.so.0 libxkbcommon-x11.so.0 libxcb-xkb.so.1; do
    path=$(ldd "$binary" | awk -v library="$library" '$1 == library { print $3 }')
    install -m644 "$path" "$app/usr/lib/$library"
    patchelf --set-rpath '$ORIGIN' "$app/usr/lib/$library"
  done
  for library in libxkbcommon0 libxkbcommon-x11-0 libxcb-xkb1; do
    install -Dm644 "/usr/share/doc/$library/copyright" "$app/usr/share/doc/$library/copyright"
  done
  patchelf --set-rpath '$ORIGIN/../lib' "$app/usr/bin/$name"
  ln -s "usr/bin/$name" "$app/AppRun"
  ln -s "usr/share/applications/$id.desktop" "$app/$id.desktop"
  ln -s "usr/share/icons/hicolor/512x512/apps/$id.png" "$app/$id.png"
  ln -s "$id.png" "$app/.DirIcon"
  fetch_runtime
  mksquashfs "$app" "$work/image" -root-owned -noappend -comp zstd -quiet -no-progress
  cat "$work/runtime" "$work/image" >"$image"
  chmod 755 "$image"
}

make_deb
make_appimage
ls -l "$output"
