import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { highlightCode } from "./highlight.js";

const state = {
  artifacts: [],
  totals: { all: 0, filtered: 0, favorites: 0 },
  filters: {
    query: "",
    onlyFavorites: false,
  },
  selectedId: null,
  selectedDetail: null,
  previewMode: "render",
  theme: "dark",
  receivedInitialResult: false,
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatRelative(iso) {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffMin = Math.round((Date.now() - ts) / 60000);
  if (diffMin < 1) return "now";
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d`;
  return new Date(ts).toISOString().slice(0, 10);
}

let toastTimer = null;
function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 2200);
}

let tipTimer = null;
let tipAnchor = null;
function hideTooltip() {
  clearTimeout(tipTimer);
  tipTimer = null;
  tipAnchor = null;
  const el = $("tooltip");
  if (el) {
    el.classList.remove("visible");
    el.setAttribute("aria-hidden", "true");
  }
}

function showTooltip(anchor) {
  const text = anchor?.getAttribute("data-tip")?.trim();
  const el = $("tooltip");
  if (!text || !el || !document.contains(anchor)) {
    hideTooltip();
    return;
  }
  el.textContent = text;
  const r = anchor.getBoundingClientRect();
  const tw = el.offsetWidth;
  const th = el.offsetHeight;
  const gap = 7;
  const left = Math.max(8, Math.min(window.innerWidth - tw - 8, r.left + r.width / 2 - tw / 2));
  const preferTop = r.bottom + gap + th > window.innerHeight - 8;
  const top = preferTop ? Math.max(8, r.top - th - gap) : r.bottom + gap;
  el.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
  el.classList.add("visible");
  el.setAttribute("aria-hidden", "false");
}

document.addEventListener("pointerover", (e) => {
  const target = e.target?.closest?.("[data-tip]");
  if (!target) return;
  if (tipAnchor === target) return;
  hideTooltip();
  tipAnchor = target;
  tipTimer = setTimeout(() => showTooltip(target), 140);
});

document.addEventListener("pointerout", (e) => {
  if (!tipAnchor) return;
  const next = e.relatedTarget?.closest?.("[data-tip]");
  if (next === tipAnchor) return;
  hideTooltip();
});

document.addEventListener("pointerdown", hideTooltip);
document.addEventListener("focusin", (e) => {
  const target = e.target?.closest?.("[data-tip]");
  if (!target) return;
  tipAnchor = target;
  showTooltip(target);
});
document.addEventListener("focusout", hideTooltip);
window.addEventListener("scroll", hideTooltip, true);
window.addEventListener("blur", hideTooltip);

function buildHtmlPreviewDoc(rawHtml) {
  const cs = getComputedStyle(document.documentElement);
  const pick = (name, fallback) => cs.getPropertyValue(name).trim() || fallback;
  const isLight = state.theme === "light";
  const bridge = `<style data-ag-theme-bridge>:root{color-scheme:${isLight ? "light" : "dark"};--background:${pick("--color-background-primary", isLight ? "#f8fafc" : "#111214")};--content:${pick("--color-background-tertiary", isLight ? "#f1f5f9" : "#181b22")};--card:${pick("--color-background-secondary", isLight ? "#ffffff" : "#16181c")};--sidebar:${pick("--color-background-secondary", isLight ? "#f8fafc" : "#16181c")};--card-border:${pick("--color-border-secondary", isLight ? "#e2e8f0" : "#262b36")};--border:${pick("--color-border-primary", isLight ? "#cbd5e1" : "#2e3440")};--foreground:${pick("--color-text-primary", isLight ? "#0f172a" : "#eceef2")};--muted-foreground:${pick("--color-text-secondary", isLight ? "#64748b" : "#9ca3af")};--placeholder:${pick("--color-text-tertiary", isLight ? "#94a3b8" : "#6b7280")};--code-foreground:${pick("--color-text-primary", isLight ? "#0f172a" : "#f3f4f6")};--primary:${pick("--color-ring-primary", "#3b82f6")};--primary-foreground:#ffffff;--secondary:${pick("--color-background-tertiary", isLight ? "#e2e8f0" : "#1f2430")};--secondary-foreground:${pick("--color-text-primary", isLight ? "#0f172a" : "#eceef2")};--accent:${pick("--color-ring-primary", "#3b82f6")};--link:${pick("--color-ring-primary", "#3b82f6")};}body{color:var(--foreground);background:var(--background);font-family:${pick("--font-sans", "-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif")};}</style>`;
  const html = String(rawHtml || "");
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (m) => `${m}\n${bridge}`);
  }
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"/>${bridge}</head><body>${html}</body></html>`;
}

