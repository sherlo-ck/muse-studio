import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { getSlotConfig, loadAccountsConfig, loadSelectorsConfig, sanitizeFileSegment } from "./config.mjs";

const slotQueues = new Map();
const slotPendingCounts = new Map();
const slotState = new Map();

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/**
 * Cross-process lockfile inside profileDir so CLI login and MCP server never open the same Chrome profile simultaneously.
 */
async function acquireCrossProcessLock(profileDir, slotId, timeoutMs = 60000) {
  const lockPath = path.join(profileDir, ".muse-slot.lock");
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, slotId, createdAt: new Date().toISOString() }));
      fs.closeSync(fd);
      return () => {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // ignore cleanup error
        }
      };
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      // Check if lock belongs to a dead process (stale lock recovery)
      try {
        const info = JSON.parse(fs.readFileSync(lockPath, "utf8"));
        if (info?.pid && !isProcessAlive(Number(info.pid))) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // If lock file is unreadable and older than 15s, reclaim it
        try {
          const st = fs.statSync(lockPath);
          if (Date.now() - st.mtimeMs > 15000) {
            fs.unlinkSync(lockPath);
            continue;
          }
        } catch {
          continue;
        }
      }
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  throw new Error(`[${slotId}] Profile is currently locked by another process (${lockPath}).`);
}

function withSlotLock(slotId, profileDir, fn) {
  // Synchronously increment pending count BEFORE awaiting so role load-balancer sees queued tasks immediately.
  slotPendingCounts.set(slotId, (slotPendingCounts.get(slotId) || 0) + 1);
  const prev = slotQueues.get(slotId) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      const releaseFileLock = await acquireCrossProcessLock(profileDir, slotId);
      try {
        return await fn();
      } finally {
        releaseFileLock();
      }
    })
    .finally(() => {
      const left = Math.max(0, (slotPendingCounts.get(slotId) || 1) - 1);
      slotPendingCounts.set(slotId, left);
    });
  slotQueues.set(slotId, next.catch(() => {}));
  return next;
}

function getSlotStatusSnapshot(slotId) {
  const cfg = getSlotConfig(slotId);
  const entries = fs.existsSync(cfg.profileDir)
    ? fs.readdirSync(cfg.profileDir).filter((n) => n !== ".muse-slot.lock")
    : [];
  const profileHasData = fs.existsSync(path.join(cfg.profileDir, "Default")) || entries.length > 0;
  const runtime = slotState.get(slotId) || { busy: false, lastTaskAt: null, lastStatus: "idle", lastError: null };
  const queued = slotPendingCounts.get(slotId) || 0;
  return {
    slotId,
    label: cfg.label,
    email: cfg.email,
    role: cfg.role,
    proxy: cfg.proxy || "(system/default)",
    profileDir: cfg.profileDir,
    profileInitialized: profileHasData,
    queuedTasks: queued,
    ...runtime,
    busy: Boolean(runtime.busy || queued > 0),
  };
}

export function getAllSlotsStatus() {
  const cfg = loadAccountsConfig();
  return Object.keys(cfg.slots || {}).map((id) => getSlotStatusSnapshot(id));
}

export function reserveLeastBusySlot(candidateIds) {
  const all = getAllSlotsStatus();
  const matching = all.filter((s) => candidateIds.includes(s.slotId));
  if (matching.length === 0) {
    throw new Error("No matching slots available.");
  }
  matching.sort((a, b) => {
    if (a.queuedTasks !== b.queuedTasks) return a.queuedTasks - b.queuedTasks;
    if (a.busy !== b.busy) return a.busy ? 1 : -1;
    return String(a.lastTaskAt || "").localeCompare(String(b.lastTaskAt || ""));
  });
  return matching[0].slotId;
}

async function launchSlotContext(slotCfg, { visible = false } = {}) {
  const launchOpts = {
    channel: slotCfg.chromeChannel || "chrome",
    headless: visible ? false : slotCfg.defaultHeadless,
    viewport: { width: 1280, height: 900 },
    acceptDownloads: true,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--no-first-run",
      "--no-default-browser-check",
    ],
  };
  if (slotCfg.proxy) {
    launchOpts.proxy = { server: slotCfg.proxy };
  }
  return chromium.launchPersistentContext(slotCfg.profileDir, launchOpts);
}

