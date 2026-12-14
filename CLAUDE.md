# Platinum-MD Next: project notes

Read this first. It is the project's memory between sessions (handed off from Claude to Gemini on 2026-12-13).

## The project

Linux desktop app (Electron + Vue) for recording music to NetMD MiniDisc recorders. Fork of Platinum-MD by Gavin Benda. Owned by **kirjolohi69** (Roope K.), who is not a programmer: explain things in plain language, avoid jargon, and say what they need to click or do. Built mainly for a family member of the owner; the owner tests on **Linux Mint 22.3 with a Sony MZ-N910**.

Decisions already made (do not reopen without the owner asking):
- **Linux only.** No Windows/macOS ports (Web MiniDisc Pro already serves those users).
- **No Hi-MD.** Neither the owner nor the family member has Hi-MD hardware.
- Broad Linux support through distro packages plus Flatpak rather than an AppImage: `.deb` (Debian 12+, Ubuntu 22.04+, Mint 21+), `.rpm` (Fedora, openSUSE), `.flatpak` (`packaging/flatpak/`, attached starting with the next release; requires a one-time host udev rule), `packaging/arch/PKGBUILD`, `flake.nix` + `packaging/nix/package.nix` (NixOS, with `nixosModules.default` for udev rules), and `packaging/gentoo/` (Gentoo glibc `-bin` ebuild). Not on the AUR yet: the owner has no AUR account (new registrations were closed); publish there once they can.
- README first line is the owner's AI disclaimer (centered); keep the wording exact. LICENSE keeps both copyright lines (Gavin Benda 2019; `kirjolohi69 (Roope K.)` 2026). Never add the owner's full name or email anywhere.

## Layout

- `app/` Electron main process. `service.cjs` is the core: every recorder action goes through `NetMdService.operation()` (one at a time) and every write is **verified by reading the disc back**.
- Recording (`upload()` in `service.cjs`) is a pipeline: CD reads/file conversions run one at a time and at most one track ahead of the track being sent; encoding overlaps the next read; check-disc, send and verify stay strictly sequential. Stop or any error aborts background work (AbortSignal) and leaves unsent tracks queued.
- `ui/` Vue 3 interface (`App.vue`), built by Vite into `dist/ui/`.
- `app/preload.cjs` is the only bridge to the sandboxed page; `main.cjs` validates IPC senders and inputs.
- Everything is built on **Ubuntu 22.04** (glibc 2.35), the oldest supported system; `package-deb.py` fails if any bundled program needs a newer glibc/libstdc++. Native helpers (`netmdcli`, `ffmpeg`, `atracdenc`, `cdparanoia`) are built from pinned sources in `packaging/native/` by `scripts/build-native.sh`; their bundled libraries are pinned jammy packages in `linux-runtime.json` (regenerate with `scripts/resolve-runtime.py` after security updates; Ubuntu deletes superseded update versions, so the build fails with a 404 in `fetch-runtime.py` until it is rerun). `package-rpm.py` and `package-flatpak.py` turn the finished `.deb` into `.rpm` and `.flatpak`. `netmdcli` comes from linux-minidisc plus `packaging/native/netmd-diagnostics.patch` (apply with `patch -p1`, not `git apply`).
- `test/modern/*.test.cjs` is the Node test suite; `test/native/` holds the C protocol tests.
- `docs/`: `CHANGELOG.md`, `RELEASE_<version>.md`, `INSTALL.md`, `PUBLISHING.md`, `VALIDATION.md` (hardware history), `KNOWN_ISSUES.md`, `CD_METADATA.md`.

## Checks

- Fast, run before every push: `npm test` and `npm run build`.
- Full (native build, `.deb`/`.rpm`/`.flatpak`, install, sandboxed desktop smoke test on both `.deb` and `.flatpak`, then `scripts/test-distro.sh` installing on Debian 12/13, Ubuntu 22.04/24.04, Fedora, openSUSE Tumbleweed/Leap, Arch, NixOS and Gentoo) runs in GitHub Actions on every push and PR. Only merge when it is green. Container images in CI come from `mirror.gcr.io` (Docker Hub rate-limits).
- Nobody but the owner can test with a real recorder. Say clearly what was and wasn't tested.

## Safety rules (the app must never damage a user's MiniDisc)

