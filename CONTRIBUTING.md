# Working on termium

Start with a small reproducible example. For a change to the client, include the OS, processor architecture and app version. Use fictional hosts such as `demo.example` in fixtures and screenshots.

## Checks

From the repository root, run the checks that cover your changes.

```sh
pnpm --dir apps/desktop install --frozen-lockfile
pnpm --dir apps/desktop test
pnpm --dir apps/desktop build
node scripts/check-i18n.mjs
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
```

With Docker running, `cargo test -p termium-ssh --test openssh --locked -- --ignored` starts a disposable server.

Keep test accounts, email captures, secrets and build outputs outside the Git index. Review `git diff --cached` before committing. For UI changes, show the result with a small window as well as a wider one.

## Languages

The desktop app detects the system language using [shared/i18n.ts](shared/i18n.ts). Use `tr("…")` with a Russian source string and numbered placeholders. Pass values such as file names as arguments. Keep user text, shell output and protocol identifiers outside the translation catalog. Read translated labels at render time so switching languages preserves active connections.

Add messages under `apps/desktop/src/locales`. Russian uses the source text directly. Native file picker titles live in `apps/desktop/src-tauri/src/dialogs.json`. For a new locale, register its BCP 47 tag in `shared/languages.json`.

Run `node scripts/check-i18n.mjs` after installing the desktop dependencies. Please include the language and a screenshot with sample data when reporting a translation issue.

## Release builds

Run **Release** manually in Actions to build packages without publishing. For a public release, align the versions in `apps/desktop/package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and the workspace lockfile. Add the release notes under `docs/releases/vX.Y.Z.md`.

Pushing a matching `vX.Y.Z` tag tests and builds Windows x64, macOS Apple Silicon and macOS Intel. The publish job checks the expected file set and SHA-256 digests before taking the draft live. It refuses to overwrite a published release.

Read the [security policy](SECURITY.md) before sharing any logs.