async function findFirstVisible(page, selectorList, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const sel of selectorList) {
      const loc = page.locator(sel).first();
      try {
        if ((await loc.count()) > 0 && (await loc.isVisible())) {
          return { locator: loc, selector: sel };
        }
      } catch {
        // try next selector
      }
    }
    await page.waitForTimeout(250);
  }
  return null;
}

async function detectPageGate(page, selectors) {
  const url = page.url();
  const bodyText = await page.evaluate(() => (document.body?.innerText || "").slice(0, 4000)).catch(() => "");

  if (url.includes("/access") && !url.includes("disclosure")) {
    for (const marker of selectors.waitlist_markers) {
      if (bodyText.includes(marker)) {
        return { blocked: "waitlist", message: "Hit Muse regional waitlist. Switch your proxy (e.g. Clash Verge) to a US node." };
      }
    }
  }
  for (const marker of selectors.waitlist_markers) {
    if (bodyText.includes(marker)) {
      return { blocked: "waitlist", message: "Hit Muse regional waitlist. Switch your proxy (e.g. Clash Verge) to a US node." };
    }
  }
  for (const marker of selectors.login_wall_markers) {
    if (bodyText.includes(marker)) {
      return { blocked: "login_required", message: `Session not signed in (${marker}). Run: node src/cli.mjs login <slot>` };
    }
  }
  return null;
}

async function snapshotDomMedia(page) {
  return page.evaluate(() => {
    const items = [];
    for (const v of document.querySelectorAll("video")) {
      const src = v.currentSrc || v.src || v.querySelector("source")?.src || "";
      if (src) items.push({ kind: "video", url: src });
    }
    for (const img of document.querySelectorAll("img")) {
      const src = img.currentSrc || img.src || "";
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      if (src && (w >= 320 || h >= 320)) {
        items.push({ kind: "image", url: src, width: w, height: h });
      }
    }
    for (const a of document.querySelectorAll("a[download], a[href*='.mp4'], a[href*='.png'], a[href*='.jpg'], a[href*='.webp']")) {
      const href = a.href || "";
      if (href) {
        const kind = href.includes(".mp4") ? "video" : "image";
        items.push({ kind, url: href });
      }
    }
    return items;
  }).catch(() => []);
}

async function readLatestAssistantText(page, selectors) {
  for (const sel of selectors.assistant_message_blocks) {
    try {
      const locs = page.locator(sel);
      const count = await locs.count();
      if (count > 0) {
        const txt = (await locs.nth(count - 1).innerText()).trim();
        if (txt) return txt;
      }
    } catch {
      // try next
    }
  }
  return "";
}

async function isStillGenerating(page, selectors) {
  for (const sel of selectors.stop_or_generating_indicators) {
    try {
      const loc = page.locator(sel).first();
      if ((await loc.count()) > 0 && (await loc.isVisible())) {
        return true;
      }
    } catch {
      // ignore
    }
  }
  return false;
}

function guessExtension(contentType = "", url = "", fallbackKind = "image") {
  const ct = contentType.toLowerCase();
  if (ct.includes("video/mp4") || url.toLowerCase().includes(".mp4")) return ".mp4";
  if (ct.includes("video/webm") || url.toLowerCase().includes(".webm")) return ".webm";
  if (ct.includes("image/png") || url.toLowerCase().includes(".png")) return ".png";
  if (ct.includes("image/webp") || url.toLowerCase().includes(".webp")) return ".webp";
  if (ct.includes("image/jpeg") || ct.includes("image/jpg") || url.toLowerCase().includes(".jpg")) return ".jpg";
  return fallbackKind === "video" ? ".mp4" : ".png";
}

/**
 * Download media using Playwright context.request (bypasses browser CORS and streams raw Buffers without JS Base64 bloat).
 * Falls back to native FileReader inside page only for blob: URLs.
 */
async function downloadMediaFromContext(context, page, url, outDir, prefix, fallbackKind) {
  fs.mkdirSync(outDir, { recursive: true });
  let buffer;
  let contentType = "";

  if (/^https?:\/\//i.test(url)) {
    const res = await context.request.get(url, { timeout: 120000 });
    if (!res.ok()) {
      throw new Error(`HTTP ${res.status()} fetching ${url}`);
    }
    contentType = res.headers()["content-type"] || "";
    buffer = await res.body();
  } else {
    const result = await page.evaluate(async (targetUrl) => {
      const res = await fetch(targetUrl, { credentials: "include" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("FileReader failed"));
        reader.readAsDataURL(blob);
      });
      const commaIdx = dataUrl.indexOf(",");
      return {
        contentType: blob.type || res.headers.get("content-type") || "",
        base64: commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : "",
      };
    }, url);
    contentType = result.contentType;
    buffer = Buffer.from(result.base64, "base64");
  }

  const ext = guessExtension(contentType, url, fallbackKind);
  const outFile = path.join(outDir, `${prefix}${ext}`);
  fs.writeFileSync(outFile, buffer);
  return {
    path: outFile,
    kind: ext === ".mp4" || ext === ".webm" ? "video" : "image",
    contentType,
    bytes: buffer.length,
    sourceUrl: url.startsWith("blob:") ? "blob:(captured)" : url,
  };
}

