<div align="center">

<img src="./assets/logo.svg" alt="Artifact Gallery logo" width="88" height="88" />

# Artifact Gallery

**One-Click Cross-Platform Artifact Browser, Offline Previewer & Portable Bundler for Google Antigravity**

[![version](https://img.shields.io/badge/version-v1.0.0-38bdf8?style=flat)](https://github.com/yaffiazmidev/antigravity-artifact-gallery/releases/tag/v1.0.0)
[![CI](https://github.com/yaffiazmidev/antigravity-artifact-gallery/actions/workflows/ci.yml/badge.svg)](https://github.com/yaffiazmidev/antigravity-artifact-gallery/actions/workflows/ci.yml)
[![node](https://img.shields.io/badge/node-%3E%3D20-22c55e?style=flat&logo=node.js&logoColor=white)](https://nodejs.org/)
[![runtime deps](https://img.shields.io/badge/runtime%20deps-0-38bdf8?style=flat)](#architecture--footprint)
[![platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-64748b?style=flat)](#quick-start)
[![license](https://img.shields.io/badge/license-MIT-22c55e?style=flat)](./LICENSE)

<p>
  <a href="#screenshots">Screenshots</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#features">Features</a> ·
  <a href="#architecture--footprint">Footprint</a> ·
  <a href="#security">Security</a> ·
  <a href="#development">Development</a>
</p>

</div>

---

`artifact-gallery` is a zero-dependency, offline-first local [MCP App](https://github.com/modelcontextprotocol/ext-apps) plugin for **Google Antigravity** (Desktop App, CLI `agy`, and IDE). It surfaces every Markdown, HTML, image, and PDF artifact across all local conversations and surfaces in a single sidebar & side-pane view—with instant offline previewing, lazy-loaded Mermaid diagrams, inline local image assets, and portable `.zip` export/import bundles.

## Screenshots

### Markdown, Mermaid & Syntax Highlighting (Dark Theme)
![Artifact Gallery Dark Theme — Markdown, Mermaid diagram, and syntax-highlighted code](./docs/screenshots/markdown-mermaid-dark.png)

### Live HTML Preview (Light Theme)
![Artifact Gallery Light Theme — Live HTML dashboard preview](./docs/screenshots/html-preview-light.png)

### Inline Local Image Assets & Research Charts (Dark Theme)
![Artifact Gallery Dark Theme — Inline local image asset inside Markdown reader](./docs/screenshots/markdown-assets-dark.png)

## Quick Start

Requires **Node.js 20+**. No `npm install` or build step is needed—`dist/server.cjs`, `dist/app.html`, and offline `assets/` are pre-bundled.

**macOS / Linux**
```bash
git clone https://github.com/yaffiazmidev/antigravity-artifact-gallery.git ~/.gemini/config/plugins/artifact-gallery
```

**Windows (PowerShell)**
```powershell
git clone https://github.com/yaffiazmidev/antigravity-artifact-gallery.git "$env:USERPROFILE\.gemini\config\plugins\artifact-gallery"
```

**Without Git (Release ZIP)**

Download `artifact-gallery-v1.0.0.zip` from [Releases](https://github.com/yaffiazmidev/antigravity-artifact-gallery/releases/tag/v1.0.0) and extract into:
- **macOS / Linux:** `~/.gemini/config/plugins/artifact-gallery`
- **Windows:** `%USERPROFILE%\.gemini\config\plugins\artifact-gallery`

Antigravity discovers the plugin automatically (refresh or restart the desktop app if the sidebar entry does not appear immediately).

## Features

| Capability | Details |
| :--- | :--- |
| **One-Click Entrypoints** | Native global sidebar entry (`Artifact Gallery`) + side pane `+` menu (`com.google.antigravity/ui.entrypoints`). |
| **Auto-Discovered Roots** | Scans `~/.gemini/antigravity/brain`, `antigravity-cli/brain`, `antigravity-ide/brain`, `users/*/brain`, and `${PLUGIN_DATA}/imported`. |
| **Offline Markdown Reader** | Syntax highlighting (`highlight.js`), lazy offline Mermaid rendering, GFM tables, GitHub/Obsidian callouts, and inline local image assets. |
| **Live HTML Preview** | Sandboxed `<iframe sandbox="allow-scripts">` with offline Tailwind CSS browser runtime and live light/dark host theme bridging. |
| **Portable `.zip` Bundles** | Pure-JS export/import (`fflate`) for single or all `★ Saved` artifacts; rewrites asset paths to relative `assets/` and deduplicates by SHA-256 content hash. |
| **Cross-Platform Actions** | OS-native reveal/open (`open`, `explorer.exe`, `xdg-open`), native file pickers with headless fallback, copy content/path, and Trash deletion. |

## Architecture & Footprint

| Artifact | Size | Role |
| :--- | ---: | :--- |
| `dist/app.html` | `375 KiB` | Self-contained MCP App UI loaded on every open (minified CSS + JS) |
| `dist/server.cjs` | `318 KiB` | Pre-bundled Node.js MCP server — **0 runtime `node_modules`** |
| `assets/mermaid.min.js` | `2.6 MiB` | Local offline Mermaid runtime, lazily loaded **only** when a doc has Mermaid blocks |
| `assets/tailwindcss.min.js` | `398 KiB` | Local offline Tailwind runtime injected into HTML previews when needed |
| Server runtime | `~58 MiB RSS` | Cold start ~110 ms, focus-only silent refresh (no background polling) |

Design records: [Domain Glossary](./docs/GLOSSARY.md) · [ADR 0001: Portable `.zip` Bundle Format](./docs/adr/0001-portable-zip-bundle-format.md) · [ADR 0002: Managed Import Library & Dedup](./docs/adr/0002-managed-import-library-and-dedup.md)

## Security

- **Root containment**: Canonical `fs.realpathSync` containment checks and symlink escape blocking on every read, image inline, open, and delete.
- **Sensitive file exclusion**: Automatically skips `.env`, `.secrets.*`, `.pem`, `.key`, `.resolved`, `.metadata.json`, and internal directories.
- **Safe OS execution**: Uses `execFile` with no shell interpolation and enforces an explicit allowlist of previewable extensions for direct open.
- **Sandboxed HTML preview**: Renders HTML inside `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">` with strict default CSP.
- **Archive hardening**: Pure-JS in-memory unzip validates zip-slip paths (POSIX & Windows drive letters), max entry count (`500`), and max uncompressed size (`64 MiB`) before writing anything to disk.

## Development

```bash
npm install
npm run build   # builds dist/app.html, dist/server.cjs, and copies assets/mermaid.min.js
npm test        # runs node --test (tested on macOS, Linux, and Windows on Node 20 & 22)
```

## Third-Party Notices

- `assets/tailwindcss.min.js`: Tailwind CSS browser runtime (MIT License).
- `assets/mermaid.min.js`: Mermaid diagram renderer, lazily loaded offline for Markdown diagrams (MIT License).
- Bundled dependencies: `@modelcontextprotocol/sdk`, `@modelcontextprotocol/ext-apps`, `fflate`, `highlight.js`.

## License

MIT — see [LICENSE](./LICENSE).
