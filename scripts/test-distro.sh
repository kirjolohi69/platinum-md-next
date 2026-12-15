#!/usr/bin/env bash
# Install the built package on another Linux distribution in a container,
# check that the app and its helpers find every library they need, then
# remove it again. Usage: scripts/test-distro.sh <image>
# Needs docker and the packages in release/ (and packaging/arch for Arch).
set -euo pipefail
image="$1"
project_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
deb="$(ls "$project_dir"/release/Platinum-MD-Next-*-linux-amd64.deb)"
rpm="$(ls "$project_dir"/release/Platinum-MD-Next-*-linux-x86_64.rpm)"
setup="${PLATINUM_TEST_SETUP:-}"

# The image mirror refuses requests when too many builds pull at once; wait and try again.
for attempt in 1 2 3 4 5; do
  docker pull -q "$image" >/dev/null && break
  [ "$attempt" = 5 ] && { echo "Could not download $image"; exit 1; }
  sleep $((attempt * 20))
done

docker run --rm -i -e DEBIAN_FRONTEND=noninteractive ${PLATINUM_DOCKER_ARGS:-} \
  -v "$deb:/pkg/app.deb:ro" -v "$rpm:/pkg/app.rpm:ro" -v "$project_dir/packaging/arch:/pkg/arch:ro" \
  -v "$project_dir/packaging/nix:/pkg/nix:ro" -v "$project_dir/flake.nix:/pkg/flake.nix:ro" \
  -v "$project_dir/packaging/gentoo:/pkg/gentoo:ro" \
  ${setup:+-v "$setup:/pkg/setup.sh:ro"} "$image" bash -s <<'EOF'
set -euo pipefail
[ -f /pkg/setup.sh ] && . /pkg/setup.sh
if [ -f /etc/os-release ]; then
  . /etc/os-release
elif command -v nix >/dev/null 2>&1; then
  ID=nixos
  PRETTY_NAME="Nix (NixOS)"
else
  echo "Cannot identify container distribution"; exit 1
