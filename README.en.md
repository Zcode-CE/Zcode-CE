<img align="right" src="public/logo/icons/128x128.png" width="72" height="72" alt="" />

# ZCode-CE

[简体中文](README.md) · English · [Issues](https://github.com/Zcode-CE/Zcode-CE/issues) · [Discussions](https://github.com/Zcode-CE/Zcode-CE/discussions)

ZCode-CE is the open-source community edition of [ZCode](https://github.com/zai-org/ZCode). Open a project on your desktop, in a terminal, or in a browser and ask an AI agent to read code, edit files, run commands, and test changes.

[Install the desktop app](#install) · [Use a terminal or browser](#headless-server-cli--docker) · [Run from source](#development) · [Known limitations](#known-limitations)

## Install

### Desktop app

Open the [latest stable release](https://github.com/Zcode-CE/Zcode-CE/releases/latest) and choose a file under Assets for your operating system and processor. You don't need Node.js or the source code. To try a preview, look for **Pre-release** on the [releases page](https://github.com/Zcode-CE/Zcode-CE/releases) and read the upgrade notes first.

- Windows x64: Run the `.exe` installer. The build is [unsigned](docs/operations/code-signing-policy.md). If SmartScreen appears, verify the download source before choosing More info → Run anyway.
- macOS (Apple silicon): Download the `darwin-arm64` `.dmg` or `.zip`. The app is ad hoc signed and not notarized. If Gatekeeper blocks the first launch, verify the source, then allow the app in System Settings → Privacy & Security. Download updates manually.
  - Intel Macs: Starting with `4.2.0-ce.1.fix.1`, new desktop packages are no longer available for Intel Macs. Download the [last Intel release](https://github.com/Zcode-CE/Zcode-CE/releases/tag/v4.2.0-ce.1) or try [building from source](docs/operations/ci.md#桌面包验收). New versions are not tested on Intel Macs.
- Linux x64: Install the `.deb`, `.rpm`, or `.pkg.tar.zst` package, or make the `.AppImage` executable with `chmod +x` and run it. On Arch, you can also install [zcode-ce-bin](https://aur.archlinux.org/packages/zcode-ce-bin) from the AUR.

Stable and preview builds of ZCode-CE share sessions, credentials and settings with each other and with the official ZCode by default. **Don't let multiple clients write to the same data at once.** [Make a full backup](docs/operations/data-layout.md#备份) before first launch. Reinstalling an older app may not undo a database upgrade.

### Your first conversation

1. Choose Open project and select a project directory you trust.
2. In Model settings, sign in with an existing account or choose Add provider and supply the endpoint and API key your provider requires. Once you've added and enabled a model, use Test model to check the connection.
3. Return to the conversation, choose a model, and try asking: “Where does this project start? List the entry points and test commands without editing any files.”

The agent runs with the permissions of its operating system account. A workspace is not a sandbox. Before approving a tool call, check where it will run, what it will do, and which files or services it can affect.

### Headless server (CLI / Docker)

You can run the workbench without the desktop app. The agent runs on the server. Open the browser on that machine, another computer, or a phone. The web app doesn't take over desktop sessions, share the desktop app's SSH or Docker connections, or include Computer Use or the embedded browser.

#### npm

Use Linux x64 (glibc) with Node.js 24 or later. For a new deployment, [configure a credential key](docs/operations/headless-server.md#5-凭据与数据目录) first. Keep the original key when upgrading.

The `next` tag can point to a preview, and `latest` may not match the stable GitHub release. Check `npm view zcode-ce dist-tags`. To stay on your current version, replace `@next` with `@` followed by the exact installed version. From your project directory, run:

```bash
npx zcode-ce@next --web --no-open
```

Open the `Local` URL printed in your terminal, usually `http://127.0.0.1:3030/`. If that port is busy, the CLI picks a free one. The workspace defaults to the current directory. Use `--workspace` to specify another directory. Press `Ctrl+C` to stop the server.

For the terminal interface, run `npx zcode-ce@next` instead. The first run downloads and unpacks native dependencies.

#### Connect from another device

By default, the server listens on loopback only, without a token. To connect a phone on the same trusted LAN, append `--host` followed by the server's LAN IP address to the startup command. Non-loopback addresses require a token. The CLI generates one automatically, or you can supply one with `--token`.

**Anyone with the token link can read and write files and run commands.** Open it only on your own devices. Don't share the link or logs containing it. Use plain HTTP only on your own machine or a trusted LAN. For access across networks, use an encrypted tunnel or a [TLS reverse proxy](docs/operations/headless-server-reverse-proxy.md) and enable token authentication on the forwarded service.

#### Docker

On Linux x64 (glibc), install the [development tools](#development), Docker BuildKit, and Compose 2.17 or later. The image is built locally. First, prepare the distribution from the repository root:

```bash
pnpm install --frozen-lockfile
pnpm build:zcode --allow-placeholder-base-url
```

Follow the first section of the [Docker deployment guide](docs/operations/headless-server-docker.md) to prepare a writable `./workspace` and read-only files for the access token and credential key. Generate these two secrets separately on first install and keep them across upgrades. Mount only the project directory you need, not your entire home directory.

```bash
docker compose up -d --build --wait
```

The port is published only on the host's loopback address by default. Replace `<token>` with the access token from `./.zcode-docker/tokens.txt` and open `http://127.0.0.1:3030/?token=<token>` in a local browser. Don't put the credential key in the URL.

## About this project

ZCode-CE is independently maintained by the community. It is not an official release from Z.ai or Zhipu and does not proxy or resell model services. You can check your plan quota and claim available benefits in the client. [Z.ai / Zhipu](https://z.ai/) or your chosen provider manages accounts, quotas, and billing.

[Releases](https://github.com/Zcode-CE/Zcode-CE/releases) lists what has shipped. The root [package.json](package.json) records the source version, which may be ahead of the published installers. The [upstream sync log](docs/development/upstream-sync.md) distinguishes full and partial ports from features reviewed but not ported.

### Differences from the official distribution

- [Privacy](docs/development/telemetry.md): The community build removes official telemetry, performance monitoring, and remote crash reporting. Sign-in, model requests, and billing still contact the relevant services. Official billing requests include a device identifier.
- [Feedback & Diagnostics](docs/community/feedback.md): By default, the app opens a prefilled GitHub issue for you to review and submit. You can set a custom URL or turn the feedback entry off.
- [Web access](docs/development/web-remote-control.md): Your browser connects directly to your server without a cloud relay. [IM bots](docs/development/bot-management-ui.md) are off by default. In the desktop app, you can link messaging channels, authorize workspaces, and set a command allowlist.
- [Tools & Permissions](docs/development/tool-policy.md): The approval dialog shows the scope of each grant. Even when remembered, a dangerous command only matches that exact command. [Guarded mode](docs/development/guarded-mode.md) asks before running commands that match its danger rules. MCP supports disabling individual tools via `disabledTools`; plugins are enabled or disabled as a whole.
- [Office plugins](docs/development/office-plugins.md): Built-in tools create `.docx`, `.pptx`, and `.xlsx` files and check their structure. Use your existing office suite or LibreOffice to review layout, recalculate formulas, or export to PDF.
- [PDF plugin](docs/development/pdf-plugins.md): Create PDFs with Chinese text, tables, and page numbers. The plugin embeds system fonts and checks the text and fonts. It produces no file if glyphs are missing or validation fails. LaTeX and math typesetting aren't supported.

## Known limitations

- Desktop platforms: Windows and macOS installers haven't undergone full regression testing on real hardware. See [Install](#install) for signing and update details.
- [Computer Use](docs/development/computer-use.md): Desktop automation uses an open-source driver and is off by default. Windows is supported. macOS requires Accessibility and Screen Recording permissions. Linux support is experimental and has been tested on X11, Sway, and KDE Wayland. On Wayland, per-window screenshots are unavailable, but element actions still work. GNOME hasn't been fully tested.
- [Mobile browsers](docs/development/web-remote-control.md): On narrow screens, the send and stop buttons are small and the input area can be misaligned. On-screen keyboard behavior hasn't been verified on real devices. A phone and a computer can both connect, but simultaneous input to the same session is untested. Use one device at a time for input.
- CLI and web server: Linux x64 (glibc) is the supported target. The server and web app run on Alpine / musl, but the integrated terminal doesn't work there. See [platform support](docs/operations/headless-server.md) for other systems and the limits on token rotation on Windows.
- [Remote workspaces](docs/development/remote-workspace.md): SSH, Docker, and WSL targets require a POSIX shell and a matching runtime. Assets are available for Linux (glibc) and macOS on x64 and arm64. Windows and Alpine targets aren't supported. Docker workspaces have been tested. WSL requires a Windows client and is untested. Persistent sessions have been tested only over SSH.

Desktop installers fetch remote runtimes from the community CDN (`https://cdn.wsdaxl.tech`) rather than bundling them. If a version is missing or you host your own assets, set Custom remote asset CDN URL in the desktop settings or use `ZCODE_REMOTE_ASSET_CDN_BASE_URL`. Web and CLI deployments use the environment variable.

## Development

Install Git and the versions of Node.js and pnpm specified in [mise.toml](mise.toml). The [Agent CLI and runtime](apps/zcode-cli/) are part of this repository. Run the following commands from the repository root.

### Setup

```bash
pnpm bootstrap
```

This installs dependencies, prepares local desktop runtime assets, and builds the relevant packages. For dependencies alone, use `pnpm install`. For remote assets, use `pnpm bootstrap:with-remote` instead (it skips the desktop app bundle), or run `pnpm prepare:remote-assets` separately.

### Run

- Desktop: `pnpm dev:desktop` starts Electron with production services. Use `pnpm dev:desktop:test` for test services.
- Web: `pnpm dev:web` starts both the backend and the frontend. Open the URL printed by Vite.
- Agent CLI: Run `pnpm --filter "@zcode/cli..." build` to build dependencies before the first launch, then start with `pnpm --filter @zcode/cli dev`.
- Builds: `pnpm build` builds the workspace packages. To produce a [standalone CLI and web distribution](docs/operations/headless-server.md), set `ZCODE_DIST_BASE_URL` before running `pnpm build:zcode`. For local packaging only, use the build flag in the Docker example above.

### Data and configuration

The default session database is `~/.zcode/cli/db/db.sqlite`. Credentials, the task index and settings live in `~/.zcode/v2/`. `ZCODE_DATA_BASE_DIR` changes the service data root but does not move the default session database. Use a separate OS account when trying a source build. See [data locations and rollback](docs/operations/data-layout.md).

### Verification

Run `pnpm typecheck` followed by `pnpm typecheck:cli`. Other checks include `pnpm lint`, `pnpm fmt:check`, `pnpm test`, and `pnpm architecture:check --changed`. Run `pnpm verify:pre-push` for the combined pre-push checks.

## Documentation

- [Documentation index](docs/README.md) · [Local setup](docs/development/local-setup.md) · [Architecture and module boundaries](docs/development/architecture.md)
- [Changes from upstream](docs/development/upstream-diff.md) · [Official distribution comparison](docs/development/official-diff.md) · [Roadmap](docs/development/backlog.md)
- [Contributing](docs/community/contributing.md) · [Release process](docs/operations/release.md)

## Acknowledgements

- Interface and icons: [AI Elements](https://github.com/vercel/ai-elements) (Apache-2.0), [shadcn/ui](https://github.com/shadcn-ui/ui) and [Material Icon Theme](https://github.com/material-extensions/vscode-material-icon-theme) (MIT).
- Communication and command completion: [VS Code](https://github.com/microsoft/vscode) and [Fig](https://github.com/withfig/autocomplete) (MIT).
- Development skills and descriptions: [agent-browser](https://github.com/vercel-labs/agent-browser) (Apache-2.0), [agent-skills](https://github.com/vercel-labs/agent-skills) and [Superpowers](https://github.com/obra/superpowers) (MIT).
- Documents and automation: [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) (MIT) provides Office tools and informed the automation architecture. [Cua](https://github.com/trycua/cua) provides the desktop driver (MIT with MPL-2.0 components) and informed its safety design.
- Design references: [zcode-api](https://github.com/LX2000WASD/zcode-api) for service protocols and [Codex](https://github.com/openai/codex) for application-level access controls.

## License

Built on [zai-org/ZCode](https://github.com/zai-org/ZCode) and licensed under [Apache-2.0](LICENSE). See the [third-party notices](THIRD-PARTY-NOTICES.md), [reused components](third-party/copied-components.json), and [feature notes and risks](NOTICE.md).
