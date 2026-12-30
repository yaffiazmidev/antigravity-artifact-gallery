# 0001. Portable `.zip` Artifact Bundle Format & Relative Asset Rewriting

## Context
Artifacts frequently embed local images via machine-specific absolute paths (e.g., `/Users/.../brain/<id>/assets/01.png`) or relative/wikilink references, while their parent conversation folders can also hold large unrelated scratch files. The legacy flat export copied top-level files only and left absolute paths broken.

## Decision
Use a single portable `.zip` **Artifact Bundle** (replacing the legacy flat export) structured as:
- `manifest.json` (schema `version: 1`, `exportedAt`, and per-item portable metadata: `slug`, `entryFile`, `title`, `type`, `modifiedAt`, `summary`, `isFavorite`, `contentHash`, `assets[]` — explicitly excluding machine paths and `conversationId`).
- `items/<slug>/<entryFile>` and `items/<slug>/assets/<assetFile>` containing only **Asset** files explicitly referenced by the exported Markdown/HTML document.
- During export, rewrite local asset references in the exported copy to relative `assets/<assetFile>` links without modifying the original file on disk; keep those relative links intact on import.

## Consequences
- **Trade-offs:** Bundles stay small, self-contained, and editable outside Antigravity (Obsidian/VS Code) instead of bloating Markdown with base64 or copying unreferenced scratch/video files.
- **Compatibility:** Supports both single-artifact export (1 item) and bulk `★ Saved` export (N items) under one unified archive schema.
- **Non-Scope:** No folder-only export format, no encryption/password-protected archives, no loose non-zip file import, and no migration of conversation transcripts, notes, or tags.
