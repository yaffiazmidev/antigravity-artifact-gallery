import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { ArtifactGalleryStore } from "./scanner.mjs";

const CURRENT_DIR =
  typeof __dirname === "string" ? __dirname : path.dirname(fileURLToPath(import.meta.url));
const APP_URI = "ui://artifact-gallery/app.html";
const APP_MIME_TYPE = "text/html;profile=mcp-app";
const DEFAULT_HTML_PATH = path.resolve(CURRENT_DIR, "..", "dist", "app.html");
const DEFAULT_TAILWIND_PATH = path.resolve(CURRENT_DIR, "..", "assets", "tailwindcss.min.js");
const DEFAULT_MERMAID_PATH = path.resolve(CURRENT_DIR, "..", "assets", "mermaid.min.js");
const INITIAL_TRAJECTORY_LIMIT = 250;

const store = new ArtifactGalleryStore({
  dataDir: process.env.ARTIFACT_GALLERY_DATA,
  tailwindScriptPath: DEFAULT_TAILWIND_PATH,
});

let cachedMermaidScript = null;

function loadAppHtml() {
  const htmlPath = process.env.ARTIFACT_GALLERY_HTML || DEFAULT_HTML_PATH;
  return fs.readFileSync(htmlPath, "utf8");
}

function loadMermaidScript() {
  if (cachedMermaidScript !== null) return cachedMermaidScript;
  const fallbackNodeModules = path.resolve(CURRENT_DIR, "..", "node_modules", "mermaid", "dist", "mermaid.min.js");
  const target = fs.existsSync(DEFAULT_MERMAID_PATH) ? DEFAULT_MERMAID_PATH : fallbackNodeModules;
  cachedMermaidScript = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
  return cachedMermaidScript;
}

function jsonResult(data, summaryText) {
  return {
    content: [{ type: "text", text: summaryText || JSON.stringify(data) }],
    structuredContent: data,
  };
}

function errorResult(err) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

function reqString(args, key) {
  const val = args?.[key];
  if (typeof val !== "string" || !val) {
    throw new Error(`Missing required string argument: ${key}`);
  }
  return val;
}

const APP_ONLY_META = { ui: { visibility: ["app"] } };

const TOOLS = [
  {
    name: "open_artifact_gallery",
    title: "Artifact Gallery",
    description:
      "Open the global one-click Artifact Gallery to browse, search, preview, save, and export/import artifacts across all chats.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional initial search filter." },
        type: { type: "string", enum: ["all", "html", "markdown", "image", "pdf", "other"] },
        includeScratch: { type: "boolean" },
      },
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      "ui/resourceUri": APP_URI,
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "global", title: "Artifact Gallery" },
          { type: "aux_pane", title: "Artifact Gallery", hideFloatingComposer: true },
        ],
      },
    },
  },
  {
    name: "gallery_scan",
    title: "Scan artifacts",
    description: "App-only: rescan all enabled artifact roots with filters.",
    inputSchema: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["all", "html", "markdown", "image", "pdf", "other"] },
        query: { type: "string" },
        includeScratch: { type: "boolean" },
        onlyFavorites: { type: "boolean" },
        sort: { type: "string", enum: ["newest", "oldest", "title", "size"] },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "gallery_get_artifact",
    title: "Read artifact content",
    description: "App-only: fetch full content or image data URI for one validated artifact.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "gallery_get_mermaid",
    title: "Load Mermaid runtime",
    description: "App-only: lazily fetch the bundled offline Mermaid runtime when rendering diagrams.",
    inputSchema: { type: "object", properties: {} },
    _meta: APP_ONLY_META,
  },
  {
    name: "gallery_toggle_favorite",
    title: "Toggle favorite",
    description: "App-only: pin or unpin an artifact.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "gallery_open_external",
    title: "Reveal or open artifact",
    description: "App-only: reveal an artifact in the OS file manager or open previewable files with the default app.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        action: { type: "string", enum: ["reveal", "open"] },
      },
      required: ["id", "action"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "gallery_delete_artifact",
    title: "Delete artifact",
    description: "App-only: move one validated artifact file (and its metadata sidecar) to Trash and clean saved state.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "gallery_export_zip",
    title: "Export portable artifact bundle (.zip)",
    description: "App-only: export a single artifact or all ★ Saved artifacts with referenced assets into a portable .zip bundle.",
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["single", "saved"] },
        id: { type: "string" },
        zipPath: { type: "string" },
      },
      required: ["mode"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "gallery_import_zip",
    title: "Import portable artifact bundle (.zip)",
    description: "App-only: import one or more artifacts and their assets from a portable .zip bundle into the managed library.",
    inputSchema: {
      type: "object",
      properties: {
        zipPath: { type: "string" },
      },
    },
    _meta: APP_ONLY_META,
  },
];