function safeUrl(raw) {
  try {
    const u = new URL(raw);
    if (["http:", "https:", "file:"].includes(u.protocol)) return u.href;
  } catch {
    // ignore invalid URL
  }
  return "";
}

function inlineFormat(rawLine) {
  const inlineCodes = [];
  const escaped = escapeHtml(String(rawLine ?? "").replace(/\\\$/g, "$"));
  const protectedLine = escaped.replace(/`([^`]+)`/g, (_, code) => {
    const idx = inlineCodes.length;
    inlineCodes.push(`<code>${code}</code>`);
    return `@@IC_${idx}@@`;
  });
  return protectedLine
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/~~([^~]+)~~/g, "<del>$1</del>")
    .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, "<em>$1</em>")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, url) => {
      const cleaned = safeUrl(url.replace(/&amp;/g, "&"));
      return cleaned ? `<a href="${escapeHtml(cleaned)}" target="_blank" rel="noopener noreferrer">${label}</a>` : label;
    })
    .replace(/(?<!href=")(https?:\/\/[^\s<)]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/@@IC_(\d+)@@/g, (_, idx) => inlineCodes[Number(idx)] || "");
}

function resolveImgSrc(ref, inlineImages) {
  const key = String(ref || "").trim();
  if (inlineImages && inlineImages[key]) return inlineImages[key];
  if (/^(https?:|data:)/i.test(key)) return key;
  return "";
}

function renderMarkdown(md, inlineImages = {}) {
  const raw = String(md || "");
  const codeBlocks = [];
  const mermaidBlocks = [];
  const withPlaceholders = raw.replace(/```([\w+#.-]*)\s*\r?\n([\s\S]*?)```/g, (_, lang, code) => {
    const cleanCode = code.replace(/\n$/, "");
    const langTag = String(lang || "").trim().toLowerCase() || "text";
    const idx = codeBlocks.length;
    if (langTag === "mermaid") {
      const mIdx = mermaidBlocks.length;
      mermaidBlocks.push(cleanCode);
      codeBlocks.push(
        `<div class="mermaid-block" data-mermaid-idx="${mIdx}"><pre class="code-view"><code>${escapeHtml(cleanCode)}</code></pre></div>`
      );
    } else {
      const highlighted = highlightCode(cleanCode, langTag, escapeHtml);
      codeBlocks.push(
        `<div class="code-block"><div class="code-head"><span class="code-lang">${escapeHtml(langTag)}</span><button type="button" class="code-copy-btn" aria-label="Copy code">Copy</button></div><pre><code class="hljs language-${escapeHtml(langTag)}">${highlighted}</code></pre></div>`
      );
    }
    return `\n@@CODE_${idx}@@\n`;
  });

  const lines = withPlaceholders.split(/\r?\n/);
  const out = [];

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!trimmed) continue;

    const codeMatch = trimmed.match(/^@@CODE_(\d+)@@$/);
    if (codeMatch) {
      out.push(codeBlocks[Number(codeMatch[1])] || "");
      continue;
    }

    if (/^[-*_]{3,}\s*$/.test(trimmed)) {
      out.push("<hr/>");
      continue;
    }

    const heading = trimmed.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      const lvl = heading[1].length;
      out.push(`<h${lvl}>${inlineFormat(heading[2])}</h${lvl}>`);
      continue;
    }

    // Standalone image ![caption](path) or Obsidian ![[path|caption]]
    const imgMatch = trimmed.match(/^!\[([^\]]*)\]\(([^)]+)\)\s*$/);
    const wikiMatch = !imgMatch ? trimmed.match(/^!\[\[([^\]|]+)(?:\|([^\]]*))?\]\]\s*$/) : null;
    if (imgMatch || wikiMatch) {
      const ref = imgMatch ? imgMatch[2] : wikiMatch[1];
      const alt = imgMatch ? imgMatch[1] : (wikiMatch[2] || ref.split("/").pop().replace(/\.[^.]+$/, "")).trim();
      const src = resolveImgSrc(ref, inlineImages);
      if (src) {
        const cap = alt ? `<figcaption>${escapeHtml(alt)}</figcaption>` : "";
        out.push(`<figure class="md-figure"><img src="${src}" alt="${escapeHtml(alt)}" loading="lazy" />${cap}</figure>`);
      } else {
        out.push(`<div class="md-img-missing">Image unavailable: ${escapeHtml(alt || ref)}</div>`);
      }
      continue;
    }

    // GitHub / Obsidian callout block
    const calloutStart = trimmed.match(/^>\s*\[!([a-zA-Z]+)\][+-]?\s*(.*)$/);
    if (calloutStart) {
      const kind = calloutStart[1].toLowerCase();
      const customTitle = calloutStart[2].trim();
      const bodyLines = [];
      while (i + 1 < lines.length && lines[i + 1].trim().startsWith(">")) {
        i += 1;
        bodyLines.push(lines[i].trim().replace(/^>\s?/, ""));
      }
      const title = customTitle || kind;
      const nonEmpty = bodyLines.filter(Boolean);
      const bodyHtml =
        nonEmpty.length > 0 && nonEmpty.every((b) => b.startsWith("- "))
          ? `<ul>${nonEmpty.map((b) => `<li>${inlineFormat(b.slice(2))}</li>`).join("")}</ul>`
          : `<div>${nonEmpty.map((b) => inlineFormat(b)).join("<br/>")}</div>`;
      out.push(
        `<div class="callout callout-${escapeHtml(kind)}"><div class="callout-title">${escapeHtml(title)}</div>${bodyHtml}</div>`
      );
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines = [trimmed.replace(/^>\s?/, "")];
      while (i + 1 < lines.length && lines[i + 1].trim().startsWith(">")) {
        i += 1;
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
      }
      out.push(`<blockquote>${quoteLines.map((q) => inlineFormat(q)).join("<br/>")}</blockquote>`);
      continue;
    }

    // GFM Table
    if (trimmed.startsWith("|") && i + 1 < lines.length && /^\s*\|?(\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/.test(lines[i + 1])) {
      const splitRow = (r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const headers = splitRow(trimmed);
      i += 1; // skip separator
      const rows = [];
      while (i + 1 < lines.length && lines[i + 1].includes("|") && lines[i + 1].trim()) {
        i += 1;
        rows.push(splitRow(lines[i]));
      }
      const th = headers.map((c) => `<th>${inlineFormat(c)}</th>`).join("");
      const tb = rows.map((r) => `<tr>${r.map((c) => `<td>${inlineFormat(c)}</td>`).join("")}</tr>`).join("");
      out.push(`<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table></div>`);
      continue;
    }

    // Unordered / Ordered list (supports nested sub-lists and nested blockquotes)
    if (/^[-*]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed)) {
      const ordered = /^\d+\.\s+/.test(trimmed);
      const tag = ordered ? "ol" : "ul";
      const items = [];
      while (i < lines.length) {
        const cur = lines[i];
        const st = cur.trim();
        if (!st) break;
        const indent = cur.length - cur.trimStart().length;
        const mU = st.match(/^[-*]\s+(.*)$/);
        const mO = st.match(/^\d+\.\s+(.*)$/);
        if (indent >= 2 && st.startsWith(">") && items.length) {
          items[items.length - 1] = `${items[items.length - 1].slice(0, -5)}<blockquote>${inlineFormat(st.replace(/^>\s?/, ""))}</blockquote></li>`;
          i += 1;
        } else if (indent >= 2 && (mU || mO) && items.length) {
          const subTag = mO ? "ol" : "ul";
          const subTxt = (mO || mU)[1];
          const closing = `</${subTag}></li>`;
          const last = items[items.length - 1];
          if (last.endsWith(closing)) {
            items[items.length - 1] = `${last.slice(0, -closing.length)}<li>${inlineFormat(subTxt)}</li>${closing}`;
          } else {
            items[items.length - 1] = `${last.slice(0, -5)}<${subTag}><li>${inlineFormat(subTxt)}</li></${subTag}></li>`;
          }
          i += 1;
        } else if ((ordered && mO) || (!ordered && mU)) {
          items.push(`<li>${inlineFormat((ordered ? mO : mU)[1])}</li>`);
          i += 1;
        } else if (indent >= 2 && items.length) {
          items[items.length - 1] = `${items[items.length - 1].slice(0, -5)}<br/>${inlineFormat(st)}</li>`;
          i += 1;
        } else {
          break;
        }
      }
      i -= 1;
      out.push(`<${tag}>${items.join("")}</${tag}>`);
      continue;
    }

    // Paragraph
    out.push(`<p>${inlineFormat(trimmed)}</p>`);
  }

  return { html: out.join("\n"), mermaidBlocks };
}

