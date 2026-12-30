# 0002. Managed Imported Library & Non-Destructive Deduplication

## Context
Antigravity manages conversation folders under `~/.gemini/antigravity/brain/`, while generic custom roots scan up to depth 3 (which would surface every bundled image inside `assets/` as a standalone sidebar item). Re-importing an updated backup or the same `.zip` twice must neither destroy existing edits nor create identical duplicates.

## Decision
Store every **Imported Artifact** inside a dedicated auto-scanned managed root at `<dataDir>/imported/<slug>/` (depth-1 artifact file with depth-2 `assets/` excluded from top-level listing, matching the `brain` layout). On import, compute a content hash over the entry file and its referenced assets:
- Identical content hash already exists in the managed library → skip (idempotent re-import; still restores `★ Saved` if flagged in the bundle).
- Same slug with different content → allocate a unique numbered slug (`<slug>-2`, `<slug>-3`, ...) without overwriting the existing item.

## Consequences
- **Trade-offs:** Isolates imported items from Antigravity session cleanup and keeps sidebar listings clean of asset images, at the cost of maintaining one auto-discovered `auto:imported` root in the scanner.
- **Non-Scope:** No merge/diff UI, no overwrite confirmation wizard, and no automatic cloud sync across machines.
