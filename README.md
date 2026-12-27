![termium — SSH and SFTP for Windows and macOS](docs/images/termium.svg)

<p align="center">
  <a href="https://github.com/Termium-tech/desktop/releases"><strong>Download</strong></a> &nbsp; · &nbsp;
  <a href="https://termium.tech">Website</a> &nbsp; · &nbsp;
  <a href="README.ru.md">Руководство на русском</a>
</p>

<p align="center">
  <a href="https://github.com/Termium-tech/desktop/actions/workflows/ci.yml"><img alt="Continuous integration" src="https://github.com/Termium-tech/desktop/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/Termium-tech/desktop/actions/workflows/release.yml"><img alt="Release builds" src="https://github.com/Termium-tech/desktop/actions/workflows/release.yml/badge.svg"></a>
</p>

**termium** is a desktop client for working on remote servers. Find a host, open a shell and browse its files side by side. SSH and SFTP connect directly from your computer. An account is optional.

![The two-pane file manager with a local directory and an SFTP session](docs/images/sftp.png)

<details>
<summary>Preview the terminal and host search</summary>

![SSH shell with highlighted log entries](docs/images/terminal.png)
![Host search in the desktop app](docs/images/hosts.png)

</details>

*Screenshots use sample hosts and files.*

## Get started

Choose a version and platform on the [download page](https://termium.tech/#download) or visit [GitHub Releases](https://github.com/Termium-tech/desktop/releases/latest). Each release includes a `SHA256SUMS` file.

| System | Package | Alternative |
| --- | --- | --- |
| Windows x64 with WebView2 | `windows-x64-setup.exe` | `windows-x64.exe` |
| macOS 13+ · Apple Silicon | `macos-arm64.dmg` | `macos-arm64.app.zip` |
| macOS 13+ · Intel | `macos-x64.dmg` | `macos-x64.app.zip` |

Preview builds are unsigned on Windows. The Mac app has an ad-hoc signature and no Apple notarization. Your operating system may block the first launch.

1. Open search with **Ctrl K** on Windows or **⌘ K** on macOS.
2. Enter `deploy@host.example:2222` or select a saved host. Press **Enter** to connect or **Shift Enter** for the other protocol.
3. Check the server fingerprint with the operator before accepting it. If the fingerprint changes, verify the new one separately.

## Language and updates

termium follows your system language on desktop and browser preferences on the web. Pick one of [23 languages and regional variants](shared/languages.json) under **Settings → General → Interface language** or use the globe on the website. Switching languages keeps your sessions open. Terminal output, host names and file content stay as you entered them.

Open **Settings → About → Check for updates** to browse compatible stable releases. Select a version and choose **Download** to open the installer in your browser. The app leaves installation to you.

## Working with hosts

| In search | What opens |
| --- | --- |
| `@deploy #prod :2222` | Hosts matching a user, tag and port |
| `os:ubuntu is:favorite` | Favorite Ubuntu hosts |
| `group:"Core Team" -#dev` | Hosts in a group, excluding a tag |
| `sftp://user@files.example` | A one-time SFTP connection |
| `>` | Commands and open sessions |

**Terminal.** Keep independent shells and file sessions for the same host. Switch keyboard behavior, highlight addresses and log levels, or create a color scheme with your own rules.

**Files.** Put a local directory or a second server in the other pane. Drag a selection, compare duplicate files and watch transfer progress. Edit a remote file in your usual editor and confirm before uploading the changes.

**Keys.** Generate a key with an optional passphrase or import an OpenSSH private key. Give it a name and reuse it across hosts. Keep a separate backup of your private keys.

## Where your data lives

Use the local vault without signing in. Windows DPAPI or macOS Keychain protects the installation key. The desktop app encrypts saved profiles, credentials and keys locally.

If you enable sync, the app encrypts a snapshot on your device before uploading it to [termium Cloud](https://termium.tech/account). The snapshot excludes remote files and terminal output. The vault password is separate from your sign-in password. Losing it and every configured device makes the snapshot unrecoverable.

## Build from source

Install stable Rust, Node.js 24 and pnpm 10. Windows also needs the Visual Studio C++ build tools, Windows SDK and WebView2. On macOS install Xcode Command Line Tools.

```sh
git clone https://github.com/Termium-tech/desktop.git
cd desktop/apps/desktop
pnpm install --frozen-lockfile
pnpm desktop
```

| Directory | Contents |
| --- | --- |
| [apps/desktop](apps/desktop) | Tauri 2, React, xterm.js and native session management |
| [crates/ssh](crates/ssh) · [crates/storage](crates/storage) | SSH, SFTP and encrypted local storage |
| [shared](shared) | Language detection, localization and GitHub release selection |

[Development and tests](CONTRIBUTING.md) · [Security reports](SECURITY.md) · [Issues](https://github.com/Termium-tech/desktop/issues/new/choose)