let mermaidRenderRunId = 0;
let mermaidLoadPromise = null;

async function ensureMermaidLoaded() {
  if (globalThis.mermaid && typeof globalThis.mermaid.render === "function") {
    return globalThis.mermaid;
  }
  if (!mermaidLoadPromise) {
    mermaidLoadPromise = (async () => {
      const res = await callTool("gallery_get_mermaid", {});
      const code = typeof res?.script === "string" ? res.script : "";
      if (!code) return null;
      const script = document.createElement("script");
      const existingNonce = document.querySelector("script[nonce]")?.nonce;
      if (existingNonce) script.nonce = existingNonce;
      script.textContent = code;
      document.head.appendChild(script);
      return globalThis.mermaid && typeof globalThis.mermaid.render === "function"
        ? globalThis.mermaid
        : null;
    })().catch((err) => {
      mermaidLoadPromise = null;
      throw err;
    });
  }
  return mermaidLoadPromise;
}

async function renderMermaidBlocks(container, blocks) {
  if (!blocks || !blocks.length) return;
  const runId = ++mermaidRenderRunId;
  const showDiag = (slot, msg) => {
    const note = document.createElement("div");
    note.className = "mermaid-error";
    note.textContent = msg;
    slot.appendChild(note);
  };

  let mermaidApi = null;
  try {
    mermaidApi = await ensureMermaidLoaded();
  } catch (err) {
    if (runId !== mermaidRenderRunId) return;
    blocks.forEach((_, i) => {
      const slot = container.querySelector(`[data-mermaid-idx="${i}"]`);
      if (slot) showDiag(slot, `Mermaid load failed: ${err?.message || err}`);
    });
    return;
  }
  if (runId !== mermaidRenderRunId) return;

  if (!mermaidApi || typeof mermaidApi.render !== "function") {
    blocks.forEach((_, i) => {
      const slot = container.querySelector(`[data-mermaid-idx="${i}"]`);
      if (slot) showDiag(slot, "Mermaid runtime unavailable.");
    });
    return;
  }

  try {
    mermaidApi.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: state.theme === "light" ? "default" : "dark",
      flowchart: { htmlLabels: false },
    });
  } catch (err) {
    blocks.forEach((_, i) => {
      const slot = container.querySelector(`[data-mermaid-idx="${i}"]`);
      if (slot) showDiag(slot, `Mermaid init failed: ${err?.message || err}`);
    });
    return;
  }

  for (let i = 0; i < blocks.length; i += 1) {
    if (runId !== mermaidRenderRunId) return;
    const slot = container.querySelector(`[data-mermaid-idx="${i}"]`);
    if (!slot) continue;
    try {
      const { svg } = await mermaidApi.render(`ag-mermaid-${runId}-${i}`, blocks[i]);
      if (runId !== mermaidRenderRunId) return;
      slot.innerHTML = svg;
    } catch (err) {
      showDiag(slot, `Mermaid render failed: ${err?.message || err}`);
    }
  }
}

