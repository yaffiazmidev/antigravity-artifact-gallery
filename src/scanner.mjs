import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

const execFileAsync = promisify(execFile);

export const PREVIEW_TEXT_EXTS = new Set([".md", ".markdown", ".html", ".htm", ".txt", ".json", ".svg", ".canvas"]);
export const PREVIEW_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
export const SAFE_OPEN_EXTS = new Set([
  ".html",
  ".htm",
  ".md",
  ".markdown",
  ".txt",
  ".pdf",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".svg",
]);

const SKIP_DIRS = new Set([
  ".system_generated",
  ".user_uploaded",
  "browser_sandbox",
  ".git",
  "node_modules",
  "__pycache__",
  ".build",
  ".swiftpm",
  "tempmediaStorage",
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_FILES_PER_ROOT = 2000;
const MAX_TEXT_READ_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_READ_BYTES = 4 * 1024 * 1024;
const TITLE_CACHE_TTL_MS = 30_000;
const TAILWIND_CDN_SCRIPT_RE =
  /<script[^>]+src=["']https:\/\/www\.gstatic\.com\/antigravity\/web\/dev\/tailwindcss\.min\.js["'][^>]*>\s*<\/script>/gi;

const SAFE_ASSET_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".svg",
  ".css",
  ".js",
  ".woff",
  ".woff2",
  ".ttf",
]);
const MAX_BUNDLE_ENTRIES = 500;
const MAX_ASSET_COPY_BYTES = 16 * 1024 * 1024;
const MAX_ZIP_FILE_BYTES = 64 * 1024 * 1024;
const MAX_BUNDLE_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_SUMMARY_CHARS = 240;

function slugifyName(name) {
  const base = String(name || "artifact")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return (base || "artifact").slice(0, 64);
}

function escapeAppleScriptString(str) {
  return String(str || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function escapePowerShellSingleQuote(str) {
  return String(str || "").replace(/'/g, "''");
}

function isUserCanceledError(err) {
  const msg = `${err?.message || ""} ${err?.stderr || ""}`;
  return msg.includes("-128") || /user cancel/i.test(msg);
}

function isSafeZipEntryName(name) {
  const raw = String(name || "");
  if (!raw || raw.includes("\0")) return false;
  if (raw.startsWith("/") || raw.startsWith("\\") || /^[a-zA-Z]:/.test(raw)) return false;
  const parts = raw.split(/[\\/]/);
  return !parts.includes("..");
}

function defaultTrashDir(platform, env, dataDir) {
  if (platform === "darwin") return path.join(os.homedir(), ".Trash");
  if (platform === "linux") {
    const xdgData = env?.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
    return path.join(xdgData, "Trash", "files");
  }
  return path.join(dataDir, "trash");
}

function uniqueFallbackExportPath(downloadsDir, defaultName) {
  const dir = downloadsDir || path.join(os.homedir(), "Downloads");
  const ext = path.extname(defaultName) || ".zip";
  const stem = path.basename(defaultName, ext);
  let candidate = path.join(dir, `${stem}${ext}`);
  let n = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${stem}-${n}${ext}`);
    n += 1;
  }
  return candidate;
}

function readTranscriptTitle(realRoot, convId) {
  if (!convId || !UUID_RE.test(convId)) return "";
  const transcriptPath = path.join(realRoot, convId, ".system_generated", "logs", "transcript.jsonl");
  try {
    if (!fs.existsSync(transcriptPath)) return "";
    const fd = fs.openSync(transcriptPath, "r");
    let head = "";
    try {
      const buf = Buffer.alloc(16 * 1024);
      const read = fs.readSync(fd, buf, 0, buf.length, 0);
      head = buf.subarray(0, read).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
    for (const line of head.split(/\r?\n/).slice(0, 15)) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj?.type !== "USER_INPUT" || !obj.content) continue;
      const raw = String(obj.content);
      const reqMatch = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
      let text = (reqMatch ? reqMatch[1] : raw).replace(/\s+/g, " ").trim();
      text = text.replace(/^(?:\/[a-z0-9_-]+\s+)+/i, "").trim();
      if (!text) continue;
      return text.length > 64 ? `${text.slice(0, 61)}…` : text;
    }
  } catch {
    // ignore missing or unreadable transcript
  }
  return "";
}

function expandHome(inputPath) {
  if (!inputPath || typeof inputPath !== "string") return "";
  const trimmed = inputPath.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/")) return path.join(os.homedir(), trimmed.slice(2));
  return trimmed;
}

function stableId(seed) {
  return createHash("sha256").update(seed).digest("hex").slice(0, 16);
}

function readJsonFile(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

export function classifyExtension(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".html" || ext === ".htm") return "html";
  if (ext === ".md" || ext === ".markdown") return "markdown";
  if (PREVIEW_IMAGE_EXTS.has(ext) || ext === ".svg") return "image";
  if (ext === ".pdf") return "pdf";
  return "other";
}

function isSensitiveFilename(name) {
  const lower = name.toLowerCase();
  return (
    lower.startsWith(".") ||
    lower.endsWith(".metadata.json") ||
    lower.includes(".resolved") ||
    lower.includes(".secrets.") ||
    lower === ".env" ||
    lower.endsWith(".pem") ||
    lower.endsWith(".key")
  );
}

function titleFromFilename(name) {
  const base = path.basename(name, path.extname(name));
  return base.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function extractTitleFromContent(filePath, type, fallbackName) {
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(4096);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      const head = buf.subarray(0, bytesRead).toString("utf8");
      if (type === "html") {
        const match = head.match(/<title[^>]*>([^<]{1,120})<\/title>/i);
        if (match) return match[1].trim();
      }
      if (type === "markdown") {
        const lines = head.split(/\r?\n/);
        for (const line of lines) {
          const m = line.match(/^#\s+(.{1,120})$/);
          if (m) return m[1].trim();
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // ignore unreadable snippet
  }
  return titleFromFilename(fallbackName);
}

function readArtifactMetadata(filePath) {
  const metaPath = `${filePath}.metadata.json`;
  const raw = readJsonFile(metaPath, null);
  if (!raw || typeof raw !== "object") return null;
  return {
    summary: typeof raw.summary === "string" ? raw.summary.trim() : "",
    userFacing: typeof raw.userFacing === "boolean" ? raw.userFacing : undefined,
    requestFeedback: typeof raw.requestFeedback === "boolean" ? raw.requestFeedback : undefined,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : undefined,
  };
}

function isInsideRoot(realFilePath, realRootPath) {
  const normalizedRoot = realRootPath.endsWith(path.sep) ? realRootPath : realRootPath + path.sep;
  return realFilePath.startsWith(normalizedRoot);
}

function guessMime(ext) {
  switch (ext.toLowerCase()) {
    case ".png": return "image/png";
    case ".jpg":
    case ".jpeg": return "image/jpeg";
    case ".webp": return "image/webp";
    case ".gif": return "image/gif";
    case ".svg": return "image/svg+xml";
    default: return "application/octet-stream";
  }
}

export class ArtifactGalleryStore {
  constructor({
    dataDir,
    geminiHome = path.join(os.homedir(), ".gemini"),
    tailwindScriptPath = "",
    env = process.env,
    platform = process.platform,
    downloadsDir = path.join(os.homedir(), "Downloads"),
    fetchImpl = globalThis.fetch,
    execFileImpl = execFileAsync,
    trashDir,
  } = {}) {
    this.dataDir = dataDir || path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "artifact-gallery");
    this.geminiHome = geminiHome;
    this.tailwindScriptPath = tailwindScriptPath;
    this.env = env;
    this.platform = platform;
    this.downloadsDir = downloadsDir;
    this.fetchImpl = fetchImpl;
    this.execFileImpl = execFileImpl;
    this.trashDir = trashDir !== undefined ? trashDir : defaultTrashDir(this.platform, this.env, this.dataDir);
    this.importedDir = path.join(this.dataDir, "imported");
    this.stateFile = path.join(this.dataDir, "state.json");
    this._index = new Map();
    this._titleCache = { fetchedAt: 0, status: "no_env", map: new Map() };
    this._tailwindScript = null;
  }

  _loadTailwindScript() {
    if (this._tailwindScript !== null) return this._tailwindScript;
    try {
      if (this.tailwindScriptPath && fs.existsSync(this.tailwindScriptPath)) {
        this._tailwindScript = fs
          .readFileSync(this.tailwindScriptPath, "utf8")
          .replace(/<\/script>/gi, "<\\/script>");
        return this._tailwindScript;
      }
    } catch {
      // fall through
    }
    this._tailwindScript = "";
    return this._tailwindScript;
  }

  _inlineTailwindForPreview(html) {
    const raw = String(html || "");
    if (!TAILWIND_CDN_SCRIPT_RE.test(raw)) return raw;
    TAILWIND_CDN_SCRIPT_RE.lastIndex = 0;
    const tw = this._loadTailwindScript();
    if (!tw) return raw;
    return raw.replace(TAILWIND_CDN_SCRIPT_RE, () => `<script>${tw}</script>`);
  }

  _loadUserState() {
    const raw = readJsonFile(this.stateFile, {});
    return {
      favorites: Array.isArray(raw.favorites) ? raw.favorites : [],
    };
  }

  _saveUserState(state) {
    writeJsonAtomic(this.stateFile, {
      favorites: [...new Set(state.favorites)],
    });
  }

  discoverRoots() {
    const seenReal = new Set();
    const roots = [];

    const pushAuto = (id, label, account, candidatePath) => {
      if (!fs.existsSync(candidatePath)) return;
      let real;
      try {
        if (!fs.statSync(candidatePath).isDirectory()) return;
        real = fs.realpathSync(candidatePath);
      } catch {
        return;
      }
      if (seenReal.has(real)) return;
      seenReal.add(real);
      roots.push({
        id,
        label,
        account,
        path: real,
        kind: "auto",
        enabled: true,
        exists: true,
      });
    };

    pushAuto("auto:app", "Antigravity App", "Current App", path.join(this.geminiHome, "antigravity", "brain"));
    pushAuto("auto:cli", "Antigravity CLI", "Current CLI", path.join(this.geminiHome, "antigravity-cli", "brain"));
    pushAuto("auto:ide", "Antigravity IDE", "Current IDE", path.join(this.geminiHome, "antigravity-ide", "brain"));
    pushAuto("auto:imported", "Imported", "Imported", this.importedDir);

    const usersDir = path.join(this.geminiHome, "users");
    if (fs.existsSync(usersDir)) {
      try {
        for (const entry of fs.readdirSync(usersDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
          const userRoot = path.join(usersDir, entry.name);
          const candidates = [
            ["brain", path.join(userRoot, "brain")],
            ["app", path.join(userRoot, "antigravity", "brain")],
            ["cli", path.join(userRoot, "antigravity-cli", "brain")],
            ["ide", path.join(userRoot, "antigravity-ide", "brain")],
          ];
          for (const [suffix, candPath] of candidates) {
            pushAuto(
              `auto:user:${entry.name}:${suffix}`,
              `${entry.name} (${suffix})`,
              entry.name,
              candPath
            );
          }
        }
      } catch {
        // ignore unreadable users dir
      }
    }

    return roots;
  }

  toggleFavorite(artifactId) {
    const state = this._loadUserState();
    const set = new Set(state.favorites);
    let isFavorite = false;
    if (set.has(artifactId)) {
      set.delete(artifactId);
    } else {
      set.add(artifactId);
      isFavorite = true;
    }
    state.favorites = [...set];
    this._saveUserState(state);
    return { id: artifactId, isFavorite };
  }

  async _fetchConversationTitles(neededIds) {
    const lsAddr = this.env.ANTIGRAVITY_LS_ADDRESS;
    const csrf = this.env.ANTIGRAVITY_CSRF_TOKEN;
    if (!lsAddr || !csrf || typeof this.fetchImpl !== "function") {
      return { status: "no_env", map: new Map() };
    }

    const now = Date.now();
    if (now - this._titleCache.fetchedAt < TITLE_CACHE_TTL_MS && this._titleCache.status === "live") {
      return { status: this._titleCache.status, map: this._titleCache.map };
    }

    const map = new Map();
    const headers = {
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      "x-antigravity-csrf-token": csrf,
    };

    try {
      let pageToken = "";
      for (let page = 0; page < 10; page += 1) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2000);
        try {
          const body = { pageSize: 100, includeArchived: true };
          if (pageToken) body.pageToken = pageToken;
          const res = await this.fetchImpl(`http://${lsAddr}/product.v1.ConversationService/ListConversations`, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal: controller.signal,
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const json = await res.json();
          for (const conv of json.conversations || []) {
            if (!conv?.id) continue;
            map.set(conv.id, {
              title: conv.annotations?.title || conv.state?.summary || "",
              projectId: conv.metadata?.projectId || "",
              archived: Boolean(conv.annotations?.archived),
            });
          }
          pageToken = json.nextPageToken || "";
          if (!pageToken) break;
        } finally {
          clearTimeout(timer);
        }
      }

      // Fetch any missing conversation IDs directly
      const missing = [...neededIds].filter((id) => UUID_RE.test(id) && !map.has(id)).slice(0, 20);
      await Promise.all(
        missing.map(async (convId) => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 1500);
          try {
            const res = await this.fetchImpl(`http://${lsAddr}/product.v1.ConversationService/GetConversation`, {
              method: "POST",
              headers,
              body: JSON.stringify({ conversationId: convId }),
              signal: controller.signal,
            });
            if (!res.ok) return;
            const json = await res.json();
            const conv = json.conversation;
            if (conv?.id) {
              map.set(conv.id, {
                title: conv.annotations?.title || conv.state?.summary || "",
                projectId: conv.metadata?.projectId || "",
                archived: Boolean(conv.annotations?.archived),
              });
            }
          } catch {
            // ignore missing single conversation
          } finally {
            clearTimeout(timer);
          }
        })
      );

      this._titleCache = { fetchedAt: now, status: "live", map };
      return { status: "live", map };
    } catch {
      this._titleCache = { fetchedAt: now, status: "unavailable", map: new Map() };
      return { status: "unavailable", map: new Map() };
    }
  }

  _collectFilesFromRoot(root, includeScratch) {
    const found = [];
    const realRoot = root.path;
    const isBrainLayout = path.basename(realRoot) === "brain";
    const isManagedLayout = isBrainLayout || root.id === "auto:imported";
    const maxDepth = isManagedLayout ? (includeScratch ? 4 : 1) : 3;

    const walk = (dir, depth, topGroup, inScratch) => {
      if (found.length >= MAX_FILES_PER_ROOT || depth > maxDepth) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (found.length >= MAX_FILES_PER_ROOT) break;
        if (entry.name.startsWith(".")) continue;
        if (SKIP_DIRS.has(entry.name)) continue;

        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "scratch") {
            if (!includeScratch) continue;
            walk(fullPath, depth + 1, topGroup || path.basename(dir), true);
            continue;
          }
          walk(fullPath, depth + 1, topGroup || (depth === 0 ? entry.name : ""), inScratch);
          continue;
        }
        if (!entry.isFile()) continue;
        if (isSensitiveFilename(entry.name)) continue;

        const ext = path.extname(entry.name).toLowerCase();
        if (!PREVIEW_TEXT_EXTS.has(ext) && !PREVIEW_IMAGE_EXTS.has(ext) && ext !== ".pdf") continue;

        let realFile;
        let stat;
        try {
          realFile = fs.realpathSync(fullPath);
          if (!isInsideRoot(realFile, realRoot)) continue;
          stat = fs.statSync(realFile);
        } catch {
          continue;
        }

        const relPath = path.relative(realRoot, realFile);
        const convId = isBrainLayout && depth >= 1 ? relPath.split(path.sep)[0] : "";
        const type = classifyExtension(entry.name);
        const meta = readArtifactMetadata(realFile);
        const id = stableId(`${root.id}:${relPath}`);

        found.push({
          id,
          rootId: root.id,
          rootLabel: root.label,
          account: root.account,
          fileName: entry.name,
          relPath,
          fullPath: realFile,
          realRoot,
          fileUri: pathToFileURL(realFile).href,
          type,
          ext,
          sizeBytes: stat.size,
          modifiedAt: meta?.updatedAt || stat.mtime.toISOString(),
          summary: (meta?.summary || "").slice(0, MAX_SUMMARY_CHARS),
          userFacing: meta?.userFacing,
          requestFeedback: meta?.requestFeedback,
          conversationId: UUID_RE.test(convId) ? convId : "",
          groupLabel: topGroup || (isBrainLayout ? convId.slice(0, 8) : "root"),
          isScratch: inScratch,
          title: extractTitleFromContent(realFile, type, entry.name),
        });
      }
    };

    walk(realRoot, 0, "", false);
    return found;
  }

  async scan({
    type = "all",
    query = "",
    includeScratch = false,
    onlyFavorites = false,
    sort = "newest",
    maxItems = 0,
  } = {}) {
    const roots = this.discoverRoots();
    const userState = this._loadUserState();
    const favoriteSet = new Set(userState.favorites);

    const allItems = [];
    this._index.clear();
    const rootCounts = {};

    for (const root of roots) {
      rootCounts[root.id] = 0;
      if (!root.enabled || !root.exists) continue;
      const items = this._collectFilesFromRoot(root, includeScratch);
      rootCounts[root.id] = items.length;
      for (const item of items) {
        this._index.set(item.id, item);
        allItems.push(item);
      }
    }

    const convIds = new Set(allItems.map((a) => a.conversationId).filter(Boolean));
    const titleResult = await this._fetchConversationTitles(convIds);

    let usedTranscriptFallback = false;
    const enriched = allItems.map((item) => {
      const convInfo = item.conversationId ? titleResult.map.get(item.conversationId) : null;
      let conversationTitle = convInfo?.title || "";
      if (!conversationTitle && item.conversationId) {
        conversationTitle = readTranscriptTitle(item.realRoot, item.conversationId);
        if (conversationTitle) usedTranscriptFallback = true;
      }
      const isFavorite = favoriteSet.has(item.id);
      return {
        id: item.id,
        rootId: item.rootId,
        rootLabel: item.rootLabel,
        account: item.account,
        fileName: item.fileName,
        title: item.title,
        summary: item.summary,
        type: item.type,
        ext: item.ext,
        sizeBytes: item.sizeBytes,
        modifiedAt: item.modifiedAt,
        conversationId: item.conversationId,
        conversationTitle,
        projectId: convInfo?.projectId || "",
        groupLabel: item.groupLabel,
        userFacing: item.userFacing,
        requestFeedback: item.requestFeedback,
        isScratch: item.isScratch,
        isFavorite,
        filePath: item.fullPath,
        fileUri: item.fileUri,
      };
    });

    const q = String(query || "").trim().toLowerCase();
    const filtered = enriched.filter((item) => {
      if (type && type !== "all" && item.type !== type) return false;
      if (onlyFavorites && !item.isFavorite) return false;
      if (q) {
        const hay = [
          item.title,
          item.fileName,
          item.summary,
          item.conversationTitle,
          item.conversationId,
          item.rootLabel,
          item.account,
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      switch (sort) {
        case "oldest":
          return Date.parse(a.modifiedAt) - Date.parse(b.modifiedAt);
        case "title":
          return a.title.localeCompare(b.title);
        case "size":
          return b.sizeBytes - a.sizeBytes;
        case "newest":
        default:
          return Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt);
      }
    });

    const typeCounts = { all: enriched.length, html: 0, markdown: 0, image: 0, pdf: 0, other: 0 };
    for (const item of enriched) {
      typeCounts[item.type] = (typeCounts[item.type] || 0) + 1;
    }

    const limit = Number(maxItems) > 0 ? Math.floor(Number(maxItems)) : 0;
    const truncated = Boolean(limit && filtered.length > limit);
    const artifacts = truncated ? filtered.slice(0, limit) : filtered;

    return {
      artifacts,
      truncated,
      roots: roots.map((r) => ({ ...r, count: rootCounts[r.id] || 0 })),
      totals: {
        all: enriched.length,
        filtered: filtered.length,
        favorites: enriched.filter((i) => i.isFavorite).length,
        byType: typeCounts,
      },
      titlesStatus:
        titleResult.status === "live"
          ? "live"
          : usedTranscriptFallback
            ? "transcript"
            : titleResult.status,
      scannedAt: new Date().toISOString(),
    };
  }

  _resolveSafeArtifact(artifactId) {
    let entry = this._index.get(artifactId);
    if (!entry) {
      // Rebuild index once in case server restarted
      for (const root of this.discoverRoots()) {
        if (!root.enabled || !root.exists) continue;
        for (const item of this._collectFilesFromRoot(root, true)) {
          this._index.set(item.id, item);
        }
      }
      entry = this._index.get(artifactId);
    }
    if (!entry) throw new Error("Artifact not found. Refresh the gallery and try again.");
    const realFile = fs.realpathSync(entry.fullPath);
    const realRoot = fs.realpathSync(entry.realRoot);
    if (!isInsideRoot(realFile, realRoot)) {
      throw new Error("Access denied: artifact path escaped its configured root.");
    }
    return { ...entry, fullPath: realFile };
  }

  getArtifact(artifactId) {
    const entry = this._resolveSafeArtifact(artifactId);
    const stat = fs.statSync(entry.fullPath);
    const userState = this._loadUserState();
    const base = {
      id: entry.id,
      fileName: entry.fileName,
      title: entry.title,
      summary: entry.summary,
      type: entry.type,
      ext: entry.ext,
      sizeBytes: stat.size,
      modifiedAt: entry.modifiedAt,
      rootLabel: entry.rootLabel,
      account: entry.account,
      conversationId: entry.conversationId,
      filePath: entry.fullPath,
      fileUri: entry.fileUri,
      isFavorite: userState.favorites.includes(entry.id),
    };

    if (PREVIEW_IMAGE_EXTS.has(entry.ext)) {
      if (stat.size > MAX_IMAGE_READ_BYTES) {
        return { ...base, truncated: true, message: `Image exceeds ${MAX_IMAGE_READ_BYTES / (1024 * 1024)} MiB preview limit. Use Open / Reveal.` };
      }
      const data = fs.readFileSync(entry.fullPath);
      return {
        ...base,
        truncated: false,
        dataUri: `data:${guessMime(entry.ext)};base64,${data.toString("base64")}`,
      };
    }

    if (entry.ext === ".pdf") {
      return { ...base, truncated: false, message: "PDF preview is available via Open in Browser or Side Pane." };
    }

    const buf = fs.readFileSync(entry.fullPath);
    const truncated = buf.length > MAX_TEXT_READ_BYTES;
    const content = buf.subarray(0, MAX_TEXT_READ_BYTES).toString("utf8");
    const previewHtml =
      entry.type === "html"
        ? this._inlineHtmlLocalImages(this._inlineTailwindForPreview(content), entry)
        : undefined;
    const inlineImages = entry.type === "markdown" ? this._collectMarkdownInlineImages(content, entry) : undefined;
    return {
      ...base,
      truncated,
      content,
      ...(previewHtml ? { previewHtml } : {}),
      ...(inlineImages && Object.keys(inlineImages).length ? { inlineImages } : {}),
    };
  }

  _resolveLocalAsset(rawRef, docDir, realRoot, allowedExts, maxBytes) {
    const trimmed = String(rawRef || "").trim();
    if (!trimmed || /^(https?:|data:|mailto:|tel:|#|javascript:)/i.test(trimmed)) return null;
    const clean = trimmed.replace(/[?#].*$/, "").replace(/^<|>$/g, "");
    if (!clean) return null;

    const candidates = path.isAbsolute(clean)
      ? [clean]
      : [path.resolve(docDir, clean), path.resolve(docDir, "assets", path.basename(clean))];

    for (const cand of candidates) {
      try {
        if (!fs.existsSync(cand)) continue;
        const realAsset = fs.realpathSync(cand);
        if (!isInsideRoot(realAsset, realRoot)) continue;
        const ext = path.extname(realAsset).toLowerCase();
        if (!allowedExts.has(ext)) continue;
        const st = fs.statSync(realAsset);
        if (!st.isFile() || st.size > maxBytes) continue;
        return { realPath: realAsset, ext, size: st.size };
      } catch {
        // ignore unreadable asset
      }
    }
    return null;
  }

  _inlineHtmlLocalImages(html, entry) {
    let realRoot;
    try {
      realRoot = fs.realpathSync(entry.realRoot);
    } catch {
      return html;
    }
    const docDir = path.dirname(entry.fullPath);
    const imgExts = new Set([...PREVIEW_IMAGE_EXTS, ".svg"]);
    let totalBytes = 0;
    const maxTotalBytes = 24 * 1024 * 1024;
    const cache = new Map();

    return html.replace(/\bsrc=(["'])([^"']+)\1/gi, (full, quote, ref) => {
      if (cache.has(ref)) return `src=${quote}${cache.get(ref)}${quote}`;
      const resolved = this._resolveLocalAsset(ref, docDir, realRoot, imgExts, MAX_IMAGE_READ_BYTES);
      if (!resolved || totalBytes + resolved.size > maxTotalBytes) return full;
      try {
        const uri = `data:${guessMime(resolved.ext)};base64,${fs.readFileSync(resolved.realPath).toString("base64")}`;
        totalBytes += resolved.size;
        cache.set(ref, uri);
        return `src=${quote}${uri}${quote}`;
      } catch {
        return full;
      }
    });
  }

  _collectMarkdownInlineImages(content, entry) {
    const noCode = content.replace(/```[\s\S]*?```/g, "");
    const refs = new Set();
    for (const m of noCode.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)) {
      refs.add(m[1].trim());
    }
    for (const m of noCode.matchAll(/!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)) {
      refs.add(m[1].trim());
    }
    if (!refs.size) return {};

    const docDir = path.dirname(entry.fullPath);
    let realRoot;
    try {
      realRoot = fs.realpathSync(entry.realRoot);
    } catch {
      return {};
    }

    const imgExts = new Set([...PREVIEW_IMAGE_EXTS, ".svg"]);
    const images = {};
    let totalBytes = 0;
    const maxTotalBytes = 24 * 1024 * 1024;

    for (const rawRef of refs) {
      const resolved = this._resolveLocalAsset(rawRef, docDir, realRoot, imgExts, MAX_IMAGE_READ_BYTES);
      if (!resolved || totalBytes + resolved.size > maxTotalBytes) continue;
      try {
        totalBytes += resolved.size;
        images[rawRef] = `data:${guessMime(resolved.ext)};base64,${fs.readFileSync(resolved.realPath).toString("base64")}`;
      } catch {
        // ignore unreadable image
      }
    }
    return images;
  }

  async openExternal(artifactId, action = "reveal") {
    const entry = this._resolveSafeArtifact(artifactId);
    if (action !== "reveal" && action !== "open") {
      throw new Error(`Unsupported action: ${action}`);
    }
    if (action === "open" && !SAFE_OPEN_EXTS.has(entry.ext)) {
      throw new Error(`Opening "${entry.ext}" directly is blocked for safety. Use Reveal in folder instead.`);
    }

    if (this.platform === "darwin") {
      const args = action === "reveal" ? ["-R", entry.fullPath] : [entry.fullPath];
      await this.execFileImpl("/usr/bin/open", args);
      return { ok: true, action, path: entry.fullPath };
    }
    if (this.platform === "win32") {
      const args = action === "reveal" ? [`/select,${entry.fullPath}`] : [entry.fullPath];
      await this.execFileImpl("explorer.exe", args);
      return { ok: true, action, path: entry.fullPath };
    }
    const target = action === "reveal" ? path.dirname(entry.fullPath) : entry.fullPath;
    await this.execFileImpl("xdg-open", [target]);
    return { ok: true, action, path: entry.fullPath };
  }

  _moveFileToTrash(filePath) {
    if (!fs.existsSync(filePath)) return null;
    if (this.trashDir) {
      try {
        fs.mkdirSync(this.trashDir, { recursive: true });
        const ext = path.extname(filePath);
        const base = path.basename(filePath, ext);
        let dest = path.join(this.trashDir, `${base}${ext}`);
        if (fs.existsSync(dest)) {
          dest = path.join(this.trashDir, `${base}-${Date.now()}${ext}`);
        }
        try {
          fs.renameSync(filePath, dest);
        } catch {
          fs.cpSync(filePath, dest, { recursive: true });
          fs.rmSync(filePath, { recursive: true, force: true });
        }
        return dest;
      } catch {
        // Fall back to direct removal if Trash is unavailable
      }
    }
    fs.rmSync(filePath, { recursive: true, force: true });
    return null;
  }

  deleteArtifact(artifactId) {
    const entry = this._resolveSafeArtifact(artifactId);
    const stat = fs.statSync(entry.fullPath);
    if (!stat.isFile()) {
      throw new Error("Only individual artifact files can be deleted.");
    }
    let trashedPath;
    if (entry.rootId === "auto:imported" && fs.existsSync(this.importedDir)) {
      const realImported = fs.realpathSync(this.importedDir);
      const itemDir = path.dirname(entry.fullPath);
      if (path.dirname(itemDir) === realImported) {
        trashedPath = this._moveFileToTrash(itemDir);
      }
    }
    if (!trashedPath && fs.existsSync(entry.fullPath)) {
      trashedPath = this._moveFileToTrash(entry.fullPath);
      const metaPath = `${entry.fullPath}.metadata.json`;
      if (fs.existsSync(metaPath)) {
        this._moveFileToTrash(metaPath);
      }
    }

    this._index.delete(entry.id);
    const userState = this._loadUserState();
    userState.favorites = userState.favorites.filter((fid) => fid !== entry.id);
    this._saveUserState(userState);

    return {
      ok: true,
      id: entry.id,
      fileName: entry.fileName,
      trashedPath,
    };
  }

  async _pickZipPath(kind, defaultName = "artifact-bundle.zip") {
    if (this.platform === "darwin") {
      const script =
        kind === "save"
          ? `POSIX path of (choose file name with prompt "Export Artifact Bundle (.zip)" default name "${escapeAppleScriptString(defaultName)}" default location (path to downloads folder))`
          : `POSIX path of (choose file with prompt "Import Artifact Bundle (.zip)" of type {"zip"} default location (path to downloads folder))`;
      try {
        const { stdout } = await this.execFileImpl("/usr/bin/osascript", ["-e", script]);
        const chosen = String(stdout || "").trim();
        return chosen ? { path: chosen } : { path: null, canceled: true };
      } catch (err) {
        if (isUserCanceledError(err)) return { path: null, canceled: true };
        return { path: null, unavailable: true };
      }
    }

    if (this.platform === "win32") {
      const downloads = escapePowerShellSingleQuote(this.downloadsDir);
      const psScript =
        kind === "save"
          ? `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.SaveFileDialog; $d.Title = 'Export Artifact Bundle (.zip)'; $d.Filter = 'Zip Archives (*.zip)|*.zip'; $d.InitialDirectory = '${downloads}'; $d.FileName = '${escapePowerShellSingleQuote(defaultName)}'; if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.FileName }`
          : `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.OpenFileDialog; $d.Title = 'Import Artifact Bundle (.zip)'; $d.Filter = 'Zip Archives (*.zip)|*.zip'; $d.InitialDirectory = '${downloads}'; if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.FileName }`;
      try {
        const { stdout } = await this.execFileImpl("powershell.exe", [
          "-NoProfile",
          "-NonInteractive",
          "-STA",
          "-Command",
          psScript,
        ]);
        const chosen = String(stdout || "").trim();
        return chosen ? { path: chosen } : { path: null, canceled: true };
      } catch {
        return { path: null, unavailable: true };
      }
    }

    // Linux / other POSIX: try zenity, then kdialog
    const downloadsDir = this.downloadsDir;
    const defaultTarget = path.join(downloadsDir, defaultName);
    const linuxPickers =
      kind === "save"
        ? [
            ["zenity", ["--file-selection", "--save", "--confirm-overwrite", "--title=Export Artifact Bundle (.zip)", `--filename=${defaultTarget}`]],
            ["kdialog", ["--getsavefilename", defaultTarget, "*.zip"]],
          ]
        : [
            ["zenity", ["--file-selection", "--title=Import Artifact Bundle (.zip)", "--file-filter=Artifact bundles (*.zip) | *.zip", `--filename=${downloadsDir}/`]],
            ["kdialog", ["--getopenfilename", downloadsDir, "*.zip"]],
          ];

    for (const [cmd, args] of linuxPickers) {
      try {
        const { stdout } = await this.execFileImpl(cmd, args);
        const chosen = String(stdout || "").trim();
        return chosen ? { path: chosen } : { path: null, canceled: true };
      } catch (err) {
        if (err?.code === "ENOENT") continue;
        if (err?.code === 1 || err?.code === "1" || isUserCanceledError(err)) {
          return { path: null, canceled: true };
        }
      }
    }
    return { path: null, unavailable: true };
  }

  _bundleTextAssets(content, entry) {
    const docDir = path.dirname(entry.fullPath);
    let realRoot;
    try {
      realRoot = fs.realpathSync(entry.realRoot);
    } catch {
      return { content, assets: [] };
    }

    const byRealPath = new Map();
    const usedNames = new Set();
    const assets = [];

    const registerRef = (rawRef) => {
      const resolved = this._resolveLocalAsset(rawRef, docDir, realRoot, SAFE_ASSET_EXTS, MAX_ASSET_COPY_BYTES);
      if (!resolved) return null;
      const { realPath: realAsset, ext } = resolved;
      if (byRealPath.has(realAsset)) return byRealPath.get(realAsset);

      const rawBase = path.basename(realAsset).replace(/[^\w.\-]/g, "_");
      const stem = path.basename(rawBase, ext) || "asset";
      let destName = `${stem}${ext}`;
      let n = 2;
      while (usedNames.has(destName.toLowerCase())) {
        destName = `${stem}-${n}${ext}`;
        n += 1;
      }
      usedNames.add(destName.toLowerCase());
      const relTarget = `assets/${destName}`;
      byRealPath.set(realAsset, relTarget);
      assets.push({ realPath: realAsset, relPath: relTarget, fileName: destName });
      return relTarget;
    };

    if (entry.type === "markdown") {
      // Mask fenced code blocks so examples inside code fences are never rewritten
      const fences = [];
      const masked = content.replace(/```[\s\S]*?```/g, (m) => {
        const idx = fences.length;
        fences.push(m);
        return `@@FENCE_${idx}@@`;
      });
      const rewritten = masked
        .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (full, alt, ref) => {
          const next = registerRef(ref);
          return next ? `![${alt}](${next})` : full;
        })
        .replace(/!\[\[([^\]|]+)(\|[^\]]*)?\]\]/g, (full, ref, cap = "") => {
          const next = registerRef(ref);
          return next ? `![[${next}${cap}]]` : full;
        })
        .replace(/@@FENCE_(\d+)@@/g, (_, idx) => fences[Number(idx)] || "");
      return { content: rewritten, assets };
    }

    if (entry.type === "html") {
      const rewritten = content.replace(/\b(src|href)=(["'])([^"']+)\2/gi, (full, attr, quote, ref) => {
        const next = registerRef(ref);
        return next ? `${attr}=${quote}${next}${quote}` : full;
      });
      return { content: rewritten, assets };
    }

    return { content, assets: [] };
  }

  _computeItemHash(entryName, entryBytes, assetList) {
    const hash = createHash("sha256");
    hash.update(entryName);
    hash.update("\0");
    hash.update(entryBytes);
    const sorted = [...assetList].sort((a, b) => a.relPath.localeCompare(b.relPath));
    for (const a of sorted) {
      hash.update("\0");
      hash.update(a.relPath);
      hash.update("\0");
      hash.update(a.bytes);
    }
    return hash.digest("hex");
  }

  _collectImportedHashes() {
    const map = new Map();
    if (!fs.existsSync(this.importedDir)) return map;
    let realImported;
    try {
      realImported = fs.realpathSync(this.importedDir);
    } catch {
      return map;
    }
    for (const dirEntry of fs.readdirSync(realImported, { withFileTypes: true })) {
      if (!dirEntry.isDirectory() || dirEntry.name.startsWith(".")) continue;
      const slugDir = path.join(realImported, dirEntry.name);
      const files = fs
        .readdirSync(slugDir, { withFileTypes: true })
        .filter((f) => f.isFile() && !f.name.startsWith(".") && !f.name.endsWith(".metadata.json"));
      const entryFile = files[0];
      if (!entryFile) continue;

      const fullPath = path.join(slugDir, entryFile.name);
      const relPath = path.join(dirEntry.name, entryFile.name);
      const artifactId = stableId(`auto:imported:${relPath}`);
      const meta = readArtifactMetadata(fullPath);
      if (meta?.bundleHash) {
        map.set(meta.bundleHash, artifactId);
        continue;
      }
      try {
        const entryBytes = fs.readFileSync(fullPath);
        const assetsDir = path.join(slugDir, "assets");
        const assetList = [];
        if (fs.existsSync(assetsDir) && fs.statSync(assetsDir).isDirectory()) {
          for (const af of fs.readdirSync(assetsDir, { withFileTypes: true })) {
            if (!af.isFile() || af.name.startsWith(".")) continue;
            assetList.push({
              relPath: `assets/${af.name}`,
              bytes: fs.readFileSync(path.join(assetsDir, af.name)),
            });
          }
        }
        map.set(this._computeItemHash(entryFile.name, entryBytes, assetList), artifactId);
      } catch {
        // skip unreadable existing item
      }
    }
    return map;
  }

  async exportZip({ mode = "single", id = "", zipPath = "" } = {}) {
    const userState = this._loadUserState();
    const favSet = new Set(userState.favorites);
    let entries = [];
    let defaultName = "";

    if (mode === "single") {
      if (!id) throw new Error("Artifact id is required for single export.");
      const entry = this._resolveSafeArtifact(id);
      entries = [entry];
      defaultName = `${slugifyName(path.basename(entry.fileName, entry.ext))}.zip`;
    } else if (mode === "saved") {
      await this.scan({ includeScratch: false });
      entries = [...this._index.values()].filter((e) => favSet.has(e.id));
      if (!entries.length) {
        throw new Error("No ★ Saved artifacts to export.");
      }
      const dateStr = new Date().toISOString().slice(0, 10);
      defaultName = `antigravity-saved-${dateStr}.zip`;
    } else {
      throw new Error(`Unsupported export mode: ${mode}`);
    }

    let finalZipPath = zipPath ? path.resolve(expandHome(zipPath)) : "";
    if (!finalZipPath) {
      const picked = await this._pickZipPath("save", defaultName);
      if (picked.canceled) return { ok: false, canceled: true };
      finalZipPath = picked.path || uniqueFallbackExportPath(this.downloadsDir, defaultName);
    }
    if (!finalZipPath.toLowerCase().endsWith(".zip")) finalZipPath += ".zip";

    const usedSlugs = new Set();
    const manifestItems = [];
    const zipEntries = {};
    let assetCount = 0;

    for (const entry of entries) {
      const baseSlug = slugifyName(path.basename(entry.fileName, entry.ext));
      let slug = baseSlug;
      let n = 2;
      while (usedSlugs.has(slug)) {
        slug = `${baseSlug}-${n}`;
        n += 1;
      }
      usedSlugs.add(slug);

      const safeFileName = path.basename(entry.fileName).replace(/[^\w.\-]/g, "_");
      let entryBytes;
      const assetList = [];

      if (entry.type === "markdown" || entry.type === "html") {
        const rawText = fs.readFileSync(entry.fullPath, "utf8");
        const bundled = this._bundleTextAssets(rawText, entry);
        entryBytes = Buffer.from(bundled.content, "utf8");
        for (const a of bundled.assets) {
          const bytes = fs.readFileSync(a.realPath);
          zipEntries[`items/${slug}/${a.relPath}`] = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          assetList.push({ relPath: a.relPath, bytes });
          assetCount += 1;
        }
      } else {
        entryBytes = fs.readFileSync(entry.fullPath);
      }

      zipEntries[`items/${slug}/${safeFileName}`] = new Uint8Array(
        entryBytes.buffer,
        entryBytes.byteOffset,
        entryBytes.byteLength
      );

      const contentHash = this._computeItemHash(safeFileName, entryBytes, assetList);
      manifestItems.push({
        slug,
        entryFile: safeFileName,
        title: entry.title || safeFileName,
        type: entry.type,
        modifiedAt: entry.modifiedAt,
        summary: entry.summary || "",
        isFavorite: favSet.has(entry.id),
        contentHash,
        assets: assetList.map((a) => a.relPath),
      });
    }

    const manifestJson = JSON.stringify(
      {
        version: 1,
        exportedAt: new Date().toISOString(),
        count: manifestItems.length,
        items: manifestItems,
      },
      null,
      2
    );
    zipEntries["manifest.json"] = strToU8(manifestJson);

    const zipped = zipSync(zipEntries, { level: 6 });
    fs.mkdirSync(path.dirname(finalZipPath), { recursive: true });
    const tmpZip = `${finalZipPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpZip, zipped);
    fs.renameSync(tmpZip, finalZipPath);

    return {
      ok: true,
      canceled: false,
      zipPath: finalZipPath,
      count: manifestItems.length,
      assetCount,
    };
  }

  async importZip({ zipPath = "" } = {}) {
    let chosenZip = zipPath ? path.resolve(expandHome(zipPath)) : "";
    if (!chosenZip) {
      const picked = await this._pickZipPath("open");
      if (picked.canceled) return { ok: false, canceled: true };
      if (!picked.path) return { ok: false, canceled: false, needsPath: true };
      chosenZip = picked.path;
    }
    if (!fs.existsSync(chosenZip) || !fs.statSync(chosenZip).isFile()) {
      throw new Error("Selected .zip file does not exist.");
    }
    const zipStat = fs.statSync(chosenZip);
    if (zipStat.size > MAX_ZIP_FILE_BYTES) {
      throw new Error(`Archive exceeds ${MAX_ZIP_FILE_BYTES / (1024 * 1024)} MiB size limit.`);
    }

    const rawZip = fs.readFileSync(chosenZip);
    const zipU8 = new Uint8Array(rawZip.buffer, rawZip.byteOffset, rawZip.byteLength);

    let entryCount = 0;
    let totalUncompressed = 0;
    let extracted;
    try {
      extracted = unzipSync(zipU8, {
        filter(file) {
          if (!isSafeZipEntryName(file.name)) {
            throw new Error(`Blocked unsafe path in archive: ${file.name}`);
          }
          entryCount += 1;
          if (entryCount > MAX_BUNDLE_ENTRIES) {
            throw new Error(`Invalid archive entry count (exceeds ${MAX_BUNDLE_ENTRIES}).`);
          }
          totalUncompressed += Number(file.originalSize || 0);
          if (totalUncompressed > MAX_BUNDLE_UNCOMPRESSED_BYTES) {
            throw new Error(`Archive exceeds ${MAX_BUNDLE_UNCOMPRESSED_BYTES / (1024 * 1024)} MiB uncompressed limit.`);
          }
          return !file.name.endsWith("/") && !file.name.endsWith("\\");
        },
      });
    } catch (err) {
      if (
        err instanceof Error &&
        /(Blocked unsafe path|Invalid archive entry count|uncompressed limit)/i.test(err.message)
      ) {
        throw err;
      }
      throw new Error(`Invalid .zip archive: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (entryCount === 0) {
      throw new Error("Invalid archive entry count (0).");
    }

    const filesByKey = new Map();
    for (const [k, v] of Object.entries(extracted)) {
      filesByKey.set(k.replace(/\\/g, "/"), v);
    }

    const manifestBytes = filesByKey.get("manifest.json");
    if (!manifestBytes) {
      throw new Error("Not a valid Artifact Bundle: missing manifest.json.");
    }
    let manifest;
    try {
      manifest = JSON.parse(strFromU8(manifestBytes));
    } catch {
      throw new Error("Not a valid Artifact Bundle: corrupted manifest.json.");
    }
    if (manifest?.version !== 1 || !Array.isArray(manifest.items)) {
      throw new Error("Unsupported Artifact Bundle manifest version.");
    }

    fs.mkdirSync(this.importedDir, { recursive: true });
    const existingHashes = this._collectImportedHashes();
    const userState = this._loadUserState();
    const favSet = new Set(userState.favorites);

    let imported = 0;
    let skipped = 0;
    let firstImportedId = null;

    for (const item of manifest.items) {
      if (!item || typeof item !== "object") continue;
      const srcSlug = slugifyName(item.slug || item.entryFile);
      const rawSlug = path.basename(String(item.slug || srcSlug));
      const entryFile = path.basename(String(item.entryFile || ""));
      if (!entryFile || isSensitiveFilename(entryFile)) continue;
      const ext = path.extname(entryFile).toLowerCase();
      if (!PREVIEW_TEXT_EXTS.has(ext) && !PREVIEW_IMAGE_EXTS.has(ext) && ext !== ".pdf") continue;

      const entryU8 = filesByKey.get(`items/${rawSlug}/${entryFile}`);
      if (!entryU8) continue;
      const entryBytes = Buffer.from(entryU8.buffer, entryU8.byteOffset, entryU8.byteLength);

      const assetList = [];
      for (const rawAsset of Array.isArray(item.assets) ? item.assets : []) {
        const assetName = path.basename(String(rawAsset || ""));
        if (!assetName || isSensitiveFilename(assetName)) continue;
        const aExt = path.extname(assetName).toLowerCase();
        if (!SAFE_ASSET_EXTS.has(aExt)) continue;
        const assetU8 = filesByKey.get(`items/${rawSlug}/assets/${assetName}`);
        if (!assetU8 || assetU8.byteLength > MAX_ASSET_COPY_BYTES) continue;
        assetList.push({
          fileName: assetName,
          relPath: `assets/${assetName}`,
          bytes: Buffer.from(assetU8.buffer, assetU8.byteOffset, assetU8.byteLength),
        });
      }

      const actualHash = this._computeItemHash(entryFile, entryBytes, assetList);
      if (existingHashes.has(actualHash)) {
        skipped += 1;
        const existingId = existingHashes.get(actualHash);
        if (item.isFavorite && existingId) favSet.add(existingId);
        continue;
      }

      let destSlug = srcSlug;
      let n = 2;
      while (fs.existsSync(path.join(this.importedDir, destSlug))) {
        destSlug = `${srcSlug}-${n}`;
        n += 1;
      }

      const destDir = path.join(this.importedDir, destSlug);
      fs.mkdirSync(destDir, { recursive: true });
      const destEntry = path.join(destDir, entryFile);
      fs.writeFileSync(destEntry, entryBytes);
      if (assetList.length) {
        const destAssets = path.join(destDir, "assets");
        fs.mkdirSync(destAssets, { recursive: true });
        for (const a of assetList) {
          fs.writeFileSync(path.join(destAssets, a.fileName), a.bytes);
        }
      }

      writeJsonAtomic(`${destEntry}.metadata.json`, {
        summary: String(item.summary || "").slice(0, MAX_SUMMARY_CHARS),
        updatedAt: item.modifiedAt || new Date().toISOString(),
        bundleHash: actualHash,
      });

      const newId = stableId(`auto:imported:${path.join(destSlug, entryFile)}`);
      existingHashes.set(actualHash, newId);
      if (item.isFavorite) favSet.add(newId);
      if (!firstImportedId) firstImportedId = newId;
      imported += 1;
    }

    userState.favorites = [...favSet];
    this._saveUserState(userState);

    return {
      ok: true,
      canceled: false,
      imported,
      skipped,
      total: manifest.items.length,
      firstImportedId,
    };
  }
}
