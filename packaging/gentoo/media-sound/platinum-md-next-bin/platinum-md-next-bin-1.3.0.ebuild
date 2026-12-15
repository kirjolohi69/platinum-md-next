# Copyright 2026 Platinum-MD Next contributors
# Distributed under the terms of the MIT License

EAPI=8

inherit desktop udev unpacker xdg

DESCRIPTION="Record music to NetMD MiniDisc recorders (modernized fork of Platinum-MD)"
HOMEPAGE="https://github.com/kirjolohi69/platinum-md-next"
SRC_URI="https://github.com/kirjolohi69/platinum-md-next/releases/download/v${PV}/Platinum-MD-Next-${PV}-linux-amd64.deb"
S="${WORKDIR}"

LICENSE="MIT GPL-2+ LGPL-2.1+"
SLOT="0"
KEYWORDS="-* ~amd64"
RESTRICT="mirror strip"

RDEPEND="
	app-accessibility/at-spi2-core:2
	dev-libs/expat
	dev-libs/glib:2
	dev-libs/nspr
	dev-libs/nss
	media-libs/alsa-lib
	media-libs/mesa
	net-print/cups
	sys-apps/dbus
	sys-libs/glibc
	virtual/udev
	x11-libs/cairo
	x11-libs/gtk+:3
	x11-libs/libX11
	x11-libs/libXScrnSaver
	x11-libs/libXcomposite
	x11-libs/libXdamage
	x11-libs/libXext
	x11-libs/libXfixes
	x11-libs/libXrandr
	x11-libs/libXtst
	x11-libs/libdrm
	x11-libs/libxcb
	x11-libs/libxkbcommon
	x11-libs/pango
	x11-misc/xdg-utils
	x11-themes/hicolor-icon-theme
"

QA_PREBUILT="*"

src_unpack() {
	unpack_deb ${A}
}

src_install() {
	insinto "/opt/Platinum-MD Next"
	doins -r "opt/Platinum-MD Next/."

	fperms 0755 \
		"/opt/Platinum-MD Next/platinum-md-next" \
		"/opt/Platinum-MD Next/chrome_crashpad_handler" \
		"/opt/Platinum-MD Next/chrome-sandbox" \
		"/opt/Platinum-MD Next/resources/native/bin/netmdcli" \
		"/opt/Platinum-MD Next/resources/native/bin/ffmpeg" \
		"/opt/Platinum-MD Next/resources/native/bin/ffprobe" \
		"/opt/Platinum-MD Next/resources/native/bin/atracdenc" \
		"/opt/Platinum-MD Next/resources/native/bin/cdparanoia"

	dosym "/opt/Platinum-MD Next/platinum-md-next" /usr/bin/platinum-md-next
	domenu usr/share/applications/platinum-md-next.desktop
	doicon -s 256 usr/share/icons/hicolor/256x256/apps/platinum-md-next.png
	udev_dorules usr/lib/udev/rules.d/70-platinum-md-next.rules

	dodoc \
		usr/share/doc/platinum-md-next/CHANGELOG.md \
		usr/share/doc/platinum-md-next/INSTALL.md \
		usr/share/doc/platinum-md-next/RELEASE-NOTES.md \
		usr/share/doc/platinum-md-next/VALIDATION.md \
		usr/share/doc/platinum-md-next/THIRD_PARTY_NOTICES.md
}

pkg_postinst() {
	xdg_pkg_postinst
	udev_reload
	elog "Unplug and reconnect your NetMD recorder once before starting Platinum-MD Next."
}

pkg_postrm() {
	xdg_pkg_postrm
	udev_reload
}
