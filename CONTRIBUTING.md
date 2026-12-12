# Contributing to NachoGit

Thanks for your interest in NachoGit!

**Pull requests are open to the project's collaborators only**. If you found a bug or have an idea, please [open an issue](https://github.com/nachoturngames/NachoGit/issues/new/choose): that's the best way to help.
You're welcome to fork the project and build it yourself with the steps below.

To report a security problem, see [SECURITY.md](SECURITY.md) instead of opening an issue.

## Getting set up

1. Install [Rust](https://rustup.rs), Node.js 22+, pnpm, and the [Tauri prerequisites](https://tauri.app/start/prerequisites/).
2. `pnpm install`
3. `pnpm tauri dev`

To build installers locally, turn off the updater bundles, which need the release signing key:

```bash
pnpm tauri build --config src-tauri/tauri.no-updater.conf.json
```

To look at the UI in a plain browser, for example to take screenshots, run `pnpm dev` and open <http://localhost:1420/mock.html>. It runs the real frontend on git data recorded from a small test repository (`src/dev/fixture.json`), so it opens straight to a graph with branches, a stash and uncommitted changes. Git actions do nothing there.

## Before opening a pull request

- `pnpm build` passes (TypeScript type check and frontend build)
- `pnpm test`, `pnpm lint` and `pnpm format:check` pass (`pnpm format` fixes formatting)
- `cargo fmt --check` and `cargo clippy -- -D warnings` pass in `src-tauri/`
- `cargo test` passes in `src-tauri/`
- Keep pull requests focused: one feature or fix each

## Reporting bugs

Open an issue from the bug report template with your OS, NachoGit version, Git version, and steps to reproduce.
