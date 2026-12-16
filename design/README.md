# Designs

NachoGit's UI is designed on the Claude canvas, and each canvas's source lives here so any Claude session can rebuild or update it.

| Folder | Canvas | What's on it |
|---|---|---|
| `main-window/` | [NachoGit main window](https://claude.ai/artifact/KhWdBnjQgKps5g93er6qc3) | The main window in the Ember style, plus five directions we set aside |
| `top-bar/` | [NachoGit top bar directions](https://claude.ai/artifact/LGLVKu2bLoC44dUTW8SzhJ) | The v0.2 top bar and four replacements. B, one sync button, is the one the app uses |

`conflict-resolver/` isn't a canvas. Its `index.html` is a working mockup of the merge conflict resolver, published as [NachoGit conflict resolver mockup](https://claude.ai/artifact/LxdNzbF1Ett3mwrYVDZx85). Open the file in a browser to try it.

## Style: Ember

Ember is NachoGit's style, chosen on 2026-12-11: graphite panels, an amber accent, Inter for text and JetBrains Mono for ids and diffs. Its colors are the `ember` entry in `LOOKS` in `main-window/project/Main.dc.html`, and they match the CSS custom properties in the `:root` block at the top of `src/App.css` (`--bg`, `--panel`, `--brand` and the rest).

The canvas's first page shows Ember. The second page keeps the other directions (Daylight, Midnight, Terminal, Salsa and Paper) for reference. Daylight is the starting point if a light theme is wanted later.

## Layout

Each folder is a canvas made from the Design type. Everything under its `project/` folder is the canvas's own content:

- `project/canvas.json` is the index: the artboards, their positions on the canvas, and notes.
- `project/*.dc.html` are the artboards. Each is plain HTML with a small template syntax.

In `main-window/`, `Main.dc.html` is the whole window. It takes a `look` setting (ember, daylight, midnight, terminal, salsa or paper). The other artboards import `Main` with one look each, so a change to the layout shows up in all six.

Screenshots of the real app go under `main-window/screenshots/`, one folder per design pass, as before/after pairs. Take them from `mock.html` (see `CONTRIBUTING.md`) at 1280×800 unless a shot is about window size.

## Rebuild a canvas in a new session

Ask Claude to recreate the canvas from this folder. Under the hood that is:

1. `create_from_type` with the Design type, and the title in `project/canvas.json`.
2. `publish_files` into the new canvas, mode `patch`, with every file under `project/`, each at its path (for example `project/Main.dc.html`).

The Design type comes with the Claude account. The files here don't depend on any particular account or canvas.

## Bring canvas edits back

People can edit a canvas by hand: retyping text, moving artboards, changing colors. To keep the repo as the source of truth, after a design session:

1. `list_files` on the canvas, then `read_file` each file under `project/`.
2. Delete any file in this folder's `project/` that the canvas no longer lists, so a removed or renamed artboard isn't published again on the next rebuild.
3. Write the canvas's files over the ones here and commit.

Leave out files under `artifact-type/`. Those belong to the Design type, not to the canvas.
