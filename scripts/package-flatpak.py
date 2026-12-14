#!/usr/bin/env python3
"""Build the .flatpak single-file bundle from the finished .deb.

The application payload is copied from the .deb unchanged, so .deb, .rpm, and
.flatpak ship the exact same Electron runtime, native helpers, and licenses.
Needs flatpak, flatpak-builder, and the Freedesktop 25.08 / Electron2 BaseApp
runtimes installed (e.g. from Flathub).
"""
from pathlib import Path
import json
import shutil
import subprocess
import tempfile
from package_support import digest

APP_ID = 'io.github.kirjolohi69.PlatinumMdNext'
FLATHUB_REPO = 'https://flathub.org/repo/flathub.flatpakrepo'

root = Path(__file__).resolve().parent.parent
metadata = json.loads((root / 'package.json').read_text())
version = metadata['version']
deb = root / 'release' / f'Platinum-MD-Next-{version}-linux-amd64.deb'
assert deb.is_file(), 'Run package:deb first.'
output = root / 'release' / f'Platinum-MD-Next-{version}-linux-x86_64.flatpak'
flatpak_dir = root / 'packaging/flatpak'

with tempfile.TemporaryDirectory(prefix='platinum-flatpak-', dir=root / 'release') as folder:
    work = Path(folder)
    stage = work / 'sources'
    stage.mkdir()
    for name in [
        f'{APP_ID}.yml',
        f'{APP_ID}.desktop',
        f'{APP_ID}.metainfo.xml',
        'platinum-md-next.sh',
    ]:
        shutil.copy2(flatpak_dir / name, stage / name)
    shutil.copy2(root / 'static/icons/platinum-md-next.svg', stage / 'platinum-md-next.svg')
    shutil.copy2(deb, stage / 'Platinum-MD-Next.deb')

    repo = work / 'repo'
    build_dir = work / 'build'
    subprocess.run(
        [
            'flatpak-builder',
            '--user',
            '--force-clean',
            '--disable-rofiles-fuse',
            '--default-branch=stable',
            f'--repo={repo}',
            str(build_dir),
            str(stage / f'{APP_ID}.yml'),
        ],
        check=True,
    )
    partial = output.with_suffix('.flatpak.partial')
    try:
        subprocess.run(
            [
                'flatpak',
                'build-bundle',
                str(repo),
                str(partial),
                APP_ID,
                'stable',
                f'--runtime-repo={FLATHUB_REPO}',
            ],
            check=True,
        )
        partial.replace(output)
    finally:
        partial.unlink(missing_ok=True)

print(f'{output}\n{output.stat().st_size:,} bytes\nSHA-256: {digest(output)}')