function renderSidebar() {
  const favCount = state.totals.favorites ?? 0;
  $("cnt-all").textContent = String(state.totals.all ?? state.artifacts.length);
  $("cnt-saved").textContent = String(favCount);
  $("btn-export-saved").classList.toggle("hidden", favCount < 1);

  $("tab-all").classList.toggle("active", !state.filters.onlyFavorites);
  $("tab-all").setAttribute("aria-selected", String(!state.filters.onlyFavorites));
  $("tab-saved").classList.toggle("active", state.filters.onlyFavorites);
  $("tab-saved").setAttribute("aria-selected", String(state.filters.onlyFavorites));

  const list = $("artifact-list");
  const empty = $("empty-list");
  if (!state.artifacts.length) {
    list.innerHTML = "";
    $("empty-list-msg").textContent = state.filters.onlyFavorites
      ? "No saved artifacts yet. Click ☆ to save important ones."
      : "No artifacts found.";
    empty.classList.remove("hidden");
    return;
  }
  empty.classList.add("hidden");

  list.innerHTML = state.artifacts
    .map((a) => {
      const selected = state.selectedId === a.id ? "selected" : "";
      const typeLabel = a.type === "markdown" ? "MD" : a.type.toUpperCase();
      const safeId = escapeHtml(a.id);
      return `
        <div class="list-item ${selected}" data-id="${safeId}" tabindex="0" role="button">
          <div class="list-item-top">
            <div class="list-item-title">${escapeHtml(a.title || a.fileName)}</div>
            <button type="button" class="star-btn ${a.isFavorite ? "active" : ""}" data-star="${safeId}" data-tip="${a.isFavorite ? "Remove from Saved" : "Save artifact"}" aria-label="${a.isFavorite ? "Remove from Saved" : "Save artifact"}">${a.isFavorite ? "★" : "☆"}</button>
          </div>
          <div class="list-item-bottom">
            <div class="list-item-meta">
              <span class="type-tag type-${escapeHtml(a.type)}">${escapeHtml(typeLabel)}</span>
              <span>${escapeHtml(formatRelative(a.modifiedAt))}</span>
            </div>
            <div class="list-item-actions">
              <button type="button" class="card-act-btn" data-copy-path="${safeId}" data-tip="Copy path" aria-label="Copy path">
                <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M6.75 9.25a3 3 0 0 0 4.24 0l1.76-1.76a3 3 0 1 0-4.24-4.24L7.5 4.26"/><path d="M9.25 6.75a3 3 0 0 0-4.24 0L3.25 8.51a3 3 0 1 0 4.24 4.24l1-1"/></svg>
              </button>
              <button type="button" class="card-act-btn" data-reveal="${safeId}" data-tip="Reveal in folder" aria-label="Reveal in folder">
                <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.3 1.5h4.7A1.5 1.5 0 0 1 14 6v5.5A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5v-7Z"/></svg>
              </button>
              <button type="button" class="card-act-btn card-act-btn-danger" data-delete-item="${safeId}" data-tip="Delete artifact" aria-label="Delete artifact">
                <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4.25h11"/><path d="M6 4.25V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.25"/><path d="M4 4.25l.7 8.5a1.2 1.2 0 0 0 1.2 1.1h4.2a1.2 1.2 0 0 0 1.2-1.1l.7-8.5"/></svg>
              </button>
            </div>
          </div>
        </div>
      `;
    })
    .join("");

  list.querySelectorAll(".list-item").forEach((row) => {
    row.addEventListener("click", (e) => {
      if (e.target.closest(".star-btn, .card-act-btn")) return;
      selectArtifact(row.dataset.id);
    });
    row.addEventListener("keydown", (e) => {
      if (e.target !== row) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        selectArtifact(row.dataset.id);
      }
    });
  });

  list.querySelectorAll(".star-btn").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      await toggleFavorite(btn.dataset.star);
    });
  });

  list.querySelectorAll("[data-copy-path]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const item = state.artifacts.find((a) => a.id === btn.dataset.copyPath);
      if (item?.filePath) await copyText(item.filePath, "Path copied");
    });
  });

  list.querySelectorAll("[data-reveal]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      try {
        await callTool("gallery_open_external", { id: btn.dataset.reveal, action: "reveal" });
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  list.querySelectorAll("[data-delete-item]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const item = state.artifacts.find((a) => a.id === btn.dataset.deleteItem);
      if (item) openDeleteModal(item);
    });
  });
}