/**
 * Interactive one-time login helper for a slot. Opens visible Chrome so the user can sign in once.
 */
export async function loginSlotInteractive(slotId) {
  const slotCfg = getSlotConfig(slotId);
  const selectors = loadSelectorsConfig();
  return withSlotLock(slotId, slotCfg.profileDir, async () => {
    slotState.set(slotId, { busy: true, lastTaskAt: new Date().toISOString(), lastStatus: "logging_in", lastError: null });
    const context = await launchSlotContext(slotCfg, { visible: true });
    try {
      const page = context.pages()[0] || (await context.newPage());
      await page.goto(slotCfg.baseUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
      console.error(`[muse-studio] Opened Chrome for ${slotId} (${slotCfg.email}). Complete login in the browser window; waiting for main Muse composer...`);

      const deadline = Date.now() + 10 * 60 * 1000;
      let loggedIn = false;
      while (Date.now() < deadline) {
        if (context.pages().length === 0) break;
        const activePage = context.pages()[0];
        const composer = await findFirstVisible(activePage, selectors.composer_inputs, 1000);
        const gate = await detectPageGate(activePage, selectors);
        if (composer && !gate) {
          loggedIn = true;
          await activePage.waitForTimeout(2000);
          break;
        }
        await activePage.waitForTimeout(1500);
      }

      slotState.set(slotId, {
        busy: false,
        lastTaskAt: new Date().toISOString(),
        lastStatus: loggedIn ? "logged_in" : "closed_unverified",
        lastError: null,
      });
      return { slotId, email: slotCfg.email, profileDir: slotCfg.profileDir, loggedIn };
    } finally {
      await context.close().catch(() => {});
    }
  });
}

/**
 * Verify whether a slot has an active, non-waitlisted session without sending any prompt.
 */
export async function checkSlotSession(slotId, { visible = false } = {}) {
  const slotCfg = getSlotConfig(slotId);
  const selectors = loadSelectorsConfig();
  return withSlotLock(slotId, slotCfg.profileDir, async () => {
    slotState.set(slotId, { busy: true, lastTaskAt: new Date().toISOString(), lastStatus: "checking", lastError: null });
    const context = await launchSlotContext(slotCfg, { visible });
    const screenshotPath = path.join(slotCfg.logsRoot, `${sanitizeFileSegment(slotId)}_check_${Date.now()}.png`);
    try {
      const page = context.pages()[0] || (await context.newPage());
      await page.goto(slotCfg.baseUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
      await page.waitForTimeout(3500);
      const gate = await detectPageGate(page, selectors);
      const composer = await findFirstVisible(page, selectors.composer_inputs, 4000);
      await page.screenshot({ path: screenshotPath, fullPage: false }).catch(() => {});

      const ready = Boolean(composer && !gate);
      slotState.set(slotId, {
        busy: false,
        lastTaskAt: new Date().toISOString(),
        lastStatus: ready ? "ready" : (gate?.blocked || "composer_not_found"),
        lastError: gate?.message || null,
      });
      return {
        slotId,
        email: slotCfg.email,
        ready,
        url: page.url(),
        gate,
        composerSelector: composer?.selector || null,
        screenshotPath,
      };
    } finally {
      await context.close().catch(() => {});
    }
  });
}

/**
 * Core task dispatcher: sends a prompt + optional reference attachments to a specific Muse slot,
 * waits for completion, and downloads newly generated images/videos to outputDir.
 */
export async function dispatchToSlot({
  slotId,
  prompt,
  attachments = [],
  outputDir,
  filePrefix,
  expectMedia = "any", // "image" | "video" | "any" | "none"
  newChat = true,
  useSystemPrefix = true,
  timeoutMs,
  visible = false,
}) {
  const slotCfg = getSlotConfig(slotId);
  const selectors = loadSelectorsConfig();
  const effectiveTimeout = timeoutMs || slotCfg.timeout_ms || 300000;
  const absAttachments = attachments.map((p) => {
    const abs = path.resolve(p);
    if (!fs.existsSync(abs)) {
      throw new Error(`Attachment not found: ${abs}`);
    }
    return abs;
  });

  const targetOutDir = outputDir
    ? path.resolve(outputDir)
    : path.join(slotCfg.logsRoot, "outputs", slotId);
  fs.mkdirSync(targetOutDir, { recursive: true });
  const safePrefix = sanitizeFileSegment(filePrefix || `${slotId}_${Date.now()}`, slotId);
  const fullPrompt = useSystemPrefix && slotCfg.system_prefix
    ? `${slotCfg.system_prefix}\n\n${prompt}`
    : prompt;

  return withSlotLock(slotId, slotCfg.profileDir, async () => {
    const startedAt = Date.now();
    slotState.set(slotId, { busy: true, lastTaskAt: new Date().toISOString(), lastStatus: "running", lastError: null });

    const context = await launchSlotContext(slotCfg, { visible });
    const screenshotPath = path.join(slotCfg.logsRoot, `${safePrefix}_${Date.now()}_final.png`);
    const capturedResponses = [];

    try {
      const page = context.pages()[0] || (await context.newPage());

      page.on("response", async (res) => {
        try {
          const status = res.status();
          if (status < 200 || status >= 300) return;
          const headers = res.headers();
          const ct = (headers["content-type"] || "").toLowerCase();
          const cl = Number(headers["content-length"] || 0);
          const url = res.url();
          const isVideo = ct.startsWith("video/") || url.toLowerCase().includes(".mp4");
          const isLargeImage = ct.startsWith("image/") && (cl === 0 || cl >= 25000);
          if (!isVideo && !isLargeImage) return;
          if (/favicon|logo|avatar|icon|sprite/i.test(url)) return;
          capturedResponses.push({
            kind: isVideo ? "video" : "image",
            url,
            contentType: ct,
            contentLength: cl,
            capturedAt: Date.now(),
          });
        } catch {
          // ignore listener errors
        }
      });

      await page.goto(slotCfg.baseUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
      await page.waitForTimeout(3000);

      const gate = await detectPageGate(page, selectors);
      if (gate) {
        await page.screenshot({ path: screenshotPath }).catch(() => {});
        throw new Error(`[${slotId}] ${gate.message} (screenshot: ${screenshotPath})`);
      }

      if (newChat) {
        const newBtn = await findFirstVisible(page, selectors.new_chat_buttons, 2500);
        if (newBtn) {
          await newBtn.locator.click().catch(() => {});
          await page.waitForTimeout(1000);
        }
      }

      const composer = await findFirstVisible(page, selectors.composer_inputs, 15000);
      if (!composer) {
        await page.screenshot({ path: screenshotPath }).catch(() => {});
        throw new Error(`[${slotId}] Could not locate Muse message input box. Screenshot saved: ${screenshotPath}`);
      }

      // Upload attachments FIRST, then snapshot baseline media so uploaded reference previews are never mistaken for AI outputs.
      if (absAttachments.length > 0) {
        let uploaded = false;
        for (const sel of selectors.file_inputs) {
          const input = page.locator(sel).first();
          if ((await input.count()) > 0) {
            await input.setInputFiles(absAttachments);
            uploaded = true;
            break;
          }
        }
        if (!uploaded) {
          const attachBtn = await findFirstVisible(page, selectors.attach_buttons, 4000);
          if (!attachBtn) {
            await page.screenshot({ path: screenshotPath }).catch(() => {});
            throw new Error(`[${slotId}] Could not locate file input or attach button for ${absAttachments.length} attachment(s).`);
          }
          const [chooser] = await Promise.all([
            page.waitForEvent("filechooser", { timeout: 10000 }),
            attachBtn.locator.click(),
          ]);
          await chooser.setFiles(absAttachments);
        }
        await page.waitForTimeout(2500);
      }

      // Baseline taken AFTER attachment preview upload settles and right BEFORE sending the prompt
      const baselineMediaUrls = new Set((await snapshotDomMedia(page)).map((m) => m.url));
      const baselineResponseCount = capturedResponses.length;
      const baselineAssistantText = await readLatestAssistantText(page, selectors);

      // Fill prompt
      const tagName = await composer.locator.evaluate((el) => el.tagName.toLowerCase());
      await composer.locator.click();
      if (tagName === "textarea" || tagName === "input") {
        await composer.locator.fill(fullPrompt);
      } else {
        await page.keyboard.insertText(fullPrompt);
      }
      await page.waitForTimeout(400);

      // Send message
      const sendBtn = await findFirstVisible(page, selectors.send_buttons, 2500);
      if (sendBtn && (await sendBtn.locator.isEnabled().catch(() => true))) {
        await sendBtn.locator.click();
      } else {
        await page.keyboard.press("Enter");
      }

      // Poll for completion & newly produced media
      const deadline = Date.now() + effectiveTimeout;
      let latestText = baselineAssistantText;
      let stableTicks = 0;
      let discoveredMedia = [];
      let completedNormally = false;

      await page.waitForTimeout(4000);

      while (Date.now() < deadline) {
        const generating = await isStillGenerating(page, selectors);
        const domMedia = (await snapshotDomMedia(page)).filter((m) => !baselineMediaUrls.has(m.url));
        const netMedia = capturedResponses.slice(baselineResponseCount);

        const combinedMap = new Map();
        for (const item of [...domMedia, ...netMedia]) {
          if (!combinedMap.has(item.url)) {
            combinedMap.set(item.url, item);
          }
        }
        discoveredMedia = Array.from(combinedMap.values());

        const currentText = await readLatestAssistantText(page, selectors);
        const textChanged = currentText && currentText !== baselineAssistantText;
        const hasExpectedMedia =
          expectMedia === "none"
            ? true
            : expectMedia === "video"
              ? discoveredMedia.some((m) => m.kind === "video")
              : expectMedia === "image"
                ? discoveredMedia.some((m) => m.kind === "image")
                : discoveredMedia.length > 0;

        if (!generating && hasExpectedMedia && (discoveredMedia.length > 0 || textChanged)) {
          if (currentText === latestText) {
            stableTicks += 1;
          } else {
            stableTicks = 0;
          }
          if (stableTicks >= 2) {
            completedNormally = true;
            break;
          }
        } else if (!generating && expectMedia === "none" && textChanged && currentText === latestText) {
          stableTicks += 1;
          if (stableTicks >= 2) {
            completedNormally = true;
            break;
          }
        } else {
          stableTicks = 0;
        }

        latestText = currentText;
        await page.waitForTimeout(3000);
      }

      await page.screenshot({ path: screenshotPath }).catch(() => {});

      const savedFiles = [];
      const downloadWarnings = [];
      const prioritized =
        expectMedia === "video"
          ? [...discoveredMedia.filter((m) => m.kind === "video"), ...discoveredMedia.filter((m) => m.kind !== "video")]
          : expectMedia === "image"
            ? [...discoveredMedia.filter((m) => m.kind === "image"), ...discoveredMedia.filter((m) => m.kind !== "image")]
            : discoveredMedia;

      let idx = 1;
      for (const item of prioritized) {
        try {
          const saved = await downloadMediaFromContext(
            context,
            page,
            item.url,
            targetOutDir,
            `${safePrefix}_${String(idx).padStart(2, "0")}`,
            item.kind
          );
          if (saved.bytes >= 4096) {
            savedFiles.push(saved);
            idx += 1;
          } else {
            fs.unlinkSync(saved.path);
          }
        } catch (dlErr) {
          downloadWarnings.push({ url: item.url.startsWith("blob:") ? "blob:" : item.url, error: dlErr.message });
        }
      }

      const timedOut = !completedNormally && Date.now() >= deadline;
      const elapsedSec = Number(((Date.now() - startedAt) / 1000).toFixed(1));
      slotState.set(slotId, {
        busy: false,
        lastTaskAt: new Date().toISOString(),
        lastStatus: timedOut ? "timeout" : "ok",
        lastError: timedOut ? `Timed out after ${effectiveTimeout}ms waiting for expected media (${expectMedia})` : null,
      });

      return {
        slotId,
        email: slotCfg.email,
        role: slotCfg.role,
        timedOut,
        elapsedSec,
        assistantText: latestText,
        savedFiles,
        downloadWarnings,
        screenshotPath,
        pageUrl: page.url(),
      };
    } catch (err) {
      slotState.set(slotId, {
        busy: false,
        lastTaskAt: new Date().toISOString(),
        lastStatus: "error",
        lastError: err.message,
      });
      throw err;
    } finally {
      await context.close().catch(() => {});
    }
  });
}
