# upnote-mcp

> Unofficial CLI and MCP server for [UpNote](https://getupnote.com) — read, search, create, and edit notes from the terminal or Claude.

[![Tests](https://img.shields.io/badge/tests-269%20passing-brightgreen)](#testing)
[![Node](https://img.shields.io/badge/node-%3E%3D18-blue)](https://nodejs.org)
[![Platform](https://img.shields.io/badge/platform-Windows-blue)](#requirements)
[![MCP](https://img.shields.io/badge/MCP-compatible-purple)](https://modelcontextprotocol.io)

UpNote has no official API. This project reverse-engineers the local SQLite database for reads and uses UpNote's [x-callback-url scheme](https://help.getupnote.com/resources/x-callback-url-endpoints) for writes — and checks each change in the database before reporting success.

---

## Table of Contents

- [How It Works](#how-it-works)
- [Requirements](#requirements)
- [Installation](#installation)
- [MCP Server Setup](#mcp-server-setup)
- [CLI Usage](#cli-usage)
- [MCP Tools Reference](#mcp-tools-reference)
- [Note Editing](#note-editing)
- [Formatting Support](#formatting-support)
- [Architecture](#architecture)
- [Development](#development)
- [Testing](#testing)
- [Limitations & Known Issues](#limitations--known-issues)
- [License](#license)

---

## How It Works

| Operation | Method | UpNote Required? |
|-----------|--------|-----------------|
| Read notes, notebooks, tags | Direct SQLite query (temp copy, read-only) | No |
| Create note | `note/new` link with `markdown` and `notebook`, then confirmed in SQLite | Yes |
| Edit, append, replace | SQLite write → trash and restore links, so UpNote saves and uploads it → confirmed in SQLite | Yes |
| Move to another notebook | Checked copy in the target notebook → original to the Trash | Yes |
| Open note / navigate | `upnote://x-callback-url/...` | Yes |

**Read operations work even when UpNote is closed.** The database is copied to a temp file before each query so there is no lock contention with the running app.

### Why an edit takes about five seconds

UpNote has no edit link, and it does not notice direct database writes: it neither uploads them nor raises the note's `revision`, and **it throws them away the next time it starts**. It does re-save a note from the database when that note is trashed or restored. So each edit:

1. takes a lock, so that edits from several agents run one at a time;
2. refuses if UpNote is closed, or if the note is in the Trash, shared, or changed since you read it;
3. backs up the note to `%LOCALAPPDATA%\upnote-mcp\backups` (newest 50, unencrypted);
4. writes the new content, then trashes and restores the note through UpNote's own links;
5. waits until UpNote has uploaded it, and checks the content.

The note keeps its ID, notebooks, pin and links. If UpNote does not react, the original content is put back and the tool returns an error.

---

## Requirements

- **Windows** (links are passed to `UpNote.exe`; set `UPNOTE_EXE` if it is installed somewhere unusual)
- **Node.js 22+**
- **UpNote** installed and launched at least once (creates the local database)
- **pnpm** (installed automatically if missing — see below)

> macOS/Linux support is not included but the read path and MCP server would work with a small change to `packages/core/src/writer.ts`.

---

## Installation

```powershell
# Clone
git clone https://github.com/YOUR_USERNAME/upnote-mcp.git
cd upnote-mcp

# Install pnpm if needed
npm install -g pnpm

# Install dependencies
pnpm install

# Build all packages
pnpm build
```

> **Note on `better-sqlite3`**: Version 13 ships prebuilt binaries that work across Node.js versions, so no compiler is needed on Windows, macOS or Linux (x64 and arm64).

---

## MCP Server Setup

### MCP Router / Claude Desktop

Add the following to your MCP server configuration:

```json
{
  "upnote": {
    "command": "node",
    "args": ["C:\\path\\to\\upnote-mcp\\packages\\mcp\\dist\\index.js"],
    "transport": "stdio",
    "env": {}
  }
}
```

Replace `C:\\path\\to\\upnote-mcp` with the actual path where you cloned the repo.

### Claude Code (`.claude/settings.json`)

```json
{
  "mcpServers": {
    "upnote": {
      "command": "node",
      "args": ["C:\\path\\to\\upnote-mcp\\packages\\mcp\\dist\\index.js"],
      "transport": "stdio"
    }
  }
}
```

Once connected, Claude can list your notebooks, search notes, read content, and create new notes directly.

---

## CLI Usage

The CLI is at `packages/cli/dist/index.js`. To use it as `upnote` globally:

```powershell
npm link --workspace packages/cli
```

Or invoke directly:

```powershell
node packages/cli/dist/index.js <command>
```

### Commands

#### List notebooks

```powershell
upnote list notebooks
upnote list notebooks --json
```

```
Notebooks (3):

  Personal Notes                               12 notes  id:a1b2c3d4-...
  Work Projects                                 7 notes  id:e5f6a7b8-...
  Archive                                       0 notes  id:c9d0e1f2-...
```

#### List notes

```powershell
upnote list notes
upnote list notes --notebook <notebookId>
upnote list notes --tag work
upnote list notes --limit 10 --offset 20
upnote list notes --json
```

#### Search

```powershell
upnote search "quarterly review"
upnote search "meeting" --limit 5
upnote search "roadmap" --json
```

#### Get note content

```powershell
upnote get <noteId>                     # Markdown (default)
upnote get <noteId> --format html       # Raw HTML
upnote get <noteId> --format json       # Full note object
```

#### Create a note

```powershell
upnote new --title "Meeting Notes"
upnote new --title "Shopping List" --content "- Milk\n- Eggs\n- Bread"
upnote new --title "Quick Note" --new-window
upnote new --title "Project idea" --notebook <notebookId>
```

Content accepts full Markdown — see [Formatting Support](#formatting-support).

#### Edit a note

```powershell
# Replace the note's body, keeping its ID, title and notebooks
upnote edit <noteId> --content "## Updated\n\nNew content here."

# Safe mode: creates a separate note, original is preserved
upnote edit <noteId> --content "New content" --safe
```

#### Open in UpNote

```powershell
upnote open note <noteId>
upnote open notebook <notebookId>
upnote open search "project alpha"
```

#### Tags

```powershell
upnote tags                  # List all tags with counts
upnote tags list --json
upnote tags open "work"      # Open tag view in UpNote
```

#### Export

```powershell
upnote export                                  # All notes as Markdown → ./upnote-export/
upnote export --format json --out ./backup
upnote export --notebook <notebookId> --out ./work-notes
```

---

## MCP Tools Reference

The MCP server exposes **21 tools**. Read tools work without UpNote running; tools that change notes need it open.

### Read Tools (SQLite)

| Tool | Description | Parameters |
|------|-------------|------------|
| `upnote_list_notebooks` | All notebooks with note counts and sub-notebook IDs | — |
| `upnote_list_notes` | Notes, optionally filtered | `notebookId?`, `tag?`, `limit?`, `offset?` |
| `upnote_search_notes` | Full-text search over title and body | `query`, `limit?` |
| `upnote_get_note` | Full note content | `noteId`, `format?` (`md`/`html`/`json`) |
| `upnote_list_tags` | All tags with note counts | — |
| `upnote_get_bookmarked` | All pinned or bookmarked notes | — |
| `upnote_list_templates` | All note templates | — |

### Write Tools (x-callback-url + SQLite)

| Tool | Description | Parameters |
|------|-------------|------------|
| `upnote_create_note` | Create a new note with full Markdown content and optional notebook assignment | `title`, `markdownContent?`, `notebookId?`, `newWindow?` |
| `upnote_edit_note` | Replace a note's whole body. Refuses to delete images, attachments or formulas unless `allowLoss` | `noteId`, `markdownContent`, `expectedRevision?`, `allowLoss?`, `safe?` |
| `upnote_append_to_note` | Add Markdown at the end, leaving the rest untouched | `noteId`, `markdownContent`, `expectedRevision?` |
| `upnote_replace_in_note` | Replace exact visible text, keeping all formatting | `noteId`, `find`, `replace`, `replaceAll?`, `expectedRevision?` |
| `upnote_move_to_trash` | Move a note to the UpNote trash | `noteId` |
| `upnote_move_note` | Move a note to a different notebook (**its ID and creation date change**) | `noteId`, `notebookId` |
| `upnote_delete_note` | Permanently delete a trashed note (must be in trash first) | `noteId` |
| `upnote_open_note` | Open a note in UpNote | `noteId`, `newWindow?` |
| `upnote_create_notebook` | Create a new notebook | `title` |
| `upnote_open_notebook` | Open a notebook in UpNote | `notebookId` |
| `upnote_search_ui` | Open UpNote search for a query | `query` |
| `upnote_view_tag` | Open a tag view in UpNote | `tagName` |
| `upnote_view_filter` | Open a saved filter (today, week, etc.) | `filterId` |
| `upnote_diagnose` | Health check: database, UpNote state, notes waiting to upload, refused saves | — |

### Example Claude prompts

Once the MCP server is connected:

> *"List my UpNote notebooks"*
> *"Search my notes for anything about the Q3 roadmap"*
> *"Get the content of note [id]"*
> *"Create a new note called 'Weekly Review' with a checklist of 5 items"*
> *"What are my bookmarked notes?"*

---

## Note Editing

| Need | Use |
|------|-----|
| Add to a note | `upnote_append_to_note` |
| Change a word, date or line | `upnote_replace_in_note` |
| Rewrite the note | `upnote_edit_note` (`upnote edit` in the CLI) |
| Keep the original and make a new note | `upnote_edit_note` with `safe=true` (`--safe`) |

To avoid overwriting someone else's change, pass the revision from `upnote_get_note` as `expectedRevision`.

Each result is one of:

- **Saved and uploaded:** UpNote has the edit and has synced it.
- **Saved on this PC, upload not confirmed:** usually a slow or missing connection. Do not repeat the edit.
- **An error:** says what happened to the note, and where its backup is if the edit had started.

---

## Formatting Support

Note creation and editing (`--content` / `markdownContent` parameter) accepts full Markdown, which is converted to UpNote's internal rich-text HTML format:

| Feature | Syntax |
|---------|--------|
| Headings | `# H1` through `###### H6` |
| Bold | `**bold**` |
| Italic | `_italic_` |
| Strikethrough | `~~removed~~` |
| Inline code | `` `code` `` |
| Code block | ` ```language ` |
| Unordered list | `- item` |
| Ordered list | `1. item` |
| Nested list | Indent with 2 spaces |
| Checkbox (to-do) | `- [ ] unchecked` / `- [x] checked` |
| Blockquote | `> quote` |
| Table | `\| Col \| Col \|` with separator row |
| Horizontal rule | `---` |
| Link | `[text](url)` |

> Raw HTML in Markdown is shown as text, except bare `<u>`, `<br>`, `<sub>`, `<sup>` and `<mark>`. Links other than web, `mailto:`, `tel:`, `upnote:` and relative ones lose their address.
>
> Image embedding is not supported via x-callback-url — images require a separate upload step that UpNote does not expose publicly.

---

## Architecture

```
upnote-mcp/
├── packages/
│   ├── core/          # Shared library: SQLite queries, URL builder, HTML↔MD
│   ├── cli/           # Terminal interface (commander.js)
│   └── mcp/           # MCP server (stdio transport, 21 tools)
```

```
Read path:   CLI / MCP  →  @upnote/core  →  temp copy of upnote.sqlite3 (read-only)
Write path:  CLI / MCP  →  @upnote/core  →  upnote:// URL  →  UpNote app  →  Firebase
Edit path:   CLI / MCP  →  @upnote/core  →  upnote.sqlite3  →  trash + restore links  →  UpNote app  →  Firebase
```

**Database location:** `%APPDATA%\Roaming\UpNote\upnote.sqlite3`

**Schema compatibility:** Every database open runs a capability check — the adapter verifies the specific tables and columns its queries read, and fails with the missing column named. It does *not* pin UpNote's `dataVersion`; an unrecognised version logs a one-line warning to stderr and proceeds. Known-good versions are `16` (pre-Workspaces) and `17` (UpNote 9.22+).

**Timeouts:** Each step is checked in SQLite, and a timeout is reported rather than hidden. Override them (in milliseconds) if needed; `UPNOTE_<STEP>_POLL_MS` sets how often each is checked (default `150`).

| Variable | Default | Controls |
|---|---|---|
| `UPNOTE_APPEAR_TIMEOUT_MS` | `8000` | Waiting for a new note or notebook to appear |
| `UPNOTE_TRASH_TIMEOUT_MS` | `6000` | Waiting for a note to reach the Trash |
| `UPNOTE_RESTORE_TIMEOUT_MS` | `5000` | Waiting for it to come back (tried 3 times) |
| `UPNOTE_SYNC_TIMEOUT_MS` | `10000` | Waiting for UpNote to upload it |
| `UPNOTE_LOCK_TIMEOUT_MS` | `60000` | Waiting for another edit to finish |

`UPNOTE_DATA_DIR` changes where backups and the lock are kept.

Use `upnote_diagnose` when tools misbehave — it reports the database path, `dataVersion`, schema-check result, and whether a read actually succeeds.

> An earlier build hard-pinned `dataVersion` to `16`. When UpNote 9.22 migrated to `17`, every tool — including read-only ones — failed with a schema-mismatch error while the schema itself was still fully compatible. Hence the capability check.

---

## Development

```powershell
# Install dependencies
pnpm install

# Build all packages
pnpm build

# Watch mode (rebuilds on save)
cd packages/core && npx tsup src/index.ts --format esm --dts --watch

# Run tests
pnpm test

# Run tests in watch mode
pnpm test:watch
```

### Project structure

```
packages/core/src/
  db.ts       — SQLite read queries + guarded write
  edit.ts     — Verified create, edit, append, replace, move and trash
  note-html.ts — Note text, title handling, find/replace, content-loss checks
  storage.ts  — Edit lock and backups
  app.ts      — Is UpNote running, and as administrator
  sync-log.ts — Refused saves from UpNote's log
  html.ts     — HTML → Markdown (turndown) and Markdown → HTML (marked)
  paths.ts    — Database path resolution + schema capability check
  types.ts    — TypeScript interfaces for Note, Notebook, Tag, Filter
  writer.ts   — x-callback-url builder and sender

packages/cli/src/commands/
  list.ts     — list notebooks / list notes
  search.ts   — full-text search
  get.ts      — get note content
  new.ts      — create note
  edit.ts     — edit note (in-place or safe)
  open.ts     — open note / notebook / search in UpNote
  tags.ts     — list tags, open tag view
  export.ts   — bulk export to Markdown or JSON

packages/mcp/src/
  index.ts    — MCP server setup + stdio transport
  tools.ts    — Read, navigation and diagnostic tools
  write-tools.ts — Tools that change notes
```

---

## Testing

```powershell
pnpm test
```

Covers the database queries, edit flow, HTML conversion, link formats, MCP tools, and the CLI's `edit` and `new`. The edit tests run against a stand-in for the UpNote app that can ignore links, fail to restore, or save the wrong content.

Tests use an **in-memory SQLite database** with synthetic fixture data. No real notes or personal data are accessed during testing. `child_process` is mocked so no links are opened.

---

## Limitations & Known Issues

| Issue | Detail |
|-------|--------|
| **Windows only** | Links are sent by running `UpNote.exe`, or PowerShell when UpNote is closed. |
| **No official edit API** | Edits rely on how UpNote behaves when a note is trashed and restored (seen on 9.22.9). If an update changes that, the checks should turn it into an error. |
| **The "updated" date does not change** | UpNote keeps its own value, so an edited note does not jump to the top of lists sorted by date. |
| **Shared notes are refused** | Trashing could break the share link, so notes with one cannot be edited here. |
| **Permanent delete waits for a restart** | `upnote_delete_note` changes the local database. UpNote should upload that the next time it starts; this has not been verified. |
| **No attachment support** | The `files` table exists but attaching files requires an upload mechanism UpNote does not expose. |
| **Workspaces (Spaces) not scoped** | UpNote 9.22 added a `space` column to notes/notebooks/tags. Queries do not filter on it, so with two or more workspaces configured, tools read across all of them. Untested against multi-workspace data. |
| **IDs are UUIDs, not human-readable** | You need to run `upnote list notebooks` or `upnote list notes` to discover IDs before using commands that require them. |
| **No real-time sync detection** | The tool reads a snapshot of the database. Changes made in UpNote after the last query won't be visible until the next query. |

---

## License

MIT — see [LICENSE](LICENSE).

---

*This project is not affiliated with or endorsed by UpNote. Use at your own risk. Always maintain backups of your notes.*