function renderReader() {
  const d = state.selectedDetail;
  const body = $("reader-body");
  const hasDoc = Boolean(d);

  $("reader-title").textContent = hasDoc ? (d.title || d.fileName) : "Artifact";
  $("btn-copy-content").classList.toggle("hidden", !hasDoc || !d.content);
  $("btn-open-external").classList.toggle("hidden", !hasDoc);
  $("btn-export-doc").classList.toggle("hidden", !hasDoc);
  $("btn-save-star").classList.toggle("hidden", !hasDoc);
  $("btn-delete-doc").classList.toggle("hidden", !hasDoc);

  if (!hasDoc) {
    $("mode-tabs").classList.add("hidden");
    body.innerHTML = `<div class="reader-empty"><p>Select an artifact from the list to read.</p></div>`;
    return;
  }

  const starTip = d.isFavorite ? "Remove from Saved" : "Save artifact";
  $("btn-save-star").textContent = d.isFavorite ? "★" : "☆";
  $("btn-save-star").classList.toggle("saved", Boolean(d.isFavorite));
  $("btn-save-star").setAttribute("data-tip", starTip);
  $("btn-save-star").setAttribute("aria-label", starTip);

  const tabsEl = $("mode-tabs");
  if (d.type === "html" || d.type === "markdown") {
    tabsEl.classList.remove("hidden");
    tabsEl.innerHTML = [
      ["render", "Preview"],
      ["source", "Source"],
    ]
      .map(
        ([k, lbl]) =>
          `<button type="button" class="mode-tab ${state.previewMode === k ? "active" : ""}" data-pmode="${k}">${lbl}</button>`
      )
      .join("");
    tabsEl.querySelectorAll(".mode-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.previewMode = btn.dataset.pmode;
        renderReader();
      });
    });
  } else {
    tabsEl.classList.add("hidden");
    tabsEl.innerHTML = "";
  }

  body.innerHTML = "";

  if (d.message) {
    const div = document.createElement("div");
    div.className = "reader-empty";
    div.textContent = d.message;
    body.appendChild(div);
    return;
  }

  if (d.dataUri) {
    const wrap = document.createElement("div");
    wrap.className = "image-view";
    const img = document.createElement("img");
    img.src = d.dataUri;
    img.alt = d.title || d.fileName;
    wrap.appendChild(img);
    body.appendChild(wrap);
    return;
  }

  if (d.type === "html" && state.previewMode === "render") {
    const iframe = document.createElement("iframe");
    iframe.className = "preview-iframe";
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.setAttribute("referrerpolicy", "no-referrer");
    iframe.srcdoc = buildHtmlPreviewDoc(d.previewHtml || d.content || "");
    body.appendChild(iframe);
    return;
  }

  if (d.type === "markdown" && state.previewMode === "render") {
    const div = document.createElement("div");
    div.className = "md-body";
    const rendered = renderMarkdown(d.content || "", d.inlineImages || {});
    div.innerHTML = rendered.html;
    div.querySelectorAll(".code-copy-btn").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const code = btn.closest(".code-block")?.querySelector("code")?.textContent || "";
        await copyText(code, "Code copied");
        btn.textContent = "Copied";
        btn.classList.add("copied");
        setTimeout(() => {
          btn.textContent = "Copy";
          btn.classList.remove("copied");
        }, 1400);
      });
    });
    body.appendChild(div);
    renderMermaidBlocks(div, rendered.mermaidBlocks);
    return;
  }

  const pre = document.createElement("pre");
  pre.className = "code-view";
  pre.textContent = d.content || "";
  body.appendChild(pre);
}

