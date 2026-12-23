# Repackages the official Linux .deb release for Nix / NixOS.
# Update `version` and `sha256` after each GitHub release (matching packaging/arch/PKGBUILD).
{
  lib,
  stdenv,
  fetchurl,
  dpkg,
  autoPatchelfHook,
  makeWrapper,
  alsa-lib,
  at-spi2-atk,
  at-spi2-core,
  cairo,
  cups,
  dbus,
  expat,
  glib,
  gtk3,
  libdrm,
  libgbm ? null,
  libGL,
  libxkbcommon,
  mesa,
  nspr,
  nss,
  pango,
  systemd,
  vulkan-loader,
  wayland,
  xdg-utils,
  xorg,
  version ? "1.5.0",
  debSrc ? fetchurl {
    url = "https://github.com/kirjolohi69/platinum-md-next/releases/download/v${version}/Platinum-MD-Next-${version}-linux-amd64.deb";
    sha256 = "025fb0e0700095c8f741d2d21cfdb3c2e7e9a91e82cc0fb1f5a765ada5693948";
  },
}:

stdenv.mkDerivation {
  pname = "platinum-md-next";
  inherit version;
  src = debSrc;

  dontUnpack = true;
  dontBuild = true;
  dontStrip = true;

  nativeBuildInputs = [
    dpkg
    autoPatchelfHook
    makeWrapper
  ];

  buildInputs = [
    stdenv.cc.cc.lib
    alsa-lib
    at-spi2-atk
    at-spi2-core
    cairo
    cups
    dbus
    expat
    glib
    gtk3
    libdrm
    libGL
    libxkbcommon
    mesa
    nspr
    nss
    pango
    systemd
    wayland
    xorg.libX11
    xorg.libXcomposite
    xorg.libXdamage
    xorg.libXext
    xorg.libXfixes
    xorg.libXrandr
    xorg.libxcb
    xorg.libXScrnSaver
    xorg.libXtst
    xorg.libxshmfence
  ] ++ lib.optional (libgbm != null) libgbm;

  installPhase = ''
    runHook preInstall

    mkdir -p work
    dpkg-deb -x "$src" work

    install -d \
      "$out/lib/platinum-md-next" \
      "$out/bin" \
      "$out/share/applications" \
      "$out/share/icons/hicolor/256x256/apps" \
      "$out/lib/udev/rules.d" \
      "$out/share/doc/platinum-md-next"

    cp -a "work/opt/Platinum-MD Next/." "$out/lib/platinum-md-next/"
    chmod -R a+rX "$out/lib/platinum-md-next"
    chmod 0755 "$out/lib/platinum-md-next/chrome-sandbox"

    cp -a work/usr/share/icons/hicolor/256x256/apps/platinum-md-next.png \
      "$out/share/icons/hicolor/256x256/apps/"
    cp -a work/usr/lib/udev/rules.d/70-platinum-md-next.rules \
      "$out/lib/udev/rules.d/"
    cp -a work/usr/share/doc/platinum-md-next/. \
      "$out/share/doc/platinum-md-next/"

    sed \
      -e "s|^Exec=.*|Exec=$out/bin/platinum-md-next %U|" \
      -e "s|^TryExec=.*|TryExec=$out/bin/platinum-md-next|" \
      work/usr/share/applications/platinum-md-next.desktop \
      > "$out/share/applications/platinum-md-next.desktop"

    makeWrapper "$out/lib/platinum-md-next/platinum-md-next" "$out/bin/platinum-md-next" \
      --prefix PATH : "${lib.makeBinPath [ xdg-utils ]}" \
      --suffix LD_LIBRARY_PATH : "${lib.makeLibraryPath [ libGL vulkan-loader wayland systemd ]}" \
      --run 'if [ -n "''${NIXOS_OZONE_WL:-}" ] && [ -n "''${WAYLAND_DISPLAY:-}" ]; then set -- --ozone-platform-hint=auto --enable-features=WaylandWindowDecorations "$@"; fi'

    runHook postInstall
  '';

  preFixup = ''
    addAutoPatchelfSearchPath "$out/lib/platinum-md-next"
    addAutoPatchelfSearchPath "$out/lib/platinum-md-next/resources/native/lib"
  '';

  meta = {
    description = "Record music to NetMD MiniDisc recorders (modernized fork of Platinum-MD)";
    homepage = "https://github.com/kirjolohi69/platinum-md-next";
    license = with lib.licenses; [
      mit
      gpl2Plus
      lgpl21Plus
    ];
    platforms = [ "x86_64-linux" ];
    mainProgram = "platinum-md-next";
  };
}