- Never retry a write automatically. Verify every write by reading the disc back; on any mismatch, stop and explain.
- Group information lives inside the raw disc title (`0;Title//1-3;Group//`). `netmdcli settitle` overwrites the whole title. Since 1.2.0 the patched `netmdcli` reports it as `rawTitle`, and `app/groups.cjs` parses/rewrites it. Track commands (`send`, `move`, `delete`, `rename`) never touch it, so after a move the app checks `rawTitle` is unchanged, writes the adjusted line with `settitle` (max 255 bytes), and reads it back. Deleting several tracks verifies each delete (and the unchanged `rawTitle`) before the next, then writes the groups once at the end (since 1.3.0, for speed); after a partial failure it writes them for the deleted tracks only if the disc reads back exactly as last verified. Discs whose line is not printable ASCII or not fully understood stay read-only for move/delete/disc rename (`groupsEditable: false`).
- The MZ-N910 can answer late right after a change. netmdcli exits 3 only when nothing reached the recorder; `NetMdService.netmd()` retries once only then. After any other failed change, `NetMdService.change()` re-reads the disc and accepts the result only if it is exactly the intended one; commands are never repeated.
- Upstream libnetmd bugs fixed in the patch: `netmd_move_track` sent the move twice; `netmd_set_disc_title` wrote with a guessed old length after a failed read. Expect more such bugs: verify on hardware.
- Changes to recording, disc editing, USB or the native patch need the owner's spare-disc hardware test before a release.

## Workflow

- Work on a branch, open a PR to `main`, merge once Actions is green. The owner has authorized full repository management, including merging and publishing releases (see `docs/PUBLISHING.md`); publishing builds the tag and attaches the `.deb`, `.rpm` and `.flatpak`.
- New version: bump `package.json` + `package-lock.json` (`npm version X --no-git-tag-version`), the fallback in `ui/App.vue`, `docs/INSTALL.md`, and the release entry in `packaging/flatpak/io.github.kirjolohi69.PlatinumMdNext.metainfo.xml`; write `docs/RELEASE_X.md`, add it to the top of `docs/CHANGELOG.md`, and point `releaseNotes` in `package.json` at it. Keep `debianEpoch: 1`.
- The README's user-facing parts (download, requirements, tested-with) describe the **latest published release**, never unreleased work. Apply README updates right after publishing a release (and update `packaging/arch/PKGBUILD`, `packaging/nix/package.nix`, and `packaging/gentoo/` to the released `.deb` checksums).
- Public comments on GitHub are visible to everyone: be friendly and short.

## Autonomy (agreed with the owner, updated 2026-12-14)

The owner has granted permission to fully manage the repository, including: triaging, labeling and replying to Issues; fixing bugs and adding improvements or packaging support in PRs; merging green PRs and dependency updates (including GitHub Actions and major updates once verified); and publishing new GitHub Releases along with post-release updates.

Still ask the owner first for:
- **Real-hardware testing** before publishing any release that changes recording, disc editing, USB access, the native helper, or major desktop-runtime upgrades (such as an Electron major version bump). Tell the owner clearly what to test on a spare MiniDisc and wait for confirmation.
- Reopening decided project boundaries (Linux-only, no Hi-MD, AI disclaimer in README, LICENSE copyright lines, and never publishing the owner's full name or private email).

## Open work

- Groups: rename/delete/move on grouped discs is hardware-tested. Creating, renaming and removing groups (disc panel **Group**, group-heading **Rename**/**Ungroup**, and `groupName` when recording) was added for 1.2.0; recording into a new group passed the owner's hardware test. Not yet tried on hardware: grouping a disc with no title (writes `0;//1-3;Name//`, as libnetmd does).
- "Does my recorder work?" issue form and a compatibility table.
- 1.3.0 was published on 2026-12-01 (hardware-tested the same day). The first release build failed because archive.ubuntu.com now refuses Python's default user agent; build downloads go through `package_support.fetch()` since then.
- After each release: update `pkgver` + `sha256sums` in `packaging/arch/PKGBUILD`, `version` + `sha256` in `packaging/nix/package.nix`, and the ebuild version + `Manifest` in `packaging/gentoo/media-sound/platinum-md-next-bin/` to the released `.deb`. On the next release (first with `.flatpak` attached), also add `.flatpak` to `README.md`'s Download line.
- Open major Dependabot PRs: `#2` (`actions/checkout` 7), `#35` (`actions/setup-node` 7), `#42` (`electron` 45 — test on Linux Mint desktop before releasing with it).
- Previous scheduled check-in task was turned off at the owner's request on 2026-12-01.