fi
echo "== Installing on $PRETTY_NAME"
case "$ID ${ID_LIKE:-}" in
  *debian*|*ubuntu*)
    apt-get update -qq
    apt-get install -y -qq /pkg/app.deb >/tmp/install.log 2>&1 || { tail -30 /tmp/install.log; exit 1; }
    remove() { apt-get remove -y -qq platinum-md-next >/dev/null; } ;;
  *fedora*)
    dnf install -y -q /pkg/app.rpm
    remove() { dnf remove -y -q platinum-md-next; } ;;
  *suse*)
    # openSUSE's download network sometimes refuses a metadata file; try again.
    for attempt in 1 2 3; do zypper --non-interactive --quiet refresh && break; sleep 20; done
    zypper --non-interactive --quiet install --allow-unsigned-rpm /pkg/app.rpm
    remove() { zypper --non-interactive --quiet remove platinum-md-next; } ;;
  *arch*)
    pacman -Syu --noconfirm --needed --quiet base-devel sudo >/dev/null
    useradd -m builder && echo 'builder ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/builder
    install -d -o builder /home/builder/pkg
    cp /pkg/arch/* /pkg/app.deb /home/builder/pkg/ && chown builder /home/builder/pkg/*
    cd /home/builder/pkg
    # Build from the package under test instead of the published release.
    sed -i -e "s|^source=.*|source=(\"app.deb\")|" -e "s|^sha256sums=.*|sha256sums=('$(sha256sum app.deb | cut -d' ' -f1)')|" \
      -e "s|^pkgver=.*|pkgver=0.0.0|" PKGBUILD
    sudo -u builder makepkg -si --noconfirm >/tmp/install.log 2>&1 || { tail -30 /tmp/install.log; exit 1; }
    remove() { pacman -R --noconfirm platinum-md-next-bin >/dev/null; } ;;
  *gentoo*)
    emerge-webrsync -q >/tmp/sync.log 2>&1 || { tail -30 /tmp/sync.log; exit 1; }
    eselect profile set default/linux/amd64/23.0/desktop
    mkdir -p /etc/portage/binrepos.conf /etc/portage/repos.conf /etc/portage/package.accept_keywords /var/cache/distfiles
    cat > /etc/portage/binrepos.conf/gentoobinhost.conf <<'BINHOST'
[gentoobinhost]
priority = 1
sync-uri = https://distfiles.gentoo.org/releases/amd64/binpackages/23.0/x86-64/
BINHOST
    cat >> /etc/portage/make.conf <<'MAKECONF'
FEATURES="${FEATURES} getbinpkg -binpkg-request-signature -sandbox -usersandbox -pid-sandbox -network-sandbox -mount-sandbox"
MAKECONF
    cp -a /pkg/gentoo /var/db/repos/platinum-md-next
    cat > /etc/portage/repos.conf/platinum-md-next.conf <<'REPO'
[platinum-md-next]
location = /var/db/repos/platinum-md-next
auto-sync = no
REPO
    echo 'media-sound/platinum-md-next-bin ~amd64' > /etc/portage/package.accept_keywords/platinum-md-next
    # Build from the package under test instead of the published release.
    cp /pkg/app.deb /var/cache/distfiles/Platinum-MD-Next-0.0.0-linux-amd64.deb
    pkgdir=/var/db/repos/platinum-md-next/media-sound/platinum-md-next-bin
    mv "$pkgdir"/platinum-md-next-bin-*.ebuild "$pkgdir/platinum-md-next-bin-0.0.0.ebuild"
    rm -f "$pkgdir/Manifest"
    ebuild "$pkgdir/platinum-md-next-bin-0.0.0.ebuild" manifest >/dev/null
    emerge --quiet --getbinpkg --binpkg-respect-use=y --jobs=4 media-sound/platinum-md-next-bin >/tmp/install.log 2>&1 || { tail -60 /tmp/install.log; exit 1; }
    remove() { emerge --quiet --unmerge media-sound/platinum-md-next-bin >/dev/null; } ;;
  *nixos*)
    nix_flags=(--extra-experimental-features 'nix-command flakes' --option sandbox false)
    mkdir -p /tmp/flake/packaging/nix
    # Avoid GitHub's anonymous API rate limit on CI runners by using NixOS's official channel mirror.
    flake_text="$(</pkg/flake.nix)"
    printf '%s\n' "${flake_text//github:NixOS\/nixpkgs\/nixos-26.11/https://channels.nixos.org/nixos-26.11/nixexprs.tar.xz}" > /tmp/flake/flake.nix
    cp /pkg/nix/* /tmp/flake/packaging/nix/
    nix "${nix_flags[@]}" flake show path:/tmp/flake >/dev/null
    out="$(nix "${nix_flags[@]}" build --no-link --print-out-paths --impure --expr '
      let
        flake = builtins.getFlake "path:/tmp/flake";
        pkgs = import flake.inputs.nixpkgs { system = "x86_64-linux"; };
      in pkgs.callPackage /tmp/flake/packaging/nix/package.nix {
        debSrc = /pkg/app.deb;
        version = "0.0.0";
      }
    ')"
    glibc_bin="$(nix "${nix_flags[@]}" build --no-link --print-out-paths --impure --expr '
      (import (builtins.getFlake "path:/tmp/flake").inputs.nixpkgs { system = "x86_64-linux"; }).glibc.bin
    ')"
    test -x "$out/bin/platinum-md-next"
    test -f "$out/share/applications/platinum-md-next.desktop"
    test -f "$out/lib/udev/rules.d/70-platinum-md-next.rules"
    app="$out/lib/platinum-md-next"
    ldd_out="$("$glibc_bin/bin/ldd" "$app/platinum-md-next")"
    case "$ldd_out" in *'not found'*) echo "Missing desktop libraries:"; echo "$ldd_out"; exit 1 ;; esac
    export LD_LIBRARY_PATH="$app/resources/native/lib" LC_ALL=C
    for helper in 'netmdcli help' 'ffmpeg -version' 'ffprobe -version' 'atracdenc -h' 'cdparanoia -V'; do
      set -- $helper
      "$app/resources/native/bin/$1" "${@:2}" >/dev/null 2>&1 || { echo "Helper failed: $helper"; "$app/resources/native/bin/$1" "${@:2}" 2>&1; exit 1; }
    done
    echo "App and helpers: all libraries found"
    echo "== Passed on $PRETTY_NAME"
    exit 0 ;;
  *) echo "Unsupported test image: $ID"; exit 1 ;;
esac

app='/opt/Platinum-MD Next'
test -x /usr/bin/platinum-md-next
test -f /usr/share/applications/platinum-md-next.desktop
test -f /usr/lib/udev/rules.d/70-platinum-md-next.rules || test -f /lib/udev/rules.d/70-platinum-md-next.rules
missing="$(ldd "$app/platinum-md-next" | grep 'not found' || true)"
[ -z "$missing" ] || { echo "Missing desktop libraries:"; echo "$missing"; exit 1; }
export LD_LIBRARY_PATH="$app/resources/native/lib" LC_ALL=C
for helper in 'netmdcli help' 'ffmpeg -version' 'ffprobe -version' 'atracdenc -h' 'cdparanoia -V'; do
  set -- $helper
  "$app/resources/native/bin/$1" "${@:2}" >/dev/null 2>&1 || { echo "Helper failed: $helper"; "$app/resources/native/bin/$1" "${@:2}" 2>&1 | tail -5; exit 1; }
done
echo "App and helpers: all libraries found"
remove
test ! -e /usr/bin/platinum-md-next
test ! -e "$app"
echo "== Passed on $PRETTY_NAME"
EOF