const RESOURCE_META = {
  ui: {
    prefersBorder: false,
    csp: {
      resourceDomains: ["https://www.gstatic.com"],
    },
  },
};

const server = new Server(
  { name: "artifact-gallery", version: "1.0.0" },
  { capabilities: { tools: {}, resources: {} } }
);

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_URI,
      name: "Artifact Gallery",
      title: "Artifact Gallery",
      description: "Global gallery of Antigravity artifacts across conversations and local surfaces.",
      mimeType: APP_MIME_TYPE,
      _meta: RESOURCE_META,
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  if (req.params.uri !== APP_URI) {
    throw new Error(`Unknown resource URI: ${req.params.uri}`);
  }
  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME_TYPE,
        text: loadAppHtml(),
        _meta: RESOURCE_META,
      },
    ],
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: rawArgs } = req.params;
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
  try {
    switch (name) {
      case "open_artifact_gallery": {
        const data = await store.scan({
          query: typeof args.query === "string" ? args.query : "",
          type: typeof args.type === "string" ? args.type : "all",
          includeScratch: Boolean(args.includeScratch),
          maxItems: INITIAL_TRAJECTORY_LIMIT,
        });
        const summary = `Artifact Gallery loaded: ${data.totals.filtered} of ${data.totals.all} artifact(s) across ${data.roots.length} source(s).`;
        return jsonResult(data, summary);
      }
      case "gallery_scan": {
        const data = await store.scan(args);
        return jsonResult(data, `Scanned ${data.totals.filtered} artifacts.`);
      }
      case "gallery_get_artifact": {
        const artifact = store.getArtifact(reqString(args, "id"));
        return jsonResult(artifact, `Loaded ${artifact.fileName}`);
      }
      case "gallery_get_mermaid": {
        const script = loadMermaidScript();
        return jsonResult({ script }, script ? "Loaded Mermaid runtime." : "Mermaid runtime unavailable.");
      }
      case "gallery_toggle_favorite": {
        const res = store.toggleFavorite(reqString(args, "id"));
        return jsonResult(res, res.isFavorite ? "Pinned artifact." : "Unpinned artifact.");
      }
      case "gallery_open_external": {
        const id = reqString(args, "id");
        const action = reqString(args, "action");
        const res = await store.openExternal(id, action);
        return jsonResult(res, `${action}: ${res.path}`);
      }
      case "gallery_delete_artifact": {
        const res = store.deleteArtifact(reqString(args, "id"));
        return jsonResult(res, `Deleted ${res.fileName}`);
      }
      case "gallery_export_zip": {
        const res = await store.exportZip({
          mode: reqString(args, "mode"),
          id: typeof args.id === "string" ? args.id : "",
          zipPath: typeof args.zipPath === "string" ? args.zipPath : "",
        });
        const msg = res.canceled
          ? "Export canceled."
          : `Exported ${res.count} artifact(s) + ${res.assetCount} asset(s) to ${res.zipPath}`;
        return jsonResult(res, msg);
      }
      case "gallery_import_zip": {
        const res = await store.importZip({
          zipPath: typeof args.zipPath === "string" ? args.zipPath : "",
        });
        const msg = res.canceled
          ? "Import canceled."
          : res.needsPath
            ? "No native file picker available; provide a .zip file path."
            : `Imported ${res.imported}, skipped ${res.skipped} duplicate(s).`;
        return jsonResult(res, msg);
      }
      default:
        return errorResult(new Error(`Unknown tool: ${name}`));
    }
  } catch (err) {
    return errorResult(err);
  }
});

const transport = new StdioServerTransport();
server.connect(transport).catch((err) => {
  process.stderr.write(`Artifact Gallery server error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exit(1);
});
