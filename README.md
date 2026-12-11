# NachoGit

**Nacho average Git client.** A fast, free, open source Git GUI for macOS, Windows and Linux.

> Status: early development. Nothing works yet. Watch the repo to follow along.

## Goals

- A visual commit graph that stays smooth in repositories with 100k+ commits
- Drag a branch onto another to merge or rebase it
- Stage individual hunks and lines from a diff view
- Undo and redo for Git operations, backed by the reflog
- Interactive rebase and merge conflict resolution, all in the GUI
- GitHub and GitLab integration for pull requests

## Roadmap

| Version | Scope |
|---|---|
| v0.1 | Open/clone repos with tabs, commit graph, sidebar, diff with hunk/line staging, commit & amend, branches, fetch/pull/push, stash, undo, drag to merge/rebase |
| v0.2 | Interactive rebase, conflict editor, blame & file history, command palette, themes |
| v0.3 | GitHub/GitLab integration, worktrees, submodules, LFS |

## Stack

- [Tauri 2](https://tauri.app) app shell, with a Rust backend
- React + TypeScript frontend, built with Vite
- Changes (commit, rebase, push…) go through the system `git` CLI, so hooks, credential helpers and signing behave as they do in a terminal
- Fast reads (history, status, graph layout) use [gitoxide](https://github.com/GitoxideLabs/gitoxide)

## Development

Prerequisites: [Rust](https://rustup.rs), Node.js 22+, pnpm, and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your OS.

```bash
pnpm install
pnpm tauri dev
```

To open a specific repository on launch, pass its path: `pnpm tauri dev -- -- ~/code/some-repo`.

To time history loading on a big repository:

```bash
cd src-tauri
NACHOGIT_BENCH_REPO=~/code/big-repo cargo test --release bench -- --ignored --nocapture
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE) © NachoTurn Games
