# NachoGit

**Nacho average Git client.** A fast, free, open source Git GUI for macOS, Windows and Linux.

> Status: early development. Expect rough edges, and keep a backup of work you care about.

## Installing

Download the installer for your system from the [latest release](https://github.com/nachoturngames/NachoGit/releases/latest). NachoGit checks for new releases when it starts and offers to install them.

| System | Download |
|---|---|
| macOS (Apple Silicon and Intel) | `NachoGit_<version>_universal.dmg` |
| Windows | `NachoGit_<version>_x64-setup.exe` (or the `.msi`) |
| Linux | `NachoGit_<version>_amd64.AppImage`, `.deb` or `.rpm` |

The builds aren't code-signed yet, so macOS and Windows warn you the first time you open them.

**macOS.** Open the `.dmg` and drag NachoGit to Applications. The first time you open it, macOS says it can't verify the app. Click **Done**, then open **System Settings → Privacy & Security**, scroll to the message about NachoGit and click **Open Anyway**, then confirm. Or remove the quarantine flag in Terminal:

```bash
xattr -dr com.apple.quarantine /Applications/NachoGit.app
```

**Windows.** When SmartScreen shows "Windows protected your PC", click **More info**, then **Run anyway**. Use either the `setup.exe` or the `.msi`, not both, and stick with the one you chose: they install to different places.

**Linux.** Make the AppImage executable and run it (`chmod +x NachoGit_*.AppImage`), or install the package with `sudo apt install ./NachoGit_*_amd64.deb` or `sudo dnf install ./NachoGit-*.x86_64.rpm`. The AppImage updates itself; for the `.deb` and `.rpm`, install the new package from the release page.

NachoGit uses the `git` on your PATH for every change it makes, so install [Git](https://git-scm.com/downloads) first.

To show how CI went on your commits, and to list and create pull requests, NachoGit asks GitHub or GitLab. Connect your account under **Settings → Integrations** (<kbd>⌘,</kbd>, or <kbd>Ctrl+,</kbd> on Windows and Linux), or add an access token there for a GitLab of your own; these are kept in your system's keychain. Without that, NachoGit uses the account that [`gh`](https://cli.github.com) or [`glab`](https://docs.gitlab.com/cli/) is signed in to, if you have it. Without any of them, everything else works the same.

## Goals

- A visual commit graph that stays smooth in repositories with 100k+ commits
- Drag a branch onto another to merge or rebase it
- Stage individual hunks and lines from a diff view
- Undo and redo for Git operations, backed by the reflog
- Interactive rebase and merge conflict resolution, all in the GUI
- GitHub and GitLab integration: CI status on commits, and pull requests to review and merge
- Made for game projects too: Git LFS with file locking, and Unity scenes merged with Unity's own tool
- Every repository and worktree in a folder at a glance, with which are safe to delete
- Terminals in the app, and saved commands to run dev servers next to the branch they're on

## Roadmap

| Version | Scope |
|---|---|
| v0.1 | Open/clone repos with tabs, commit graph, sidebar, diff with hunk/line staging, commit & amend, branches, fetch/pull/push, stash, undo, drag to merge/rebase |
| v0.2 | Interactive rebase, conflict editor, blame & file history, command palette, themes |
| v0.3 | GitHub/GitLab integration, worktrees, submodules, LFS |
| v0.4 | Review and merge pull requests, compare branches, find lost commits, bisect, one-step fixup, identity per repository, shallow and partial clones, LFS locks, Unity merging |
| v0.5 | Word-level diffs, commit templates and Conventional Commits types, save and apply patches, sparse checkout, Godot and Unreal setup, GitHub/GitLab issues |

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

To cut a release, see [RELEASING.md](RELEASING.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE) © NachoTurn Games