const app = new App({ name: "Artifact Gallery", version: "1.0.0" }, {});

async function callTool(name, args = {}) {
  const result = await app.callServerTool({ name, arguments: args });
  if (result?.isError) {
    throw new Error(result.content?.[0]?.text || "Tool call failed");
  }
  return result?.structuredContent;
}

let isScanning = false;
let scanSeq = 0;
let lastScanSig = "";

function scanSignature(data) {
  const list = Array.isArray(data?.artifacts) ? data.artifacts : [];
  const t = data?.totals || {};
  return `${t.all ?? list.length}:${t.favorites ?? 0}|${list
    .map((a) => `${a.id}:${a.modifiedAt || ""}:${a.sizeBytes ?? 0}:${a.isFavorite ? 1 : 0}:${a.title || ""}`)
    .join(";")}`;
}

async function rescan({ reloadSelected = false, showFeedback = false, showLoading = false, silent = false } = {}) {
  if (silent && (isScanning || document.visibilityState !== "visible")) return;
  const seq = ++scanSeq;
  isScanning = true;
  const btn = $("btn-refresh-all");
  const bar = $("refresh-bar");
  const shell = $("app");
  const startedAt = Date.now();
  if (showLoading) {
    if (btn) {
      btn.disabled = true;
      btn.classList.add("is-loading");
    }
    if (bar) bar.classList.remove("hidden");
    if (shell) shell.classList.add("is-refreshing");
  }

  try {
    const data = await callTool("gallery_scan", {
      query: state.filters.query,
      onlyFavorites: state.filters.onlyFavorites,
      sort: "newest",
      includeScratch: false,
    });
    if (seq !== scanSeq) return;
    if (silent && scanSignature(data) === lastScanSig) return;
    const prevSelected = state.artifacts.find((a) => a.id === state.selectedId);
    const nextSelected = Array.isArray(data?.artifacts)
      ? data.artifacts.find((a) => a.id === state.selectedId)
      : null;
    const selectedChanged = Boolean(
      prevSelected &&
        nextSelected &&
        (prevSelected.modifiedAt !== nextSelected.modifiedAt || prevSelected.sizeBytes !== nextSelected.sizeBytes)
    );
    await applyScanPayload(data, {
      forceReloadSelected: reloadSelected || (silent && selectedChanged),
      preserveScroll: silent,
    });
    if (showFeedback && seq === scanSeq) {
      const elapsed = Date.now() - startedAt;
      if (elapsed < 380) await new Promise((r) => setTimeout(r, 380 - elapsed));
      showToast("Refreshed list & content");
    }
  } catch (err) {
    if (!silent && seq === scanSeq) showToast(`Refresh failed: ${err.message}`);
  } finally {
    if (seq === scanSeq) isScanning = false;
    if (showLoading) {
      if (btn) {
        btn.disabled = false;
        btn.classList.remove("is-loading");
      }
      if (bar) bar.classList.add("hidden");
      if (shell) shell.classList.remove("is-refreshing");
    }
  }
}

async function selectArtifact(id, { preserveMode = false, preserveScroll = false } = {}) {
  if (!id) return;
  const readerScroll = preserveScroll ? $("reader-body")?.scrollTop || 0 : 0;
  state.selectedId = id;
  if (!preserveMode) state.previewMode = "render";
  renderSidebar();
  if (window.innerWidth <= 680) {
    $("app").classList.add("sidebar-collapsed");
  }
  try {
    const detail = await callTool("gallery_get_artifact", { id });
    if (state.selectedId !== id) return;
    state.selectedDetail = detail;
    renderReader();
    if (preserveScroll && $("reader-body")) {
      $("reader-body").scrollTop = readerScroll;
    }
  } catch (err) {
    showToast(`Could not load artifact: ${err.message}`);
  }
}

