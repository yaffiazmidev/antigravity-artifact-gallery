import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { strToU8, zipSync } from "fflate";
import { ArtifactGalleryStore } from "../src/scanner.mjs";

function makeTempFixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ag-gallery-test-"));
  const geminiHome = path.join(base, ".gemini");
  const dataDir = path.join(base, "data");
  const appBrain = path.join(geminiHome, "antigravity", "brain");
  const cliBrain = path.join(geminiHome, "antigravity-cli", "brain");
  const user2Brain = path.join(geminiHome, "users", "work", "antigravity", "brain");

  const conv1 = "11111111-1111-4111-8111-111111111111";
  const conv2 = "22222222-2222-4222-8222-222222222222";
  const conv3 = "33333333-3333-4333-8333-333333333333";

  fs.mkdirSync(path.join(appBrain, conv1, "scratch"), { recursive: true });
  fs.mkdirSync(path.join(appBrain, conv1, ".system_generated"), { recursive: true });
  fs.mkdirSync(path.join(cliBrain, conv2), { recursive: true });
  fs.mkdirSync(path.join(user2Brain, conv3), { recursive: true });

  fs.writeFileSync(path.join(appBrain, conv1, "audit.html"), "<html><head><title>Audit Dashboard</title></head><body>ok</body></html>");
  fs.writeFileSync(
    path.join(appBrain, conv1, "audit.html.metadata.json"),
    JSON.stringify({ summary: "Honest review", userFacing: true, updatedAt: "2026-12-21T08:00:00Z" })
  );
  fs.writeFileSync(path.join(appBrain, conv1, "audit.html.resolved"), "ignore");
  fs.writeFileSync(path.join(appBrain, conv1, ".env"), "SECRET=1");
  fs.writeFileSync(path.join(appBrain, conv1, "scratch", "temp.md"), "# Scratch Note");
  fs.writeFileSync(path.join(appBrain, conv1, ".system_generated", "log.md"), "# Internal");
  fs.writeFileSync(path.join(cliBrain, conv2, "plan.md"), "# CLI Plan\nDetails here");
  fs.writeFileSync(path.join(user2Brain, conv3, "work-report.md"), "# Work Report");

  const outsideFile = path.join(base, "secret.txt");
  fs.writeFileSync(outsideFile, "TOP SECRET");
  try {
    fs.symlinkSync(outsideFile, path.join(appBrain, conv1, "escape.txt"));
  } catch (err) {
    if (err?.code !== "EPERM") throw err;
  }

  const badScript = path.join(appBrain, conv1, "run.sh");
  fs.writeFileSync(badScript, "#!/bin/sh\necho hi");

  return { base, geminiHome, dataDir, conv1, conv2, conv3, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

test("discovers auto roots across surfaces and users, skips noise/secrets/symlinks", async () => {
  const fx = makeTempFixture();
  try {
    const store = new ArtifactGalleryStore({ dataDir: fx.dataDir, geminiHome: fx.geminiHome, env: {} });
    const res = await store.scan();

    assert.equal(res.roots.length, 3);
    assert.equal(res.totals.all, 3);
    const names = res.artifacts.map((a) => a.fileName).sort();
    assert.deepEqual(names, ["audit.html", "plan.md", "work-report.md"]);
    assert.equal(res.titlesStatus, "no_env");

    const audit = res.artifacts.find((a) => a.fileName === "audit.html");
    assert.equal(audit.title, "Audit Dashboard");
    assert.equal(audit.summary, "Honest review");

    const withScratch = await store.scan({ includeScratch: true });
    assert.equal(withScratch.totals.all, 4);
    assert.ok(withScratch.artifacts.some((a) => a.fileName === "temp.md" && a.isScratch));
  } finally {
    fx.cleanup();
  }
});

test("inlines cached Tailwind bundle into previewHtml without corrupting $ or raw source and reads transcript title fallback", async () => {
  const fx = makeTempFixture();
  try {
    const twPath = path.join(fx.base, "tw.js");
    fs.writeFileSync(twPath, "window.__TW__ = '$& $$ $1'; /* </script> */");

    const appBrain = path.join(fx.geminiHome, "antigravity", "brain", fx.conv1);
    const logsDir = path.join(appBrain, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, "transcript.jsonl"),
      JSON.stringify({
        type: "USER_INPUT",
        content: "<USER_REQUEST>\n/prove-it /generative_ui audit https://example.com/a/b\n</USER_REQUEST>",
      }) + "\n"
    );
    fs.writeFileSync(
      path.join(appBrain, "tw-page.html"),
      '<!DOCTYPE html><html><head><script src="https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js"></script></head><body>ok</body></html>'
    );

    const store = new ArtifactGalleryStore({
      dataDir: fx.dataDir,
      geminiHome: fx.geminiHome,
      tailwindScriptPath: twPath,
      env: {},
    });

    const scan = await store.scan();
    assert.equal(scan.titlesStatus, "transcript");
    const twItem = scan.artifacts.find((a) => a.fileName === "tw-page.html");
    assert.equal(twItem.conversationTitle, "audit https://example.com/a/b");

    const detail = store.getArtifact(twItem.id);
    assert.ok(detail.content.includes("gstatic.com/antigravity/web/dev/tailwindcss.min.js"));
    assert.ok(!detail.previewHtml.includes("gstatic.com/antigravity/web/dev/tailwindcss.min.js"));
    assert.ok(detail.previewHtml.includes("'$& $$ $1'"));
    assert.ok(detail.previewHtml.includes("<\\/script>"));
  } finally {
    fx.cleanup();
  }
});

