<div align="center">

# ❄️ Steam Update Freezer

*A simple, easy-to-use Windows and Linux utility to block Steam game updates.*

<br />

[![Platform: Windows | Linux](https://img.shields.io/badge/Platform-Windows%20%7C%20Linux-blue.svg?style=for-the-badge)](../../releases)
[![Release](https://img.shields.io/github/v/release/mysteriousdev777/steam-update-freezer?style=for-the-badge)](../../releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg?style=for-the-badge)](./LICENSE)

<br />

<img src="./docs/app-screenshot.png" alt="Steam Update Freezer Screenshot" width="800" />

</div>

## Goal

Steam does not allow you to easily disable game updates. The official options—like *"Let Steam decide when to update"* or *"Wait until I launch the game"*—still force the patch before you can actually play.

For many players, this is incredibly frustrating:
- **Broken Mods:** Uncontrolled updates can instantly break heavily modded setups (like in Skyrim, Fallout, Cyberpunk, or Stalker).
- **Predictable Experience:** Sometimes you just want a stable, predictable gaming experience without worrying that a sudden patch will ruin your save files or introduce new bugs.

**Steam Update Freezer** solves this by safely tricking Steam. It modifies your local game manifest (`.acf` file) to match the latest public build data, and then locks it. Steam thinks the game is fully up-to-date, allowing you to launch your stable, modded game normally while staying completely online.

## Features

- **Simple & Focused:** No background services. Click **Block updates** to freeze a game, and when a patch drops later, **Update manifest** convinces Steam the download is already done — so your game stays exactly where you left it.
- **Auto-Detects Your Library:** Scans every Steam library folder across all your drives and lists your installed games automatically — no hunting for App IDs or install paths.
- **Branch-Aware (Beta-Friendly):** Reads the branch each game is actually installed on and freezes against the matching **public *or* beta** build, so a beta install is never accidentally desynced to the public version.
- **Fail-Safe & Reversible:** Every freeze first backs up your original game state, so one click always restores it — no reinstalls, no manual file edits.
- **No Admin Rights Required:** Runs entirely under your normal user account — Steam's default install path is user-writable, so there's no UAC prompt and no elevation. *(Windows only — on Linux, each action asks for your password; see [How it works](#how-it-works).)*
- **Safe by Default:** State-changing actions are gated behind confirmation dialogs out of the box, and blocked while Steam is running. Tune or disable the prompts anytime in **Settings**.

## Requirements

- **Windows 10 or 11** (64-bit), or **Linux** (x64; also Bazzite / SteamOS desktop mode) with `pkexec` (polkit) and `chattr`. The game's library must be on a filesystem that supports locking, such as ext4 or btrfs — not NTFS or exFAT.
- **The Steam desktop client**, installed with at least one game already downloaded.

## How to Use / Installation

### Installation
1. Go to the [Releases](../../releases) page on GitHub.
2. Download the latest installer (`SteamUpdateFreezer-Setup-<version>.exe`).
3. Run the installer. It uses a one-click installation process — it automatically installs to your user directory (`AppData\Local`) and launches immediately.

> [!NOTE]
> Because this app is open-source and not signed with a (costly) commercial certificate, **Windows SmartScreen** may show a *"Windows protected your PC"* warning the first time you run the installer. This is expected for indie apps. To continue, click **More info** → **Run anyway**. This is a one-time prompt — once installed, the app launches normally with no further warnings.

### Installation (Linux)
1. Download the Linux zip (`SteamUpdateFreezer-linux-x64-<version>.zip`) from the [Releases](../../releases) page.
2. Extract it to a path without spaces and run `SteamUpdateFreezer` inside.

**If the app fails to start with a sandbox error:** Ubuntu 24.04 and some other distros restrict the user namespaces that the Electron sandbox needs. Open a terminal in the extracted folder and run this once:

```bash
sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox
```

To check whether the sandbox is the cause, you can start the app with `--no-sandbox`. This turns off Chromium's process isolation, so don't use it permanently.

<details>
<summary><b>Optional: add the app to your app menu</b></summary>

This also gives it a proper icon in the dock. Open a terminal in the extracted folder and run the commands below. If you move the folder later, run them again.

```bash
mkdir -p ~/.local/share/applications
cat > ~/.local/share/applications/steam-update-freezer.desktop <<EOF
[Desktop Entry]
Type=Application
Name=Steam Update Freezer
Exec=$PWD/SteamUpdateFreezer
Icon=$PWD/resources/icon.png
Categories=Utility;
EOF
```

</details>

**On Steam Deck:** the default user has no password. If you can't get past the password prompt, set one: in Desktop Mode, open Konsole and run `passwd`.

> [!NOTE]
> Steam is looked up in `~/.local/share/Steam` (native, incl. Bazzite), `~/.steam/steam`, and the Flatpak location (`~/.var/app/com.valvesoftware.Steam/.local/share/Steam`). "Steam is running" detection uses `pgrep -x steam`. The Linux build is new: tested on CachyOS and Ubuntu, but not yet on SteamOS or with Flatpak Steam.

### How to Use

> [!IMPORTANT]
> **Always close Steam completely** before using this utility — a running Steam can revert your manifest changes on exit. As a safeguard, the app blocks all actions while it detects Steam running (check the system tray).

1. **Close Steam.** Ensure it is not running in the system tray.
2. **Open Steam Update Freezer.** It will automatically detect your Steam libraries and games.
3. **Select your game** from the list.
4. **Click "Block updates".** Your game is now safely frozen. You can launch Steam and play your game normally while staying online.
5. **If Steam shows "Update" instead of "Play":** Close Steam again, open the app, and click **"Update manifest"**. This syncs your local file with the latest Steam data, tricking Steam into thinking the update is already installed.

## How it works

At its core, the app works through two actions — **Block updates** and **Update manifest** — with **Unblock updates** to reverse them whenever you want.

**Block updates (freeze)** — lock the version you have right now
- Backs up your genuine manifest next to it (`.acf.bak`), then sets the `.acf` to **read-only**.
- Nothing *inside* the file changes — Steam simply can't rewrite it, so it can't start a download.
- **On Linux**, read-only isn't enough: Steam can still replace the file. The app also marks it immutable (`chattr +i`), which needs administrator rights, so you'll get a password prompt for each action. While a game is frozen, its manifest can't be changed or deleted, so unblock the game before uninstalling it.

**Update manifest (fake an update)** — for when a new patch drops and Steam won't let you launch the game until you update
- Looks up your game's latest build from a public online API.
- Rewrites a few specific fields in the `.acf` so it *claims* to be that build, without downloading anything — your actual game files (and mods) stay exactly as they are:
  - `buildid` and `TargetBuildID` → the new build number
  - each installed depot's `manifest` ID (under `InstalledDepots`) → the latest content IDs
  - `StateFlags` → `4` (fully installed) and `AutoUpdateBehavior` → `1`
- Re-locks the file. Steam now sees you as up to date at the newest build, so **Update** turns back into **Play** and you launch immediately, still online.

**Unblock updates (restore)** — return to the original state
- Restores your original manifest from the backup and clears the read-only lock, so Steam downloads and updates the game the usual way again.

> [!TIP]
> **Deep dive:** for the exact state machine, safety guards, and file-write rules behind every action, see [Application Flows](docs/FLOWS.md).

## FAQ

**Q: I blocked updates, but Steam still wants to update the game. What should I do?**  
**A:** Close Steam and click **Update manifest** in the app. Blocking stops the download, but Steam still knows a newer version is out. After this step, it will treat the game as up to date, and you can play without downloading anything. Steam may also show "Disk write error": that's just the block working, your drive is fine.

**Q: Can my Steam account get banned or flagged by anti-cheat systems (VAC, EAC, BattlEye)?**  
**A:** No. This utility only edits plain text configuration files (`.acf` manifests) in your Steam directory to pause downloads. It does not inject into game memory, modify game or Steam executables, or interfere with any anti-cheat systems.

**Q: Does this work for online multiplayer games?**  
**A:** Generally, no. Most online games require your client to strictly match the server version. If the server updates while your game is frozen, you will get a "Version Mismatch" error. This tool is designed for modded single-player or private co-op games.

## Disclaimer & Known Limitations

This utility relies on a workaround that is not officially supported by Valve. Please keep the following in mind:

- **Do NOT verify game files:** Never click "Verify integrity of game files..." in Steam on a frozen game. Steam will compare your older files against the faked, up-to-date manifest, realize they don't match, and immediately force a download.
- **Unofficial Workaround:** Because this relies on manipulating local `.acf` file states, it is theoretically possible that future updates to the Steam client architecture could affect this utility's functionality.

*This project is an independent, open-source community tool. It is not affiliated with, endorsed by, or in any way officially connected to Valve Corporation or Steam.*

*This utility is provided "as is". It is designed to be safe and creates automatic backups, but please use it responsibly.*

## Acknowledgments

This app relies on the excellent, community-run [SteamCMD API](https://www.steamcmd.net/) to look up each game's actual metadata — by far the most convenient way to get it.

A huge thank-you to its maintainers for keeping such a reliable, free resource available to the community. 🙏

## Privacy & Analytics

This app uses strictly anonymous analytics to help me understand whether it's being used and working correctly. You can turn it off anytime in **Settings → Privacy & Analytics** — full details in the [Privacy Policy](./PRIVACY.md).

## Development

This project is built with **Electron Forge** (Webpack + TypeScript), **React 19**, and **Tailwind CSS v4**.

### Prerequisites
- [Node.js](https://nodejs.org/) **v24.12.0** (pinned in `.nvmrc` — run `nvm use`; other versions are rejected by `engine-strict`)
- [pnpm](https://pnpm.io/) package manager

### Commands

```bash
# Clone the repository
git clone https://github.com/mysteriousdev777/steam-update-freezer.git
cd steam-update-freezer

# Use the Node version the project requires (see .nvmrc; install via nvm)
nvm install && nvm use

# Install dependencies (pnpm is pinned in package.json's packageManager)
pnpm install

# Start the dev server (with hot-reloading for the renderer)
pnpm start

# Build the distributable (.exe on Windows, .zip on Linux)
pnpm run make
```

## Issues & Feedback

If you encounter a bug or have a suggestion, feel free to open an issue. Since this is a highly focused personal utility, I am not actively looking for large feature contributions or pull requests, but bug reports and feedback are appreciated.