async function applyScanPayload(data, { forceReloadSelected = false, preserveScroll = false } = {}) {
  if (!data || typeof data !== "object") return;
  const listScroll = preserveScroll ? $("artifact-list")?.scrollTop || 0 : 0;
  lastScanSig = scanSignature(data);
  state.artifacts = Array.isArray(data.artifacts) ? data.artifacts : [];
  state.totals = data.totals || { all: state.artifacts.length, filtered: state.artifacts.length, favorites: 0 };
  renderSidebar();
  if (preserveScroll && $("artifact-list")) {
    $("artifact-list").scrollTop = listScroll;
  }
  if (tipAnchor && !document.contains(tipAnchor)) hideTooltip();

  const isSearching = Boolean(state.filters.query.trim());
  const stillExists = state.selectedId && state.artifacts.some((a) => a.id === state.selectedId);
  if (!isSearching && !stillExists && state.artifacts.length > 0) {
    await selectArtifact(state.artifacts[0].id);
  } else if (stillExists && forceReloadSelected) {
    await selectArtifact(state.selectedId, { preserveMode: true, preserveScroll });
  } else if (!isSearching && !state.artifacts.length) {
    state.selectedId = null;
    state.selectedDetail = null;
    renderReader();
  }
}

async function toggleFavorite(id) {
  try {
    const res = await callTool("gallery_toggle_favorite", { id });
    const item = state.artifacts.find((a) => a.id === id);
    if (item) item.isFavorite = res.isFavorite;
    if (state.selectedDetail?.id === id) state.selectedDetail.isFavorite = res.isFavorite;
    state.totals.favorites = Math.max(0, (state.totals.favorites || 0) + (res.isFavorite ? 1 : -1));
    showToast(res.isFavorite ? "Saved to ★ Saved" : "Removed from ★ Saved");
    if (state.filters.onlyFavorites && !res.isFavorite) {
      await rescan();
      return;
    }
    renderSidebar();
    renderReader();
  } catch (err) {
    showToast(err.message);
  }
}

async function copyText(text, message = "Copied") {
  try {
    await navigator.clipboard.writeText(text);
    showToast(message);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    showToast(message);
  }
}

// Register handlers BEFORE connect()
app.ontoolresult = (result) => {
  state.receivedInitialResult = true;
  if (result?.structuredContent) {
    applyScanPayload(result.structuredContent);
    if (result.structuredContent.truncated) {
      rescan({ silent: true });
    }
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) {
    state.theme = ctx.theme;
    applyDocumentTheme(ctx.theme);
  }
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (state.selectedDetail && state.previewMode === "render") {
    renderReader();
  }
};

// Wire events
let searchTimer = null;
$("search-input").addEventListener("input", (e) => {
  state.filters.query = e.target.value;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => rescan(), 160);
});

$("btn-refresh-all").addEventListener("click", () => {
  rescan({ reloadSelected: true, showFeedback: true, showLoading: true });
});

$("btn-hide-sidebar").addEventListener("click", () => {
  $("app").classList.add("sidebar-collapsed");
});

$("tab-all").addEventListener("click", () => {
  if (!state.filters.onlyFavorites) return;
  state.filters.onlyFavorites = false;
  rescan();
});

$("tab-saved").addEventListener("click", () => {
  if (state.filters.onlyFavorites) return;
  state.filters.onlyFavorites = true;
  rescan();
});

$("btn-toggle-sidebar").addEventListener("click", () => {
  $("app").classList.toggle("sidebar-collapsed");
});

$("btn-save-star").addEventListener("click", () => {
  if (state.selectedDetail) toggleFavorite(state.selectedDetail.id);
});

let pendingDeleteTarget = null;
const openDeleteModal = (target = state.selectedDetail) => {
  if (!target?.id) return;
  pendingDeleteTarget = target;
  $("delete-modal-desc").textContent = `"${target.title || target.fileName}" (${target.fileName}) will be moved to Trash and removed from the gallery.`;
  $("delete-modal").classList.remove("hidden");
};

const closeDeleteModal = () => {
  pendingDeleteTarget = null;
  $("delete-modal").classList.add("hidden");
};

const openImportModal = () => {
  $("import-path-input").value = "";
  $("import-modal").classList.remove("hidden");
  setTimeout(() => $("import-path-input").focus(), 20);
};

