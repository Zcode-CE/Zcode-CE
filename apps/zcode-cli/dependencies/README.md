# Repository dependencies

This directory contains versioned third-party artifacts required by ZCode packaging.
Keep the original archives in Git; extracted binaries and build caches belong in
the existing ignored output directories.

## Native search

`native-search/<tool>-<release>/<archive>` contains the 18 archives selected by
the current Desktop/SEA and remote plans. Unreferenced older binaries are removed
so that the source distribution does not retain unsupported binary dependencies.
macOS metadata (`__MACOSX`, `._*`, `.DS_Store`) is excluded.
`native-search/SHA256SUMS` records every retained archive.

The corresponding license texts and version/source inventory are maintained in
[`third-party/native-search`](../../../third-party/native-search) and included in
the root third-party notices. Preparation also writes complete notices and a
source manifest beside each binary, including cache hits. Newly produced tar/zip
archives carry these files; do not redistribute the original input archives
without the companion notices. See the [maintenance guide](../../../third-party/README.md).

The active releases and SHA-256 pins are defined in
[`scripts/native-search-tools-config.mjs`](../../../scripts/native-search-tools-config.mjs)
and [`scripts/remote-native-search-tools-config.mjs`](../../../scripts/remote-native-search-tools-config.mjs):

| Target                   | bfs     | ugrep   | ripgrep   |
| ------------------------ | ------- | ------- | --------- |
| macOS arm64 / x64        | 4.1.1-1 | 7.8.4-1 | 14.1.1-1  |
| Linux arm64 / x64        | 4.1.1-2 | 7.8.4-1 | 14.1.1-1  |
| Windows arm64 / x64      | —       | 7.8.4-1 | 16.0.0    |
| Remote macOS arm64 / x64 | —       | —       | 13.0.0-10 |
| Remote Linux arm64 / x64 | 4.1.1-2 | 7.8.4-1 | 14.1.1-1  |

Remote packaging uses `resolveRemoteNativeSearchPrebuiltPlan` to retain the
deployed macOS rg13 contract. Its component versions come from the same plan as
the extracted archives. Desktop, SEA and server-cli use rg14 on macOS and Linux.

### Windows ripgrep

Both Windows targets use the original [ripgrep 16.0.0 MSVC ZIPs](https://github.com/BurntSushi/ripgrep/releases/tag/16.0.0).
The release must include native ARM64 and x64 binaries with a static C runtime and
PCRE2. Upstream 14.1.1 has no ARM64 ZIP; 16.0.0 includes the
[ARM64 static-link fix](https://github.com/BurntSushi/ripgrep/pull/3614).
The prebuilt plan owns the target version, archive and executable name. SEA takes
its manifest from that plan. A cached binary from a different release or archive
must not be reused, and an invalid ZIP checksum must fail even on a cache hit.

The native command stays `rg.exe` in `tools/ripgrep`; shell arguments and stdin
are passed through. The bundled tool does not replace a user's `rg` on PATH.
[Upstream defaults](https://github.com/BurntSushi/ripgrep/blob/669cb4c755db20b26c3af3d923c042ae224c7496/CHANGELOG.md)
apply, including corrected parent ignore rules, `.jj` repository detection,
`GIT_CONFIG_GLOBAL` / `GIT_CONFIG_SYSTEM` and `RIPGREP_THREADS`. Use `--no-ignore`
to search ignored files. This is not a change to the separate WASM search engine.

For either target, check the ZIP against both the publisher's SHA-256 file and
the GitHub release digest. Check the PE machine and imports, embedded Rust commit,
PCRE2 version, and SEA binary hash against the source inventory. Retain the
matching Rust standard library notices, PCRE2 and JIT notices, and the notices
for the upstream Cargo.lock. An unverified toolchain is a release blocker.
On a matching Windows host also run the version and search checks below, including
PCRE2 lookbehind, stdin, ignore rules and JSON output. Cross-target checks cannot
establish that the executable runs.

### Preparation and checks

Desktop, CLI SEA, server-cli staging and remote asset packaging resolve these
archives relative to the repository, independently of the current working
directory. Native search preparation does not download archives or fall back to
a mirror. Other build dependencies retain their own preparation steps.
Server-cli staging prepares its own checked cache instead of reusing remote tool
directories, which may contain the macOS rg13 release.

From the repository root:

```sh
# Prepare the host tools in packages/desktop/bundled-tools/<platform>-<arch>.
pnpm --filter @zcode/desktop prepare:native-search

# Prepare a specific target, optionally into a separate staging directory.
node scripts/prepare-native-search-tools.mjs --platform linux --arch x64 --output-dir /tmp/zcode-native-search

# Package the CLI, including the prepared target tools.
pnpm build:sea

# Verify Windows archive, notice and SEA contracts; run native searches on Windows.
node --test scripts/test/native-search-tools.test.mjs
```

Preparation checks all selected archive hashes before reusing or replacing any
cached binaries, then verifies each extracted executable's target architecture.
Unix execute permissions and binary cache metadata are preserved. Missing or
modified archives fail preparation; restore them from Git before retrying.

To update a dependency, add the new versioned archives, update the release and
SHA-256 pins in the configuration, and update `SHA256SUMS`. The public source
archives and build inputs for bfs and ugrep are recorded in that configuration;
the producer entry points remain `pnpm build:native-search` and
`pnpm pack:native-search`. Recheck every affected target and SEA packaging before
replacing an active release.