test("enriches conversation titles via ListConversations and GetConversation fallback", async () => {
  const fx = makeTempFixture();
  try {
    const calls = [];
    const mockFetch = async (url, opts) => {
      calls.push(url);
      if (url.endsWith("/ListConversations")) {
        return {
          ok: true,
          json: async () => ({
            conversations: [{ id: fx.conv1, annotations: { title: "Audit Chat" }, metadata: { projectId: "p1" } }],
            nextPageToken: "",
          }),
        };
      }
      if (url.endsWith("/GetConversation")) {
        const body = JSON.parse(opts.body);
        if (body.conversationId === fx.conv2) {
          return { ok: true, json: async () => ({ conversation: { id: fx.conv2, state: { summary: "CLI Session" } } }) };
        }
      }
      return { ok: false, status: 404 };
    };

    const store = new ArtifactGalleryStore({
      dataDir: fx.dataDir,
      geminiHome: fx.geminiHome,
      env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9999", ANTIGRAVITY_CSRF_TOKEN: "tok" },
      fetchImpl: mockFetch,
    });

    const res = await store.scan();
    assert.equal(res.titlesStatus, "live");
    assert.equal(res.artifacts.find((a) => a.fileName === "audit.html").conversationTitle, "Audit Chat");
    assert.equal(res.artifacts.find((a) => a.fileName === "plan.md").conversationTitle, "CLI Session");
    assert.ok(calls.some((u) => u.endsWith("/GetConversation")));
  } finally {
    fx.cleanup();
  }
});

test("persists favorites, keeps chronological order in All, and blocks unsafe open actions", async () => {
  const fx = makeTempFixture();
  try {
    const conv1Dir = path.join(fx.geminiHome, "antigravity", "brain", fx.conv1);
    fs.writeFileSync(path.join(conv1Dir, "raw.json"), JSON.stringify({ hello: true }));

    const execCalls = [];
    const store = new ArtifactGalleryStore({
      dataDir: fx.dataDir,
      geminiHome: fx.geminiHome,
      platform: "darwin",
      env: {},
      execFileImpl: async (cmd, args) => { execCalls.push({ cmd, args }); },
    });

    const scan1 = await store.scan();
    assert.ok(!scan1.artifacts.some((a) => a.fileName === "run.sh"));
    const audit = scan1.artifacts.find((a) => a.fileName === "audit.html");
    const rawJson = scan1.artifacts.find((a) => a.fileName === "raw.json");
    assert.ok(audit && rawJson);

    const fav = store.toggleFavorite(audit.id);
    assert.equal(fav.isFavorite, true);

    // Favoriting an older item must not pin it above newer items in All list
    const newerTime = new Date(Date.now() + 60_000);
    const planPath = path.join(fx.geminiHome, "antigravity-cli", "brain", fx.conv2, "plan.md");
    fs.utimesSync(planPath, newerTime, newerTime);
    const allOrder = await store.scan();
    assert.equal(allOrder.artifacts[0].fileName, "plan.md");

    // Reload from disk to prove favorite persistence
    const store2 = new ArtifactGalleryStore({
      dataDir: fx.dataDir,
      geminiHome: fx.geminiHome,
      platform: "darwin",
      env: {},
      execFileImpl: async (cmd, args) => { execCalls.push({ cmd, args }); },
    });
    const scan2 = await store2.scan({ onlyFavorites: true, query: "audit" });
    assert.equal(scan2.totals.filtered, 1);
    assert.equal(scan2.artifacts[0].id, audit.id);

    await store2.openExternal(audit.id, "reveal");
    await store2.openExternal(audit.id, "open");
    assert.equal(execCalls.length, 2);
    assert.equal(execCalls[0].cmd, "/usr/bin/open");
    assert.equal(execCalls[0].args[0], "-R");

    // Non-allowlisted extension (.json) cannot be opened directly
    await assert.rejects(() => store2.openExternal(rawJson.id, "open"), /blocked for safety/i);
  } finally {
    fx.cleanup();
  }
});