const closeImportModal = () => {
  $("import-modal").classList.add("hidden");
};

$("btn-delete-doc").addEventListener("click", () => openDeleteModal(state.selectedDetail));
$("btn-cancel-delete").addEventListener("click", closeDeleteModal);
$("delete-modal").addEventListener("click", (e) => {
  if (e.target === $("delete-modal")) closeDeleteModal();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    hideTooltip();
    closeDeleteModal();
    closeImportModal();
  }
});

$("btn-confirm-delete").addEventListener("click", async () => {
  const target = pendingDeleteTarget;
  if (!target) return;
  const confirmBtn = $("btn-confirm-delete");
  confirmBtn.disabled = true;
  try {
    await callTool("gallery_delete_artifact", { id: target.id });
    closeDeleteModal();
    if (state.selectedId === target.id) {
      state.selectedId = null;
      state.selectedDetail = null;
    }
    showToast(`Deleted "${target.fileName}"`);
    await rescan();
  } catch (err) {
    showToast(`Delete failed: ${err.message}`);
  } finally {
    confirmBtn.disabled = false;
  }
});

$("btn-copy-content").addEventListener("click", () => {
  if (state.selectedDetail?.content) copyText(state.selectedDetail.content, "Content copied");
});

$("btn-open-external").addEventListener("click", async () => {
  if (!state.selectedDetail) return;
  try {
    await callTool("gallery_open_external", { id: state.selectedDetail.id, action: "open" });
  } catch (err) {
    showToast(err.message);
  }
});

async function runZipExport(btn, args) {
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  try {
    const res = await callTool("gallery_export_zip", args);
    if (res?.canceled) return;
    const fileLabel = (res?.zipPath || "").split(/[\\/]/).pop() || "bundle.zip";
    const assetNote = res?.assetCount ? ` + ${res.assetCount} asset(s)` : "";
    showToast(`Exported ${res?.count ?? 0}${assetNote} → ${fileLabel}`);
  } catch (err) {
    showToast(`Export failed: ${err.message}`);
  } finally {
    btn.disabled = false;
  }
}

$("btn-export-doc").addEventListener("click", () => {
  if (!state.selectedDetail) return;
  runZipExport($("btn-export-doc"), { mode: "single", id: state.selectedDetail.id });
});

$("btn-export-saved").addEventListener("click", () => {
  runZipExport($("btn-export-saved"), { mode: "saved" });
});

async function executeZipImport(zipPath = "") {
  const btn = $("btn-import-zip");
  const confirmBtn = $("btn-confirm-import");
  if (btn.disabled) return;
  btn.disabled = true;
  if (confirmBtn) confirmBtn.disabled = true;
  try {
    const res = await callTool("gallery_import_zip", zipPath ? { zipPath } : {});
    if (res?.canceled) return;
    if (res?.needsPath) {
      openImportModal();
      return;
    }
    closeImportModal();
    if (res?.imported > 0) {
      state.filters.onlyFavorites = false;
      state.filters.query = "";
      $("search-input").value = "";
      if (res.firstImportedId) state.selectedId = res.firstImportedId;
      await rescan({ reloadSelected: true });
    } else if (res?.skipped > 0) {
      await rescan();
    }
    const parts = [];
    if (res?.imported) parts.push(`Imported ${res.imported}`);
    if (res?.skipped) parts.push(`skipped ${res.skipped} duplicate(s)`);
    showToast(parts.length ? parts.join(", ") : "Nothing imported");
  } catch (err) {
    showToast(`Import failed: ${err.message}`);
  } finally {
    btn.disabled = false;
    if (confirmBtn) confirmBtn.disabled = false;
  }
}

$("btn-import-zip").addEventListener("click", () => executeZipImport());
$("btn-cancel-import").addEventListener("click", closeImportModal);
$("import-modal").addEventListener("click", (e) => {
  if (e.target === $("import-modal")) closeImportModal();
});
$("btn-confirm-import").addEventListener("click", () => {
  const p = $("import-path-input").value.trim();
  if (!p) return;
  executeZipImport(p);
});
$("import-path-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    const p = $("import-path-input").value.trim();
    if (p) executeZipImport(p);
  }
});

// Connect to Antigravity host
(async () => {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) {
    state.theme = ctx.theme;
    applyDocumentTheme(ctx.theme);
  }
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  setTimeout(() => {
    if (!state.receivedInitialResult) rescan();
  }, 400);

  // Silent refresh on tab/window focus only (no background polling)
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") rescan({ silent: true });
  });
  window.addEventListener("focus", () => {
    rescan({ silent: true });
  });
})();
