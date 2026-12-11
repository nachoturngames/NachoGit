# Contributing to NachoGit

Thanks for helping out!

## Getting set up

1. Install [Rust](https://rustup.rs), Node.js 22+, pnpm, and the [Tauri prerequisites](https://tauri.app/start/prerequisites/).
2. `pnpm install`
3. `pnpm tauri dev`

To build installers locally, turn off the updater bundles, which need the release signing key:

```bash
pnpm tauri build --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

## Before opening a pull request

- `pnpm build` passes (TypeScript type check and frontend build)
- `pnpm test`, `pnpm lint` and `pnpm format:check` pass (`pnpm format` fixes formatting)
- `cargo fmt --check` and `cargo clippy -- -D warnings` pass in `src-tauri/`
- `cargo test` passes in `src-tauri/`
- Keep pull requests focused: one feature or fix each

## Reporting bugs

Open an issue with your OS, NachoGit version, Git version, and steps to reproduce.