test("code blocks wrap without horizontal scroll and include language tag and copy button", () => {
  const pluginRoot = path.resolve(import.meta.dirname, "..");
  const css = fs.readFileSync(path.join(pluginRoot, "src", "ui", "styles.css"), "utf8");
  const appJs = fs.readFileSync(path.join(pluginRoot, "src", "ui", "app.js"), "utf8");

  assert.match(css, /\.md-body pre\s*\{[^}]*white-space:\s*pre-wrap;/);
  assert.match(css, /\.md-body pre\s*\{[^}]*overflow-wrap:\s*anywhere;/);
  assert.match(css, /\.md-body pre\s*\{[^}]*overflow-x:\s*hidden;/);
  assert.match(appJs, /class="code-head"><span class="code-lang">/);
  assert.match(appJs, /class="code-copy-btn"/);
  assert.match(appJs, /@@IC_\$\{idx\}@@/);
  assert.match(appJs, /highlightCode\(cleanCode, langTag, escapeHtml\)/);
  assert.match(css, /\.hljs-keyword/);
  assert.match(appJs, /callout-\$\{escapeHtml\(kind\)\}/);
  assert.match(css, /\.callout-important/);
  assert.match(appJs, /class="md-figure"/);
  assert.match(css, /\.sidebar\s*\{/);
  // Regression guard: search/tab rescan must not flash global refresh loading UI
  assert.match(appJs, /async function rescan\(\{[^}]*showLoading = false/);
  assert.match(appJs, /if \(seq !== scanSeq\) return;/);
  assert.equal((appJs.match(/showLoading:\s*true/g) || []).length, 1);
});

test("getArtifact inlines local markdown images inside root and ignores images outside root", async () => {
  const fx = makeTempFixture();
  try {
    const convDir = path.join(fx.geminiHome, "antigravity", "brain", fx.conv1);
    const assetsDir = path.join(convDir, "assets");
    fs.mkdirSync(assetsDir, { recursive: true });
    const pngBytes = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de", "hex");
    const localImg = path.join(assetsDir, "chart.png");
    fs.writeFileSync(localImg, pngBytes);
    const outsideImg = path.join(fx.base, "leak.png");
    fs.writeFileSync(outsideImg, pngBytes);

    fs.writeFileSync(
      path.join(convDir, "doc-with-imgs.md"),
      `# Doc\n\n![Chart](${localImg})\n\n![Rel](assets/chart.png)\n\n![Leak](${outsideImg})\n`
    );

    const store = new ArtifactGalleryStore({ dataDir: fx.dataDir, geminiHome: fx.geminiHome, env: {} });
    const scan = await store.scan();
    const item = scan.artifacts.find((a) => a.fileName === "doc-with-imgs.md");
    const detail = store.getArtifact(item.id);

    assert.ok(detail.inlineImages[localImg]?.startsWith("data:image/png;base64,"));
    assert.ok(detail.inlineImages["assets/chart.png"]?.startsWith("data:image/png;base64,"));
    assert.equal(detail.inlineImages[outsideImg], undefined);
  } finally {
    fx.cleanup();
  }
});

test("deleteArtifact moves file and metadata sidecar to trash and clears saved state", async () => {
  const fx = makeTempFixture();
  try {
    const trashDir = path.join(fx.base, "trash");
    const store = new ArtifactGalleryStore({
      dataDir: fx.dataDir,
      geminiHome: fx.geminiHome,
      trashDir,
      env: {},
    });
    const scan1 = await store.scan();
    const audit = scan1.artifacts.find((a) => a.fileName === "audit.html");
    store.toggleFavorite(audit.id);

    const res = store.deleteArtifact(audit.id);
    assert.equal(res.ok, true);
    assert.ok(fs.existsSync(res.trashedPath));
    assert.ok(!fs.existsSync(audit.filePath));
    assert.ok(!fs.existsSync(`${audit.filePath}.metadata.json`));

    const scan2 = await store.scan();
    assert.equal(scan2.totals.all, 2);
    assert.equal(scan2.totals.favorites, 0);
  } finally {
    fx.cleanup();
  }
});

test("exportZip and importZip bundle referenced assets with relative links, restore saved state, and deduplicate safely", async () => {
  const fx = makeTempFixture();
  try {
    const convDir = path.join(fx.geminiHome, "antigravity", "brain", fx.conv1);
    const assetsDir = path.join(convDir, "assets");
    fs.mkdirSync(assetsDir, { recursive: true });
    const png1 = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de", "hex");
    const png2 = Buffer.from("89504e470d0a1a0a0000000d4948445200000002000000020802000000fd059a73", "hex");
    const absImg = path.join(assetsDir, "chart.png");
    const unusedImg = path.join(assetsDir, "unused.png");
    const outsideImg = path.join(fx.base, "leak.png");
    fs.writeFileSync(absImg, png1);
    fs.writeFileSync(unusedImg, png2);
    fs.writeFileSync(outsideImg, png1);

    const docPath = path.join(convDir, "report.md");
    const originalMd = `# Visual Report\n\n![Chart](${absImg})\n\n![[assets/chart.png|Same]]\n\n![Leak](${outsideImg})\n\n\`\`\`md\n![CodeExample](${absImg})\n\`\`\`\n`;
    fs.writeFileSync(docPath, originalMd);

    const srcStore = new ArtifactGalleryStore({ dataDir: fx.dataDir, geminiHome: fx.geminiHome, env: {} });
    const scan1 = await srcStore.scan();
    const report = scan1.artifacts.find((a) => a.fileName === "report.md");
    srcStore.toggleFavorite(report.id);

    const zipPath = path.join(fx.base, "out", "report.zip");
    const exp = await srcStore.exportZip({ mode: "single", id: report.id, zipPath });
    assert.equal(exp.ok, true);
    assert.equal(exp.count, 1);
    assert.equal(exp.assetCount, 1);
    assert.ok(fs.existsSync(zipPath));
    // Original file on disk must remain untouched
    assert.equal(fs.readFileSync(docPath, "utf8"), originalMd);

    // Import into a brand-new isolated store (simulating another machine/account)
    const dstData = path.join(fx.base, "dst-data");
    const dstGemini = path.join(fx.base, "dst-gemini");
    const dstTrash = path.join(fx.base, "dst-trash");
    const dstStore = new ArtifactGalleryStore({
      dataDir: dstData,
      geminiHome: dstGemini,
      trashDir: dstTrash,
      env: {},
    });

    const imp1 = await dstStore.importZip({ zipPath });
    assert.equal(imp1.ok, true);
    assert.equal(imp1.imported, 1);
    assert.equal(imp1.skipped, 0);

    const dstScan = await dstStore.scan();
    // Bundled PNG inside assets/ must NOT pollute sidebar list
    assert.equal(dstScan.totals.all, 1);
    assert.equal(dstScan.totals.favorites, 1);
    const importedItem = dstScan.artifacts[0];
    assert.equal(importedItem.id, imp1.firstImportedId);
    assert.equal(importedItem.isFavorite, true);
    assert.equal(importedItem.conversationId, "");

    const detail = dstStore.getArtifact(importedItem.id);
    assert.ok(detail.content.includes("![Chart](assets/chart.png)"));
    assert.ok(detail.content.includes("![[assets/chart.png|Same]]"));
    assert.ok(!detail.content.includes(absImg.replace(path.basename(absImg), "") + "chart.png)\n\n![["));
    assert.ok(detail.inlineImages["assets/chart.png"]?.startsWith("data:image/png;base64,"));

    // Re-importing identical zip skips duplicate
    const imp2 = await dstStore.importZip({ zipPath });
    assert.equal(imp2.imported, 0);
    assert.equal(imp2.skipped, 1);

    // Modifying source and re-exporting imports as -2 without overwriting
    fs.writeFileSync(docPath, `${originalMd}\nUpdated paragraph.\n`);
    const zipPath2 = path.join(fx.base, "out", "report-v2.zip");
    await srcStore.exportZip({ mode: "single", id: report.id, zipPath: zipPath2 });
    const imp3 = await dstStore.importZip({ zipPath: zipPath2 });
    assert.equal(imp3.imported, 1);
    assert.equal(imp3.skipped, 0);
    assert.equal((await dstStore.scan()).totals.all, 2);

    // Deleting imported artifact trashes its whole folder (including assets/)
    const del = dstStore.deleteArtifact(importedItem.id);
    assert.equal(del.ok, true);
    assert.ok(fs.existsSync(path.join(del.trashedPath, "assets", "chart.png")));
    assert.equal((await dstStore.scan()).totals.all, 1);

    // Bulk ★ Saved export bundles only favorited items
    const savedZip = path.join(fx.base, "out", "saved.zip");
    const expSaved = await srcStore.exportZip({ mode: "saved", zipPath: savedZip });
    assert.equal(expSaved.count, 1);
  } finally {
    fx.cleanup();
  }
});

test("importZip blocks zip-slip paths and oversized archives, and exportZip handles user cancel cleanly", async () => {
  const fx = makeTempFixture();
  try {
    const store = new ArtifactGalleryStore({
      dataDir: fx.dataDir,
      geminiHome: fx.geminiHome,
      platform: "darwin",
      env: {},
      execFileImpl: async (cmd) => {
        if (cmd === "/usr/bin/osascript") {
          const err = new Error("Command failed: User canceled. (-128)");
          err.stderr = "execution error: User canceled. (-128)";
          throw err;
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
    });
    const scan = await store.scan();
    const cancelExp = await store.exportZip({ mode: "single", id: scan.artifacts[0].id });
    assert.deepEqual(cancelExp, { ok: false, canceled: true });
    const cancelImp = await store.importZip();
    assert.deepEqual(cancelImp, { ok: false, canceled: true });

    // Real zip archive containing a zip-slip traversal entry
    const evilZip = path.join(fx.base, "evil.zip");
    fs.writeFileSync(
      evilZip,
      zipSync({
        "manifest.json": strToU8(JSON.stringify({ version: 1, items: [] })),
        "../escape.md": strToU8("# pwned"),
      })
    );
    await assert.rejects(() => store.importZip({ zipPath: evilZip }), /unsafe path/i);

    // Real zip archive containing Windows drive-letter entry
    const winEvilZip = path.join(fx.base, "win-evil.zip");
    fs.writeFileSync(
      winEvilZip,
      zipSync({
        "C:\\evil.md": strToU8("# pwned"),
      })
    );
    await assert.rejects(() => store.importZip({ zipPath: winEvilZip }), /unsafe path/i);

    // Zip-bomb guard: >64 MiB uncompressed payload compresses tiny but is rejected before full extraction
    const bombZip = path.join(fx.base, "bomb.zip");
    const bigZeroes = new Uint8Array(65 * 1024 * 1024);
    fs.writeFileSync(bombZip, zipSync({ "items/big/big.txt": bigZeroes }, { level: 9 }));
    await assert.rejects(() => store.importZip({ zipPath: bombZip }), /uncompressed limit/i);
  } finally {
    fx.cleanup();
  }
});

test("cross-platform openExternal, pickers, headless fallback, and scan maxItems truncation", async () => {
  const fx = makeTempFixture();
  try {
    // Windows openExternal & PowerShell picker
    const winCalls = [];
    const winStore = new ArtifactGalleryStore({
      dataDir: fx.dataDir,
      geminiHome: fx.geminiHome,
      platform: "win32",
      downloadsDir: path.join(fx.base, "win-downloads"),
      env: {},
      execFileImpl: async (cmd, args) => {
        winCalls.push({ cmd, args });
        return { stdout: "" }; // empty stdout => canceled
      },
    });
    const winScan = await winStore.scan({ maxItems: 2 });
    assert.equal(winScan.truncated, true);
    assert.equal(winScan.artifacts.length, 2);
    assert.equal(winScan.totals.filtered, 3);
    assert.ok(winScan.artifacts[0].fileUri.startsWith("file://"));

    await winStore.openExternal(winScan.artifacts[0].id, "reveal");
    await winStore.openExternal(winScan.artifacts[0].id, "open");
    assert.equal(winCalls[0].cmd, "explorer.exe");
    assert.ok(winCalls[0].args[0].startsWith("/select,"));
    assert.equal(winCalls[1].cmd, "explorer.exe");
    assert.equal(winCalls[1].args[0], winScan.artifacts[0].filePath);

    const winCancel = await winStore.importZip();
    assert.deepEqual(winCancel, { ok: false, canceled: true });
    assert.equal(winCalls[2].cmd, "powershell.exe");

    // Linux openExternal & headless fallback (neither zenity nor kdialog present)
    const linuxCalls = [];
    const linuxDownloads = path.join(fx.base, "linux-downloads");
    const linuxStore = new ArtifactGalleryStore({
      dataDir: fx.dataDir,
      geminiHome: fx.geminiHome,
      platform: "linux",
      downloadsDir: linuxDownloads,
      env: {},
      execFileImpl: async (cmd, args) => {
        linuxCalls.push({ cmd, args });
        if (cmd === "zenity" || cmd === "kdialog") {
          const err = new Error(`spawn ${cmd} ENOENT`);
          err.code = "ENOENT";
          throw err;
        }
        return { stdout: "" };
      },
    });
    const linuxScan = await linuxStore.scan();
    await linuxStore.openExternal(linuxScan.artifacts[0].id, "reveal");
    await linuxStore.openExternal(linuxScan.artifacts[0].id, "open");
    assert.equal(linuxCalls[0].cmd, "xdg-open");
    assert.equal(linuxCalls[0].args[0], path.dirname(linuxScan.artifacts[0].filePath));
    assert.equal(linuxCalls[1].cmd, "xdg-open");
    assert.equal(linuxCalls[1].args[0], linuxScan.artifacts[0].filePath);

    // Headless export falls back to downloadsDir automatically
    const headlessExp = await linuxStore.exportZip({ mode: "single", id: linuxScan.artifacts[0].id });
    assert.equal(headlessExp.ok, true);
    assert.ok(headlessExp.zipPath.startsWith(linuxDownloads));
    assert.ok(fs.existsSync(headlessExp.zipPath));

    // Headless import returns needsPath so UI can prompt user for a .zip path
    const headlessImp = await linuxStore.importZip();
    assert.deepEqual(headlessImp, { ok: false, canceled: false, needsPath: true });
  } finally {
    fx.cleanup();
  }
});

test("HTML artifact with local image asset exports cleanly and inlines image in previewHtml after import", async () => {
  const fx = makeTempFixture();
  try {
    const convDir = path.join(fx.geminiHome, "antigravity", "brain", fx.conv1);
    const assetsDir = path.join(convDir, "assets");
    fs.mkdirSync(assetsDir, { recursive: true });
    const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de", "hex");
    const absLogo = path.join(assetsDir, "logo.png");
    fs.writeFileSync(absLogo, png);
    fs.writeFileSync(
      path.join(convDir, "deck.html"),
      `<!DOCTYPE html><html><body><img src="${absLogo}" alt="Logo" /></body></html>`
    );

    const srcStore = new ArtifactGalleryStore({ dataDir: fx.dataDir, geminiHome: fx.geminiHome, env: {} });
    const scan1 = await srcStore.scan();
    const deck = scan1.artifacts.find((a) => a.fileName === "deck.html");
    const zipPath = path.join(fx.base, "deck.zip");
    const exp = await srcStore.exportZip({ mode: "single", id: deck.id, zipPath });
    assert.equal(exp.count, 1);
    assert.equal(exp.assetCount, 1);

    const dstStore = new ArtifactGalleryStore({
      dataDir: path.join(fx.base, "dst-data"),
      geminiHome: path.join(fx.base, "dst-gemini"),
      env: {},
    });
    const imp = await dstStore.importZip({ zipPath });
    assert.equal(imp.imported, 1);
    await dstStore.scan();
    const detail = dstStore.getArtifact(imp.firstImportedId);
    assert.ok(detail.content.includes('src="assets/logo.png"'));
    assert.ok(detail.previewHtml.includes("src=\"data:image/png;base64,"));
  } finally {
    fx.cleanup();
  }
});
