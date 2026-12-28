# Uncommitted

[![Release](https://img.shields.io/github/v/release/dingzy53/obsidian-uncommited?display_name=tag)](https://github.com/dingzy53/obsidian-uncommited/releases/latest)
[![Downloads](https://img.shields.io/badge/dynamic/json?label=downloads&logo=obsidian&color=7c3aed&query=%24%5B%22uncommitted%22%5D.downloads&url=https%3A%2F%2Fraw.githubusercontent.com%2Fobsidianmd%2Fobsidian-releases%2Fmaster%2Fcommunity-plugin-stats.json)](https://community.obsidian.md/plugins/uncommitted)
[![Obsidian 1.8.0+](https://img.shields.io/badge/Obsidian-1.8.0%2B-7C3AED?logo=obsidian&logoColor=white)](https://obsidian.md)
[![MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Desktop only](https://img.shields.io/badge/platform-desktop-lightgrey)](#requirements)

See every file in your vault that differs from the last Git commit, and review each change before you commit. Built on [Better MD Diff](https://github.com/kamacheng/better-md-diff) by kamacheng.

<img src="docs/images/obsidian-demo.gif" alt="Edit a note, inspect a deletion, restore one change, and undo" width="560">

<img src="docs/images/changes-list.png" alt="The changes list in the left sidebar beside a note and its diff panel" width="720">

The **changes list** on the left shows every file that differs from `HEAD`, styled like the core file explorer.

## Features

- **Changes list** in the left sidebar: a folder tree of every file that differs from `HEAD`, styled and navigated like the core file explorer.
- **Status letters:** `A` added, `M` modified, `D` deleted, `R` renamed, `U` untracked, `!` conflict.
- **One summary:** `N changes +added −deleted` for the whole working tree.
- **List refresh** on vault changes, window focus, or the refresh command. The Markdown panel and markers also check Git periodically.
- **Filters:** hide the config folder by default and add exclude patterns in settings.
- **Markdown diff** with per-change restore. A local worker calculates differences and highlights while you keep editing.
- **Plain diff:** canvas, PDF, image, audio, video, deleted, and other text files get a simple text or byte-size diff.
- **Discard:** return a file to `HEAD`, recreate a deleted file, or move an untracked file to the trash.
- **Read-only Git:** the plugin never stages, commits, or pushes.

The diff panel, editor flags, and per-change restore come from Better MD Diff. The changes list, status letters, and plain diff view are added here.

## Requirements

- Desktop **Obsidian 1.8.0+**
- A local **Git** installation
- A vault folder that is the root of its Git repository

## Installation

### From the community directory

1. Open **Settings → Community plugins** and turn on community plugins if asked.
2. Disable **Better MD Diff** if it is enabled.
3. Select **Browse**, search for **Uncommitted**, then select **Install** and **Enable**.

You can also open the plugin's page: [community.obsidian.md/plugins/uncommitted](https://community.obsidian.md/plugins/uncommitted).

### Manually

1. Download `main.js`, `manifest.json`, and `styles.css` from the [latest release](https://github.com/dingzy53/obsidian-uncommited/releases/latest).
2. Create `<vault>/.obsidian/plugins/uncommitted/` and put the three files there.
3. In Obsidian, disable **Better MD Diff** if it is enabled, then enable **Uncommitted** under **Settings → Community plugins**.

### From source

```bash
git clone https://github.com/dingzy53/obsidian-uncommited.git
cd obsidian-uncommited
npm ci
npm run build
OBSIDIAN_VAULT=/path/to/your/vault npm run install:vault
```

The install script stops if Better MD Diff is enabled. For a custom configuration folder, set `OBSIDIAN_CONFIG_DIR` to its folder name alongside `OBSIDIAN_VAULT`.

> **Never enable both plugins.** Uncommitted keeps Better MD Diff's internal view type (`better-md-diff-view`), so Obsidian treats both plugins as registering the same view.

To keep the installed plugin out of your vault's Git history, add `.obsidian/plugins/uncommitted/` to the vault's `.gitignore`.

## Usage

Open the list with the **Git compare** ribbon icon, the **Open changes list** command, or the status bar item. It sits in the left sidebar next to the file explorer and uses the same tree styling, so it follows your theme.

Each row shows the file name without its extension, as the file explorer does. Non-Markdown files show their extension as a tag. A letter on the right gives the status: **A** added, **M** modified, **D** deleted (name struck through), **R** renamed, **U** untracked, **!** conflict. Folders show how many changed files they contain. Hover a row for its full path and line counts. The line under the toolbar sums up the whole list.

<img src="docs/images/changes-sidebar-dark.png" alt="The changes list in the dark theme, with status letters, an extension tag, folder counts, and the active file highlighted" width="256">

The list works from the keyboard: **Tab** moves into the tree, **↑**/**↓**, **Home** and **End** move between rows, **→** expands a folder or enters it, **←** collapses it or moves to its parent, and **Enter** or **Space** opens a file or toggles a folder. **Shift+F10** or the menu key opens the context menu.

Clicking a file:

| File | Result |
| --- | --- |
| Markdown that exists | Opens the note and the diff panel |
| Canvas, PDF, image, audio, video | Opens the file and a plain-text diff |
| Other text file | Opens only the plain-text diff |
| Deleted file | Plain diff with removed lines or the previous binary size |

Right-click a row for **Show changes**, **Copy vault location**, and **Discard all changes**. Check the full path in the dialog. Closing it cancels a pending discard before the write starts.

- Modified files return to `HEAD`. In an open source editor, **Ctrl/Cmd+Z** can undo a text restore. Closed files and byte restores do not have editor undo.
- Deleted files are recreated. Added and untracked files go to Obsidian's trash. The index stays untouched. A staged addition removed from disk disappears from this list because it is also absent from `HEAD`. Git still has the staged addition.
- Use Git in a terminal for renames, conflicts, hidden paths, links, submodules and type changes. A renamed file's diff uses its original `HEAD` path where Git identifies the rename.

All commands are palette-only, with no default hotkeys:

- **Open changes list**
- **Refresh changes list**
- **Open next changed file** / **Open previous changed file**
- **Discard all changes in current file**
- **Compare the current document with HEAD**
- **Refresh Git diff**
- **Go to next change** / **Go to previous change**
- **Toggle editor diff markers**

### Settings

The settings tab has four short groups:

- **Appearance** controls editor markers, font size, context lines and highlights. **Ignore table padding** optionally hides padding-only changes in Markdown tables. Git still counts those lines in the sidebar.
- **Navigation:** whether the diff panel follows the editor, and the editor follows the panel.
- **Advanced:** refresh delay, Git polling interval, document size and line limits, and the Git executable.
- **Changes list** controls untracked files, exclude patterns and the vault-wide status bar count. The separate line counts describe the active note. Patterns use `*` within a folder, `**` across folders and `?` for a single character. End a folder path with `/` to include descendants.

## Privacy and security

- The plugin is free. It requires no account, collects no telemetry and makes no network requests of its own. A bundled worker processes note text locally.
- The changes list requires the vault to be the Git root. The Markdown panel discovers the repository from each note's folder. Git can read metadata and configuration from a parent repository, a nested repository or a linked worktree outside the vault. The plugin also resolves filesystem paths and checks file types before restoring files.
- The plugin runs local Git through `execFile` with `shell: false`. It uses read-only Git commands. Git itself can launch programs configured in your environment or repository, including checkout filters. Use trusted repositories and filters. The plugin requests local-only Git LFS reads and disables Git prompts and lazy fetching. Other filters can have their own network behavior.
- **Copy vault location** writes the selected vault-relative path to the system clipboard. Copying selected diff text puts the underlying text on the clipboard without the line numbers. The plugin does not read clipboard contents.
- The plugin saves settings and collapsed folders in `data.json`. Confirmed restore and discard actions write to the working tree or move a file to trash.

## Limitations

- **Desktop only.** The plugin needs a local Git executable and a filesystem vault.
- **Repository root.** In a vault nested in a larger repository, only individual Markdown comparisons are available.
- **Binary and filtered files.** Binary previews use the stored blob size or the declared LFS payload size. Restoring filtered content requires working local filters and a locally available object. Checkouts larger than 32 MiB require a terminal. Plain text previews require valid UTF-8.
- **Filtered Markdown.** The Markdown diff panel and per-change restore read the content stored in Git without running filters. For Markdown files under a filter such as git-crypt, use Git in a terminal.
- **No Git writes.** Staging, commits, pulls, and pushes are left to a terminal.
- **Not alongside Better MD Diff.** Both plugins register the same view, so enable only one.
- **No review workflow.** Better MD Diff's accepted-baseline review modules and GitLab comparison are not wired in.

## Development

Use Node.js 22.12+ or 24+ and npm:

```bash
npm ci
npm run check
npm run dev
```

`npm run check` checks English text, runs both ESLint configurations with zero warnings, tests the plugin, checks types, builds the release and validates its assets. Tests use temporary Git repositories and run the bundled worker code on a separate thread. `npm run test:e2e` exercises the desktop app with isolated vaults.

To check the changes list against Obsidian's own tree styling, build first, then run the host check with Python Playwright and an Obsidian executable:

```bash
npm run build
python3 scripts/check-changes-native.py --executable /path/to/obsidian
```

It creates a throwaway vault and profile under `.test-vault/`, compares the computed row metrics with the core file explorer in the light and dark themes, and saves screenshots next to its report. It never opens your own vault.

New code lives in `src/changes/` and `tests/changes/`. Do not reformat or reorder upstream code; see [AGENTS.md](AGENTS.md) for the merge rules.

### Releasing

Use a tag that exactly matches `manifest.json`, without a `v` prefix. Pushing the tag runs [release.yml](.github/workflows/release.yml), which attests and publishes `main.js`, `manifest.json`, and `styles.css` on the GitHub release. The community directory reads `manifest.json` from the default branch and installs from the release with the matching tag.

## Credits

Uncommitted is a fork of [kamacheng/better-md-diff](https://github.com/kamacheng/better-md-diff). The diff panel, editor markers and per-change restore are used under the MIT license. The background worker and cancellation logic adapt [upstream commit 3d84b61](https://github.com/kamacheng/better-md-diff/commit/3d84b61) to the existing `diff` engine.

The demo uses the opening of Jane Austen's *Pride and Prejudice* (1813), public domain in the USA: [Project Gutenberg](https://www.gutenberg.org/ebooks/1342).

## License

[MIT](LICENSE) © 2026 kamacheng and Ding Zheng Yuan. The build includes the BSD-3-Clause license for `diff`.
