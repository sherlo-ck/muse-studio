import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import {
  assertSafeAttachmentFile,
  getConcurrencyConfig,
  getSlotConfig,
  loadAccountsConfig,
  loadSelectorsConfig,
  redactProxyUrl,
  sanitizeFileSegment,
  writeJsonAtomic,
} from "./config.mjs";
import {
  buildMuseMemorySyncPrompt,
  buildMuseMistakeBlock,
  listMistakes,
  markMistakesSyncedForSlot,
} from "./mistake-book.mjs";
import { buildMuseHighlightBlock } from "./craft-review.mjs";
import { assertSafeRemoteMediaUrlAsync } from "./providers/base.mjs";

const MAX_MEDIA_DOWNLOAD_BYTES = 250 * 1024 * 1024;

const slotQueues = new Map();
const slotPendingCounts = new Map();
const slotState = new Map();

let globalDispatchQueue = Promise.resolve();
let videoDispatchQueue = Promise.resolve();
let globalQueuedTasks = 0;
let videoQueuedTasks = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
 * Generic cross-process lockfile with stale-PID recovery, fd-leak safety, and ownership-verified release.
 */
async function acquireFileLock(lockPath, label, timeoutMs = 60000) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const lockToken = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, token: lockToken, label, createdAt: new Date().toISOString() })
        );
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        try {
          const current = JSON.parse(fs.readFileSync(lockPath, "utf8"));
          if (current?.token === lockToken) {
            fs.unlinkSync(lockPath);
          }
        } catch {
          // lock already removed or unreadable
        }
      };
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      try {
        const info = JSON.parse(fs.readFileSync(lockPath, "utf8"));
        if (info?.pid && !isProcessAlive(Number(info.pid))) {
          const stalePath = `${lockPath}.stale.${process.pid}.${Date.now()}`;
          try {
            fs.renameSync(lockPath, stalePath);
            fs.unlinkSync(stalePath);
          } catch {
            // another process already reclaimed the stale lock
          }
          continue;
        }
      } catch {
        try {
          const st = fs.statSync(lockPath);
          if (Date.now() - st.mtimeMs > 15000) {
            const stalePath = `${lockPath}.stale.${process.pid}.${Date.now()}`;
            try {
              fs.renameSync(lockPath, stalePath);
              fs.unlinkSync(stalePath);
            } catch {
              // another process already reclaimed the stale lock
            }
            continue;
          }
        } catch {
          continue;
        }
      }
      await sleep(400);
    }
  }
  throw new Error(`[${label}] Timed out waiting for lock (${lockPath}).`);
}

async function acquireCrossProcessLock(profileDir, slotId, timeoutMs = 60000) {
  return acquireFileLock(path.join(profileDir, ".muse-slot.lock"), slotId, timeoutMs);
}

function getDispatchStatePath(profilesRoot) {
  return path.join(profilesRoot, ".muse-dispatch-state.json");
}

function readDispatchState(profilesRoot) {
  const statePath = getDispatchStatePath(profilesRoot);
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return {
      lastTaskFinishedAt: Number(raw.lastTaskFinishedAt) || 0,
      lastVideoFinishedAt: Number(raw.lastVideoFinishedAt) || 0,
      lastVideoBusyAt: Number(raw.lastVideoBusyAt) || 0,
      lastSlotId: raw.lastSlotId || null,
      slotCooldowns: raw.slotCooldowns && typeof raw.slotCooldowns === "object" ? raw.slotCooldowns : {},
    };
  } catch {
    return {
      lastTaskFinishedAt: 0,
      lastVideoFinishedAt: 0,
      lastVideoBusyAt: 0,
      lastSlotId: null,
      slotCooldowns: {},
    };
  }
}

async function recordDispatchOutcome(profilesRoot, { slotId, isVideoTask, serviceBusy, busyCooldownMs }) {
  const statePath = getDispatchStatePath(profilesRoot);
  const stateLockPath = path.join(profilesRoot, ".muse-dispatch-state.lock");
  let release = null;
  try {
    release = await acquireFileLock(stateLockPath, "dispatch-state", 5000);
  } catch {
    // Proceed best-effort if state lock timed out
  }
  try {
    const now = Date.now();
    const state = readDispatchState(profilesRoot);
    state.lastTaskFinishedAt = now;
    state.lastSlotId = slotId;
    if (isVideoTask) {
      state.lastVideoFinishedAt = now;
    }
    const nextCooldowns = {};
    for (const [k, until] of Object.entries(state.slotCooldowns || {})) {
      if (Number(until) > now) {
        nextCooldowns[k] = Number(until);
      }
    }
    if (serviceBusy) {
      const cd = Math.max(0, Number(busyCooldownMs) || 0);
      if (isVideoTask) {
        state.lastVideoBusyAt = now;
      }
      if (cd > 0) {
        nextCooldowns[slotId] = now + cd;
      }
    }
    state.slotCooldowns = nextCooldowns;
    writeJsonAtomic(statePath, state, { mode: 0o600 });
  } catch {
    // ignore state write error
  } finally {
    if (release) release();
  }
}

function withInProcessQueue(queueKind, fn) {
  if (queueKind === "global") {
    globalQueuedTasks += 1;
    const prev = globalDispatchQueue;
    const next = prev
      .catch(() => {})
      .then(fn)
      .finally(() => {
        globalQueuedTasks = Math.max(0, globalQueuedTasks - 1);
      });
    globalDispatchQueue = next.catch(() => {});
    return next;
  }
  if (queueKind === "video") {
    videoQueuedTasks += 1;
    const prev = videoDispatchQueue;
    const next = prev
      .catch(() => {})
      .then(fn)
      .finally(() => {
        videoQueuedTasks = Math.max(0, videoQueuedTasks - 1);
      });
    videoDispatchQueue = next.catch(() => {});
    return next;
  }
  return fn();
}

/**
 * Enforces cross-process global/video serialization and cooldown spacing to avoid Meta Muse rate limits.
 * Lock order is always: global -> video -> slot (deadlock-free).
 */
export async function withDispatchGate({ slotId, isVideoTask, respectCooldown = true }, fn) {
  const cfg = loadAccountsConfig();
  const conc = cfg.concurrency;
  const serialMode = conc.global_serial
    ? "global_serial"
    : isVideoTask && conc.video_serial
      ? "video_serial"
      : "parallel";
  const queueKind = conc.global_serial ? "global" : isVideoTask && conc.video_serial ? "video" : "none";

  slotPendingCounts.set(slotId, (slotPendingCounts.get(slotId) || 0) + 1);
  try {
    return await withInProcessQueue(queueKind, async () => {
      const releases = [];
      try {
        if (conc.global_serial) {
          releases.push(
            await acquireFileLock(
              path.join(cfg.profilesRoot, ".muse-global-dispatch.lock"),
              `global:${slotId}`,
              15 * 60 * 1000
            )
          );
        }
        if (isVideoTask && conc.video_serial) {
          releases.push(
            await acquireFileLock(
              path.join(cfg.profilesRoot, ".muse-video-dispatch.lock"),
              `video:${slotId}`,
              15 * 60 * 1000
            )
          );
        }

        let waitedCooldownMs = 0;
        if (respectCooldown) {
          const now = Date.now();
          const state = readDispatchState(cfg.profilesRoot);
          const taskGap = state.lastTaskFinishedAt ? state.lastTaskFinishedAt + conc.min_task_gap_ms - now : 0;
          const videoGap =
            isVideoTask && state.lastVideoFinishedAt ? state.lastVideoFinishedAt + conc.min_video_gap_ms - now : 0;
          const busyGap =
            isVideoTask && state.lastVideoBusyAt ? state.lastVideoBusyAt + conc.busy_cooldown_ms - now : 0;
          const slotGap = state.slotCooldowns?.[slotId] ? Number(state.slotCooldowns[slotId]) - now : 0;
          waitedCooldownMs = Math.max(0, taskGap, videoGap, busyGap, slotGap);

          if (waitedCooldownMs > 0) {
            slotState.set(slotId, {
              busy: true,
              lastTaskAt: new Date().toISOString(),
              lastStatus: "cooling_down",
              lastError: null,
            });
            console.error(
              `[muse-studio] [${slotId}] Anti-rate-limit cooldown (${serialMode}): waiting ${(waitedCooldownMs / 1000).toFixed(1)}s before dispatch...`
            );
            await sleep(waitedCooldownMs);
          }
        }

        let outcomeBusy = false;
        try {
          const result = await fn({ waitedCooldownMs, serialMode });
          outcomeBusy = Boolean(result?.serviceBusy);
          return result;
        } finally {
          await recordDispatchOutcome(cfg.profilesRoot, {
            slotId,
            isVideoTask,
            serviceBusy: outcomeBusy,
            busyCooldownMs: conc.busy_cooldown_ms,
          });
        }
      } finally {
        while (releases.length > 0) {
          const rel = releases.pop();
          rel();
        }
      }
    });
  } finally {
    const left = Math.max(0, (slotPendingCounts.get(slotId) || 1) - 1);
    slotPendingCounts.set(slotId, left);
  }
}

function withSlotLock(slotId, profileDir, fn, { trackPending = true } = {}) {
  if (trackPending) {
    slotPendingCounts.set(slotId, (slotPendingCounts.get(slotId) || 0) + 1);
  }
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
      if (trackPending) {
        const left = Math.max(0, (slotPendingCounts.get(slotId) || 1) - 1);
        slotPendingCounts.set(slotId, left);
      }
    });
  slotQueues.set(slotId, next.catch(() => {}));
  return next;
}

export function getDispatchRuntimeStatus() {
  const cfg = loadAccountsConfig();
  const conc = getConcurrencyConfig();
  const state = readDispatchState(cfg.profilesRoot);
  const now = Date.now();
  const videoReadyTs = Math.max(
    state.lastVideoFinishedAt ? state.lastVideoFinishedAt + conc.min_video_gap_ms : 0,
    state.lastVideoBusyAt ? state.lastVideoBusyAt + conc.busy_cooldown_ms : 0
  );
  const activeCooldowns = {};
  for (const [k, until] of Object.entries(state.slotCooldowns || {})) {
    if (Number(until) > now) {
      activeCooldowns[k] = new Date(Number(until)).toISOString();
    }
  }
  return {
    concurrency: conc,
    globalQueuedTasks,
    videoQueuedTasks,
    lastSlotId: state.lastSlotId,
    lastTaskFinishedAt: state.lastTaskFinishedAt ? new Date(state.lastTaskFinishedAt).toISOString() : null,
    lastVideoFinishedAt: state.lastVideoFinishedAt ? new Date(state.lastVideoFinishedAt).toISOString() : null,
    lastVideoBusyAt: state.lastVideoBusyAt ? new Date(state.lastVideoBusyAt).toISOString() : null,
    videoReadyAt: videoReadyTs > now ? new Date(videoReadyTs).toISOString() : null,
    videoCooldownRemainingSec: videoReadyTs > now ? Number(((videoReadyTs - now) / 1000).toFixed(1)) : 0,
    activeSlotCooldowns: activeCooldowns,
  };
}

function getSlotStatusSnapshot(slotId) {
  const cfg = getSlotConfig(slotId);
  const fullCfg = loadAccountsConfig();
  const dispatchState = readDispatchState(fullCfg.profilesRoot);
  const entries = fs.existsSync(cfg.profileDir)
    ? fs.readdirSync(cfg.profileDir).filter((n) => n !== ".muse-slot.lock")
    : [];
  const profileHasData = fs.existsSync(path.join(cfg.profileDir, "Default")) || entries.length > 0;
  const runtime = slotState.get(slotId) || { busy: false, lastTaskAt: null, lastStatus: "idle", lastError: null };
  const queued = slotPendingCounts.get(slotId) || 0;
  const cooldownTs = Number(dispatchState.slotCooldowns?.[slotId] || 0);
  const inCooldown = cooldownTs > Date.now();
  return {
    slotId,
    label: cfg.label,
    email: cfg.email,
    role: cfg.role,
    defaultMediaKind: cfg.default_media_kind || "any",
    proxy: cfg.proxy ? redactProxyUrl(cfg.proxy) : "(system/default)",
    profileDir: cfg.profileDir,
    profileInitialized: profileHasData,
    queuedTasks: queued,
    inCooldown,
    cooldownUntil: inCooldown ? new Date(cooldownTs).toISOString() : null,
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
    if (a.inCooldown !== b.inCooldown) return a.inCooldown ? 1 : -1;
    if (a.inCooldown && b.inCooldown) {
      return String(a.cooldownUntil || "").localeCompare(String(b.cooldownUntil || ""));
    }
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
  const isDisclosurePage = /\/disclosure\b|\/legal\b|\/privacy\b|\/terms\b/i.test(url);

  if (!isDisclosurePage) {
    for (const marker of selectors.waitlist_markers) {
      if (bodyText.includes(marker)) {
        return { blocked: "waitlist", message: "Hit Muse regional waitlist. Switch your proxy (e.g. Clash Verge) to a US node." };
      }
    }
  }
  for (const marker of selectors.login_wall_markers) {
    if (bodyText.includes(marker)) {
      return { blocked: "login_required", message: `Session not signed in (${marker}). Run: node src/cli.mjs login <slot>` };
    }
  }
  return null;
}

/**
 * Detect and resolve Muse Sentinel approval cards (e.g. "允许muse2使用来自联系人的文件?" -> 允许一次 / 此任务内允许 / 拒绝)
 * so pending approval prompts never leave outgoing messages stuck at "未确认送达".
 * Requires BOTH an allow-type and deny-type button visible inside the main chat region to prevent false clicks.
 */
async function resolvePermissionPrompts(page, selectors, policy = "deny", maxPrompts = 3) {
  const permButtons = selectors.permission_buttons || {};
  const allowOnceSels = permButtons.allow_once || ["button:has-text('允许一次')", "button:has-text('Allow once')"];
  const allowTaskSels = permButtons.allow_task || ["button:has-text('此任务内允许')", "button:has-text('Allow for this task')"];
  const denySels = permButtons.deny || ["button:has-text('拒绝')", "button:has-text('Deny')", "button:has-text('Reject')"];

  const findMainChatButton = async (selList) => {
    const vw = await page.evaluate(() => window.innerWidth || 1280).catch(() => 1280);
    for (const sel of selList) {
      const locs = page.locator(sel);
      const count = await locs.count().catch(() => 0);
      for (let i = count - 1; i >= 0; i -= 1) {
        const loc = locs.nth(i);
        try {
          if (!(await loc.isVisible())) continue;
          const box = await loc.boundingBox();
          if (!box || box.width === 0 || box.height === 0) continue;
          if (box.x < 80 || box.x > vw * 0.68) continue;
          const text = (await loc.innerText().catch(() => "")).trim();
          return { locator: loc, selector: sel, text };
        } catch {
          // try next
        }
      }
    }
    return null;
  };

  const resolved = [];
  for (let round = 0; round < maxPrompts; round += 1) {
    const allowOnceBtn = await findMainChatButton(allowOnceSels);
    const allowTaskBtn = await findMainChatButton(allowTaskSels);
    const denyBtn = await findMainChatButton(denySels);

    // Must observe an actual approval card pair (allow + deny) to guarantee zero accidental clicks
    if (!denyBtn || (!allowOnceBtn && !allowTaskBtn)) {
      break;
    }

    const cardSnippet = await page
      .evaluate(() => {
        const body = document.body?.innerText || "";
        const m = body.match(/(允许[^\n?？]{1,60}[?？]|Allow[^\n?]{1,80}\?|wants to receive[^\n]{0,80})/i);
        return m ? m[0].trim() : "Muse Sentinel approval prompt";
      })
      .catch(() => "Muse Sentinel approval prompt");

    if (policy === "manual") {
      return { blockedManual: true, cardSnippet, resolved };
    }

    let chosen = denyBtn;
    let action = "deny";
    if (policy === "allow_task") {
      chosen = allowTaskBtn || allowOnceBtn || denyBtn;
      action = allowTaskBtn ? "allow_task" : allowOnceBtn ? "allow_once" : "deny";
    } else if (policy === "allow_once") {
      chosen = allowOnceBtn || allowTaskBtn || denyBtn;
      action = allowOnceBtn ? "allow_once" : allowTaskBtn ? "allow_task" : "deny";
    }

    await chosen.locator.scrollIntoViewIfNeeded().catch(() => {});
    await chosen.locator.click({ force: true });
    await page.waitForTimeout(1500);
    resolved.push({
      policy,
      action,
      buttonText: chosen.text || chosen.selector,
      prompt: cardSnippet,
      at: new Date().toISOString(),
    });
  }

  return { blockedManual: false, cardSnippet: null, resolved };
}

async function snapshotDomMedia(page) {
  return page.evaluate(() => {
    const vw = window.innerWidth || 1280;
    const isInMainChat = (el) => {
      const r = el.getBoundingClientRect();
      // Exclude left nav rail (x < 90) and right agent sidebar (x > 64% viewport)
      if (r.width === 0 || r.height === 0) return false;
      if (r.left < 90) return false;
      if (r.left > vw * 0.64) return false;
      return true;
    };
    const items = [];
    for (const v of document.querySelectorAll("video")) {
      if (!isInMainChat(v)) continue;
      const src = v.currentSrc || v.src || v.querySelector("source")?.src || "";
      const w = v.videoWidth || 0;
      const h = v.videoHeight || 0;
      const dur = Number.isFinite(v.duration) ? v.duration : 0;
      // Exclude small square mascot avatar loops (480x480, ~4.95s)
      if (w === 480 && h === 480) continue;
      if (src) items.push({ kind: "video", url: src, width: w, height: h, duration: dur });
    }
    for (const img of document.querySelectorAll("img")) {
      if (!isInMainChat(img)) continue;
      const src = img.currentSrc || img.src || "";
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      const r = img.getBoundingClientRect();
      const vw = window.innerWidth || 1280;
      const parentBtn = img.closest("button");
      const parentAria = parentBtn?.getAttribute("aria-label") || "";
      const isGeneratedBtn = /打开生成的图片|Open generated image/i.test(parentAria);
      if (src && (w >= 320 || h >= 320)) {
        items.push({
          kind: "image",
          url: src,
          width: w,
          height: h,
          leftRatio: Number((r.left / vw).toFixed(3)),
          isGeneratedBtn,
        });
      }
    }
    for (const a of document.querySelectorAll("a[download], a[href*='.mp4'], a[href*='.png'], a[href*='.jpg'], a[href*='.webp']")) {
      if (!isInMainChat(a)) continue;
      const href = a.href || "";
      if (href) {
        const kind = href.includes(".mp4") ? "video" : "image";
        items.push({ kind, url: href });
      }
    }
    return items;
  }).catch(() => []);
}

async function readLatestAssistantText(page, selectors, sentPromptSnippet = "") {
  for (const sel of selectors.assistant_message_blocks) {
    try {
      const locs = page.locator(sel);
      const count = await locs.count();
      if (count > 0) {
        const txt = (await locs.nth(count - 1).innerText()).trim();
        if (txt && (!sentPromptSnippet || !txt.includes(sentPromptSnippet))) return txt;
      }
    } catch {
      // try next
    }
  }
  // Fallback for Muse custom DOM bubbles inside the main chat column (excludes left rail & right sidebar)
  return page
    .evaluate((snippet) => {
      const vw = window.innerWidth || 1280;
      const candidates = [];
      for (const el of document.querySelectorAll("div, p, span")) {
        if (el.children.length > 3) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 24 || r.height < 14) continue;
        if (r.left < 90 || r.left > vw * 0.62) continue;
        if (r.bottom > (window.innerHeight || 900) - 70) continue; // exclude composer bar
        const txt = (el.innerText || "").trim();
        if (!txt || txt.length < 2) continue;
        if (snippet && txt.includes(snippet)) continue;
        if (
          /^(聊天|邀请|消息|今天|昨天|已连接|需要批准|正在预热|正在连接|正在生成|正在思考|未确认送达|允许一次|此任务内允许|拒绝|Allow once|Allow for this task|Deny|Reject|\d{1,2}:\d{2})$/i.test(
            txt
          )
        ) {
          continue;
        }
        candidates.push({ top: r.top, left: r.left, txt });
      }
      if (candidates.length === 0) return "";
      candidates.sort((a, b) => a.top - b.top);
      // Prefer left-aligned assistant bubbles near the bottom of the chat
      const leftAligned = candidates.filter((c) => c.left < vw * 0.35);
      const list = leftAligned.length > 0 ? leftAligned : candidates;
      return list[list.length - 1].txt;
    }, sentPromptSnippet)
    .catch(() => "");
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
    const safeUrl = await assertSafeRemoteMediaUrlAsync(url, { allowLocalhost: false });
    const res = await context.request.get(safeUrl, { timeout: 120000, maxRedirects: 4 });
    if (!res.ok()) {
      throw new Error(`HTTP ${res.status()} fetching ${safeUrl}`);
    }
    const finalUrl = res.url();
    if (finalUrl && finalUrl !== safeUrl) {
      await assertSafeRemoteMediaUrlAsync(finalUrl, { allowLocalhost: false });
    }
    const declaredLen = Number(res.headers()["content-length"] || 0);
    if (declaredLen > MAX_MEDIA_DOWNLOAD_BYTES) {
      throw new Error(`Remote media size (${declaredLen} bytes) exceeds ${MAX_MEDIA_DOWNLOAD_BYTES} byte safety cap.`);
    }
    contentType = res.headers()["content-type"] || "";
    buffer = await res.body();
    if (buffer.length > MAX_MEDIA_DOWNLOAD_BYTES) {
      throw new Error(`Downloaded media (${buffer.length} bytes) exceeds ${MAX_MEDIA_DOWNLOAD_BYTES} byte safety cap.`);
    }
  } else if (/^blob:/i.test(url)) {
    const result = await page.evaluate(
      async ({ targetUrl, maxBytes }) => {
        const res = await fetch(targetUrl, { credentials: "include" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        if (blob.size > maxBytes) {
          throw new Error(`Blob media size (${blob.size} bytes) exceeds ${maxBytes} byte safety cap.`);
        }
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
      },
      { targetUrl: url, maxBytes: MAX_MEDIA_DOWNLOAD_BYTES }
    );
    contentType = result.contentType;
    buffer = Buffer.from(result.base64, "base64");
  } else {
    throw new Error(`Blocked unsupported media URL scheme: ${String(url).slice(0, 64)}`);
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
 * Muse renders low-res thumbnails (~498x280) inline in the chat stream and loads the true full-resolution
 * asset (~2048x1152) only when the image lightbox is opened. Click the thumbnail, download the full-res
 * blob while the lightbox stays open (before revokeObjectURL), then close the lightbox.
 */
async function downloadImagePreferFullRes(context, page, item, outDir, prefix) {
  let targetUrl = item.url;
  let openedLightbox = false;

  if (item.kind === "image" && (item.width || 0) < 960) {
    try {
      // Dismiss floating desktop-app promo banner if visible so it never intercepts clicks
      const hasPromo = await page.locator("img[src*='hero-intro']").count().catch(() => 0);
      if (hasPromo > 0) {
        const promoClose = page.locator("button[aria-label='关闭'], button[aria-label='Close']").first();
        if (await promoClose.isVisible().catch(() => false)) {
          await promoClose.click({ force: true }).catch(() => {});
          await page.waitForTimeout(300);
        }
      }

      const preFullResUrls = new Set(
        await page
          .evaluate(() =>
            Array.from(document.querySelectorAll("img"))
              .filter((img) => (img.naturalWidth || 0) >= 960 || (img.naturalHeight || 0) >= 960)
              .map((img) => img.currentSrc || img.src)
              .filter(Boolean)
          )
          .catch(() => [])
      );

      const thumbIndex = await page
        .evaluate((u) => {
          const vw = window.innerWidth || 1280;
          const imgs = Array.from(document.querySelectorAll("img"));
          for (let i = imgs.length - 1; i >= 0; i -= 1) {
            const img = imgs[i];
            const src = img.currentSrc || img.src || "";
            if (src !== u) continue;
            const r = img.getBoundingClientRect();
            if (r.width > 0 && r.height > 0 && r.left >= 80 && r.left <= vw * 0.64) {
              return i;
            }
          }
          return -1;
        }, item.url)
        .catch(() => -1);

      if (thumbIndex >= 0) {
        const loc = page.locator("img").nth(thumbIndex);
        await loc.scrollIntoViewIfNeeded().catch(() => {});
        await page.waitForTimeout(250);
        await loc.click({ force: true });
        openedLightbox = true;

        const waitDeadline = Date.now() + 8000;
        while (Date.now() < waitDeadline) {
          const hiRes = await page
            .evaluate(
              ({ thumbUrl, prevUrls }) => {
                const prev = new Set(prevUrls);
                const candidates = Array.from(document.querySelectorAll("img"))
                  .map((img) => {
                    const r = img.getBoundingClientRect();
                    return {
                      src: img.currentSrc || img.src || "",
                      nw: img.naturalWidth || 0,
                      nh: img.naturalHeight || 0,
                      w: r.width || 0,
                      h: r.height || 0,
                    };
                  })
                  .filter(
                    (x) =>
                      x.src &&
                      x.src !== thumbUrl &&
                      !x.src.includes("hero-intro") &&
                      (x.nw >= 960 || x.nh >= 960) &&
                      x.w >= 300
                  )
                  .sort((a, b) => {
                    const aNew = prev.has(a.src) ? 0 : 1;
                    const bNew = prev.has(b.src) ? 0 : 1;
                    if (aNew !== bNew) return bNew - aNew;
                    return b.nw * b.nh - a.nw * a.nh;
                  });
                return candidates[0] || null;
              },
              { thumbUrl: item.url, prevUrls: Array.from(preFullResUrls) }
            )
            .catch(() => null);

          if (hiRes?.src) {
            targetUrl = hiRes.src;
            break;
          }
          await page.waitForTimeout(400);
        }
      }
    } catch {
      // Fall back to inline URL if lightbox upgrade fails
    }
  }

  try {
    return await downloadMediaFromContext(context, page, targetUrl, outDir, prefix, item.kind);
  } finally {
    if (openedLightbox) {
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(400);
      // Fallback close button if Escape did not dismiss the lightbox
      const closeBtn = page.locator("button[aria-label='关闭'], button[aria-label='Close']").first();
      if (await closeBtn.isVisible().catch(() => false)) {
        const box = await closeBtn.boundingBox().catch(() => null);
        if (box && box.x < 100 && box.y < 100) {
          await closeBtn.click({ force: true }).catch(() => {});
          await page.waitForTimeout(300);
        }
      }
    }
  }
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

async function waitForMuseConnected(page, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await page
      .evaluate(() => {
        const text = (document.body?.innerText || "").slice(0, 5000);
        if (/正在预热|Warming up|正在连接|Connecting\.\.\./i.test(text)) return "warming";
        if (/需要批准|Approval required|已连接|Connected/i.test(text)) return "ready";
        return "unknown";
      })
      .catch(() => "unknown");
    if (state === "ready") {
      await page.waitForTimeout(800);
      return state;
    }
    await page.waitForTimeout(1000);
  }
  return "timeout";
}

/**
 * Verify whether a slot has an active, non-waitlisted session without sending any prompt.
 * Also optionally auto-resolves pending Sentinel approval prompts according to slot permission policy.
 */
export async function checkSlotSession(slotId, { visible = false, resolvePermissions = true, permissionPolicy } = {}) {
  const slotCfg = getSlotConfig(slotId);
  const selectors = loadSelectorsConfig();
  const effectivePolicy = permissionPolicy || slotCfg.permissionPromptPolicy || "deny";
  return withSlotLock(slotId, slotCfg.profileDir, async () => {
    slotState.set(slotId, { busy: true, lastTaskAt: new Date().toISOString(), lastStatus: "checking", lastError: null });
    const context = await launchSlotContext(slotCfg, { visible });
    const screenshotPath = path.join(slotCfg.logsRoot, `${sanitizeFileSegment(slotId)}_check_${Date.now()}.png`);
    try {
      const page = context.pages()[0] || (await context.newPage());
      await page.goto(slotCfg.baseUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
      await waitForMuseConnected(page, 15000);
      const gate = await detectPageGate(page, selectors);
      let permissionCheck = { blockedManual: false, cardSnippet: null, resolved: [] };
      if (!gate && resolvePermissions) {
        permissionCheck = await resolvePermissionPrompts(page, selectors, effectivePolicy);
      }
      const composer = await findFirstVisible(page, selectors.composer_inputs, 4000);
      const stillNeedsApproval = await page
        .evaluate(() => /需要批准|Approval required/i.test((document.body?.innerText || "").slice(0, 4000)))
        .catch(() => false);
      await page.screenshot({ path: screenshotPath, fullPage: false }).catch(() => {});

      const ready = Boolean(composer && !gate && !permissionCheck.blockedManual && !stillNeedsApproval);
      slotState.set(slotId, {
        busy: false,
        lastTaskAt: new Date().toISOString(),
        lastStatus: ready
          ? "ready"
          : permissionCheck.blockedManual || stillNeedsApproval
            ? "approval_required"
            : gate?.blocked || "composer_not_found",
        lastError:
          gate?.message ||
          (permissionCheck.blockedManual || stillNeedsApproval
            ? `Pending Muse permission prompt requires approval (${permissionCheck.cardSnippet || "需要批准"})`
            : null),
      });
      return {
        slotId,
        email: slotCfg.email,
        ready,
        stillNeedsApproval,
        permissionPolicy: effectivePolicy,
        resolvedPermissionPrompts: permissionCheck.resolved,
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

const SAFE_ASCII_BASENAME_RE = /^[a-zA-Z0-9._-]+$/;

/**
 * Meta Muse rejects uploaded attachments whose filenames contain non-ASCII (e.g. CJK) characters with HTTP 400.
 * Stage any non-ASCII attachment under a temporary pure-ASCII alias while leaving original files untouched.
 */
export function prepareAsciiUploadPaths(absPaths = []) {
  let stageDir = null;
  const uploadPaths = absPaths.map((abs, idx) => {
    const base = path.basename(abs);
    if (SAFE_ASCII_BASENAME_RE.test(base)) {
      return abs;
    }
    if (!stageDir) {
      stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-upload-"));
    }
    const rawExt = path.extname(base).replace(/[^a-zA-Z0-9.]/g, "") || ".bin";
    const stem = path
      .basename(base, path.extname(base))
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 32) || "ref";
    const alias = path.join(stageDir, `att_${String(idx + 1).padStart(2, "0")}_${stem}${rawExt}`);
    try {
      fs.linkSync(abs, alias);
    } catch {
      fs.copyFileSync(abs, alias);
    }
    return alias;
  });
  return {
    uploadPaths,
    staged: Boolean(stageDir),
    cleanup: () => {
      if (stageDir) {
        fs.rmSync(stageDir, { recursive: true, force: true });
      }
    },
  };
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
  respectCooldown = true,
  project = null,
  mistakeTags = [],
  injectMistakes = true,
  maxMistakeRules = 6,
  injectHighlights = true,
  maxHighlightRecipes = 3,
  permissionPolicy,
  timeoutMs,
  visible = false,
}) {
  const slotCfg = getSlotConfig(slotId);
  const selectors = loadSelectorsConfig();
  const effectiveTimeout = timeoutMs || slotCfg.timeout_ms || 300000;
  const effectivePermissionPolicy = permissionPolicy || slotCfg.permissionPromptPolicy || "deny";
  const isVideoTask =
    expectMedia === "video" || (expectMedia === "any" && slotCfg.default_media_kind === "video");
  const absAttachments = attachments.map((p) => assertSafeAttachmentFile(p, { allowedKinds: ["image", "video"] }));

  const targetOutDir = outputDir
    ? path.resolve(outputDir)
    : path.join(slotCfg.logsRoot, "outputs", slotId);
  fs.mkdirSync(targetOutDir, { recursive: true });
  const safePrefix = sanitizeFileSegment(filePrefix || `${slotId}_${Date.now()}`, slotId);

  let appliedMistakeIds = [];
  let mistakeBlock = "";
  let appliedHighlightIds = [];
  let highlightBlock = "";
  const mediaKind = isVideoTask ? "video" : expectMedia === "image" ? "image" : slotCfg.default_media_kind || "any";
  if (injectMistakes && expectMedia !== "none") {
    const built = buildMuseMistakeBlock({
      prompt,
      mediaKind,
      project,
      tags: mistakeTags,
      maxRules: maxMistakeRules,
    });
    mistakeBlock = built.blockText;
    appliedMistakeIds = built.appliedIds;
  }
  if (injectHighlights && expectMedia !== "none") {
    const builtHl = buildMuseHighlightBlock({
      prompt,
      mediaKind,
      project,
      tags: mistakeTags,
      maxRecipes: maxHighlightRecipes,
    });
    highlightBlock = builtHl.blockText;
    appliedHighlightIds = builtHl.appliedIds;
  }

  const promptParts = [];
  if (useSystemPrefix && slotCfg.system_prefix) promptParts.push(slotCfg.system_prefix);
  if (mistakeBlock) promptParts.push(mistakeBlock);
  if (highlightBlock) promptParts.push(highlightBlock);
  promptParts.push(prompt);
  const fullPrompt = promptParts.join("\n\n");

  return withDispatchGate({ slotId, isVideoTask, respectCooldown }, async ({ waitedCooldownMs, serialMode }) =>
    withSlotLock(
      slotId,
      slotCfg.profileDir,
      async () => {
        const startedAt = Date.now();
        slotState.set(slotId, { busy: true, lastTaskAt: new Date().toISOString(), lastStatus: "running", lastError: null });

    const context = await launchSlotContext(slotCfg, { visible });
    const screenshotPath = path.join(slotCfg.logsRoot, `${safePrefix}_${Date.now()}_final.png`);
    const capturedResponses = [];
    const asciiUpload = prepareAsciiUploadPaths(absAttachments);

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
          const isVideo = (ct.startsWith("video/") || url.toLowerCase().includes(".mp4")) && (cl === 0 || cl >= 500000);
          const isLargeImage = ct.startsWith("image/") && (cl === 0 || cl >= 45000);
          if (!isVideo && !isLargeImage) return;
          if (/favicon|logo|avatar|icon|sprite|mascot|idle|character_avatar/i.test(url)) return;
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
      await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
      await waitForMuseConnected(page, 15000);

      const gate = await detectPageGate(page, selectors);
      if (gate) {
        await page.screenshot({ path: screenshotPath }).catch(() => {});
        throw new Error(`[${slotId}] ${gate.message} (screenshot: ${screenshotPath})`);
      }

      const resolvedPermissionPrompts = [];
      const prePerm = await resolvePermissionPrompts(page, selectors, effectivePermissionPolicy);
      resolvedPermissionPrompts.push(...prePerm.resolved);
      if (prePerm.blockedManual) {
        await page.screenshot({ path: screenshotPath }).catch(() => {});
        throw new Error(
          `[${slotId}] Blocked by Muse Sentinel permission prompt ("${prePerm.cardSnippet}") under manual policy. Screenshot: ${screenshotPath}`
        );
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

      // Upload attachments FIRST (with ASCII-safe filenames), then snapshot baseline media so uploaded reference previews are never mistaken for AI outputs.
      if (asciiUpload.uploadPaths.length > 0) {
        let uploaded = false;
        for (const sel of selectors.file_inputs) {
          const input = page.locator(sel).first();
          if ((await input.count()) > 0) {
            await input.setInputFiles(asciiUpload.uploadPaths);
            uploaded = true;
            break;
          }
        }
        if (!uploaded) {
          const attachBtn = await findFirstVisible(page, selectors.attach_buttons, 4000);
          if (!attachBtn) {
            await page.screenshot({ path: screenshotPath }).catch(() => {});
            throw new Error(`[${slotId}] Could not locate file input or attach button for ${asciiUpload.uploadPaths.length} attachment(s).`);
          }
          const [chooser] = await Promise.all([
            page.waitForEvent("filechooser", { timeout: 10000 }),
            attachBtn.locator.click(),
          ]);
          await chooser.setFiles(asciiUpload.uploadPaths);
        }
        await page.waitForTimeout(2500);
      }

      // Baseline taken AFTER attachment preview upload settles and right BEFORE sending the prompt
      const baselineMediaUrls = new Set((await snapshotDomMedia(page)).map((m) => m.url));
      const baselineDurationBadgeCount = await page.locator("text=/^0:\\d{2}$/").count().catch(() => 0);
      const baselineResponseCount = capturedResponses.length;
      const sentPromptSnippet = fullPrompt.trim().slice(0, 36);
      const rawPromptSnippet = String(prompt || "").trim().slice(0, 36);
      const promptSnippets = Array.from(new Set([rawPromptSnippet, sentPromptSnippet].filter(Boolean)));
      const baselineAssistantText = await readLatestAssistantText(page, selectors, sentPromptSnippet);
      const baselineBodyLen = await page.evaluate(() => (document.body?.innerText || "").length).catch(() => 0);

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
      let serviceBusy = false;
      let quotaExceeded = false;
      let lastHydrateClickAt = 0;

      await page.waitForTimeout(4500);

      // Exclude user-sent attachment preview images (including 3+ multi-column grids) that appear immediately after sending.
      // AI never finishes generating a new image within 4.5s, so any non-generated-button image right after send is an upload preview.
      if (asciiUpload.uploadPaths.length > 0) {
        const postSendMedia = await snapshotDomMedia(page);
        for (const m of postSendMedia) {
          if (m.kind === "image" && !m.isGeneratedBtn) {
            baselineMediaUrls.add(m.url);
          }
        }
      }

      const filterNewDomMedia = (items) =>
        items.filter((m) => {
          if (baselineMediaUrls.has(m.url)) return false;
          // Ignore outgoing user bubble attachment images (especially 3+ image grids where left column may sit <= 0.38)
          if (m.kind === "image" && asciiUpload.uploadPaths.length > 0 && !m.isGeneratedBtn) {
            if (m.leftRatio === undefined || m.leftRatio > 0.22) return false;
          }
          return true;
        });

      while (Date.now() < deadline) {
        // Auto-resolve any Sentinel permission prompt that pops up mid-task
        const midPerm = await resolvePermissionPrompts(page, selectors, effectivePermissionPolicy, 2);
        if (midPerm.resolved.length > 0) {
          resolvedPermissionPrompts.push(...midPerm.resolved);
          await page.waitForTimeout(1500);
          continue;
        }
        if (midPerm.blockedManual) {
          await page.screenshot({ path: screenshotPath }).catch(() => {});
          throw new Error(
            `[${slotId}] Mid-task Muse permission prompt ("${midPerm.cardSnippet}") requires manual approval. Screenshot: ${screenshotPath}`
          );
        }

        const generating = await isStillGenerating(page, selectors);
        // Fast-fail if Muse explicitly replies AFTER our sent prompt that video/image service is busy, quota exhausted, or message delivery is stuck
        if (!generating) {
          const tailText = await page
            .evaluate(
              ({ snippets, prevLen }) => {
                const vw = window.innerWidth || 1280;
                const nodes = Array.from(document.querySelectorAll("div, p, span, article"));
                let promptNode = null;
                for (let i = nodes.length - 1; i >= 0; i -= 1) {
                  const el = nodes[i];
                  if (el.children.length > 4) continue;
                  const txt = el.innerText || "";
                  if (snippets.some((sn) => txt.includes(sn))) {
                    promptNode = el;
                    break;
                  }
                }
                if (promptNode) {
                  const afterParts = [];
                  for (const el of nodes) {
                    if (el.children.length > 3) continue;
                    const r = el.getBoundingClientRect();
                    if (r.width === 0 || r.height === 0 || r.left < 80 || r.left > vw * 0.64) continue;
                    if (promptNode.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) {
                      const t = (el.innerText || "").trim();
                      if (t) afterParts.push(t);
                    }
                  }
                  return afterParts.join("\n").slice(0, 4000);
                }
                const full = document.body?.innerText || "";
                return full.length > prevLen ? full.slice(prevLen) : "";
              },
              { snippets: promptSnippets, prevLen: baselineBodyLen }
            )
            .catch(() => "");
          const deliveryStuck = /未确认送达|Message not delivered/i.test(tailText);
          const hitQuota =
            expectMedia !== "none" &&
            /(已达到每周视频生成数量上限|本周视频额度已经用完|本小时视频额度用完|weekly video.*limit|quota used up|quota reset)/i.test(tailText);
          const mediaBusy =
            expectMedia !== "none" &&
            /(视频|图像|图片|生成)(服务|模型).*繁忙|没生成出来|没能出图|Failed to generate (video|image)|service busy|try again in a few minutes/i.test(tailText);
          if (deliveryStuck || hitQuota || mediaBusy) {
            const existingNewMedia = filterNewDomMedia(await snapshotDomMedia(page));
            const hasPostPromptBadge = await page
              .evaluate((snippets) => {
                const vw = window.innerWidth || 1280;
                const nodes = Array.from(document.querySelectorAll("div, p, span, button"));
                let promptNode = null;
                for (let i = nodes.length - 1; i >= 0; i -= 1) {
                  const el = nodes[i];
                  if (el.children.length > 4) continue;
                  const txt = el.innerText || "";
                  if (snippets.some((sn) => txt.includes(sn))) {
                    promptNode = el;
                    break;
                  }
                }
                if (!promptNode) return false;
                for (const el of nodes) {
                  const aria = el.getAttribute("aria-label") || "";
                  const isVid = /打开生成的视频|Open generated video|Play video/i.test(aria) || /^0:\d{2}$/.test((el.innerText || "").trim());
                  if (!isVid) continue;
                  const r = el.getBoundingClientRect();
                  if (r.width === 0 || r.height === 0 || r.left < 80 || r.left > vw * 0.64) continue;
                  if (promptNode.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) return true;
                }
                return false;
              }, promptSnippets)
              .catch(() => false);
            if (existingNewMedia.length === 0 && !hasPostPromptBadge) {
              serviceBusy = true;
              if (hitQuota) quotaExceeded = true;
              break;
            }
          }
        }
        // When expecting video, locate any video card rendered AFTER our sent prompt bubble (immune to virtual-list recycling),
        // scroll it into view, and click it (rate-limited to avoid toggling an already-opening lightbox) so Muse hydrates <video blob:...>.
        if (expectMedia === "video" || expectMedia === "any") {
          const existingNewVids = (await snapshotDomMedia(page)).filter(
            (m) => m.kind === "video" && !baselineMediaUrls.has(m.url)
          );
          const lightboxAlreadyOpen = await page
            .evaluate(() => {
              const closeBtn = document.querySelector("button[aria-label='关闭'], button[aria-label='Close']");
              if (!closeBtn) return false;
              const r = closeBtn.getBoundingClientRect();
              return r.width > 0 && r.height > 0 && r.left < 100 && r.top < 100;
            })
            .catch(() => false);
          const canClickHydrate = Date.now() - lastHydrateClickAt >= 12000 && !lightboxAlreadyOpen;
          if (existingNewVids.length === 0 && canClickHydrate) {
            const postPromptVideoBtn = await page
              .evaluate((snippets) => {
                const vw = window.innerWidth || 1280;
                const nodes = Array.from(document.querySelectorAll("div, p, span, button"));
                let promptNode = null;
                for (let i = nodes.length - 1; i >= 0; i -= 1) {
                  const el = nodes[i];
                  if (el.children.length > 4) continue;
                  const txt = el.innerText || "";
                  if (snippets.some((sn) => txt.includes(sn))) {
                    promptNode = el;
                    break;
                  }
                }
                if (!promptNode) return null;
                let lastTarget = null;
                for (const el of document.querySelectorAll("button, div, span")) {
                  const aria = el.getAttribute("aria-label") || "";
                  const txt = (el.innerText || "").trim();
                  const isVidBtn =
                    /打开生成的视频|Open generated video|Play video/i.test(aria) ||
                    /^0:\d{2}$/.test(txt);
                  if (!isVidBtn) continue;
                  const r = el.getBoundingClientRect();
                  if (r.width === 0 || r.height === 0 || r.left < 80 || r.left > vw * 0.64) continue;
                  if (promptNode.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) {
                    lastTarget = el;
                  }
                }
                if (!lastTarget) return null;
                lastTarget.scrollIntoView({ block: "center", inline: "nearest" });
                const r2 = lastTarget.getBoundingClientRect();
                if (r2.width === 0 || r2.height === 0) return null;
                return { x: r2.left + r2.width / 2, y: r2.top + r2.height / 2 };
              }, promptSnippets)
              .catch(() => null);

            const curBadges = page.locator("text=/^0:\\d{2}$/");
            const badgeCount = await curBadges.count().catch(() => 0);

            if (postPromptVideoBtn) {
              await page.mouse.click(postPromptVideoBtn.x, postPromptVideoBtn.y).catch(() => {});
              lastHydrateClickAt = Date.now();
              await page.waitForTimeout(2500);
            } else if (badgeCount > baselineDurationBadgeCount) {
              await curBadges.last().scrollIntoViewIfNeeded().catch(() => {});
              await curBadges.last().click({ force: true }).catch(() => {});
              lastHydrateClickAt = Date.now();
              await page.waitForTimeout(2500);
            }
          }
        }
        const domMedia = filterNewDomMedia(await snapshotDomMedia(page));
        // Only trust network responses for large videos (>=500KB) or non-UI images when DOM also hasn't missed them
        const netMedia = capturedResponses
          .slice(baselineResponseCount)
          .filter((m) => (m.kind === "video" ? m.contentLength === 0 || m.contentLength >= 500000 : false));

        const combinedMap = new Map();
        for (const item of [...domMedia, ...netMedia]) {
          if (!combinedMap.has(item.url)) {
            combinedMap.set(item.url, item);
          }
        }
        discoveredMedia = Array.from(combinedMap.values());

        const currentText = await readLatestAssistantText(page, selectors, sentPromptSnippet);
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
        expectMedia === "none"
          ? []
          : expectMedia === "video"
            ? discoveredMedia.filter((m) => m.kind === "video")
            : expectMedia === "image"
              ? discoveredMedia.filter((m) => m.kind === "image")
              : discoveredMedia;

      let idx = 1;
      for (const item of prioritized) {
        try {
          const prefix = `${safePrefix}_${String(idx).padStart(2, "0")}`;
          const saved =
            item.kind === "image"
              ? await downloadImagePreferFullRes(context, page, item, targetOutDir, prefix)
              : await downloadMediaFromContext(context, page, item.url, targetOutDir, prefix, item.kind);
          const minBytes = saved.kind === "video" ? 450000 : 12000;
          if (saved.bytes >= minBytes) {
            savedFiles.push(saved);
            idx += 1;
          } else {
            fs.unlinkSync(saved.path);
          }
        } catch (dlErr) {
          downloadWarnings.push({ url: item.url.startsWith("blob:") ? "blob:" : item.url, error: dlErr.message });
        }
      }

      const timedOut = !completedNormally && !serviceBusy && Date.now() >= deadline;
      const elapsedSec = Number(((Date.now() - startedAt) / 1000).toFixed(1));
      slotState.set(slotId, {
        busy: false,
        lastTaskAt: new Date().toISOString(),
        lastStatus: serviceBusy ? "service_busy" : timedOut ? "timeout" : "ok",
        lastError: serviceBusy
          ? "Upstream Muse media service reported busy; retry later or switch slot."
          : timedOut
            ? `Timed out after ${effectiveTimeout}ms waiting for expected media (${expectMedia})`
            : null,
      });

      return {
        slotId,
        email: slotCfg.email,
        role: slotCfg.role,
        isVideoTask,
        serialMode,
        waitedCooldownMs,
        appliedMistakeIds,
        appliedHighlightIds,
        resolvedPermissionPrompts,
        serviceBusy,
        quotaExceeded,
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
      asciiUpload.cleanup();
      await context.close().catch(() => {});
    }
      },
      { trackPending: false }
    )
  );
}

/**
 * Push unsynced mistake-book rules directly into a Muse slot's persistent chat memory (text-only, no media generation).
 */
export async function syncMistakesToMuseSlot({
  slotId,
  project = null,
  forceAll = false,
  visible = false,
  timeoutMs = 120000,
}) {
  const slotCfg = getSlotConfig(slotId);
  const mediaFilter = slotCfg.default_media_kind === "image" || slotCfg.default_media_kind === "video"
    ? slotCfg.default_media_kind
    : null;
  const allEntries = listMistakes({ project, includeGlobal: true, mediaKind: mediaFilter, activeOnly: true });
  const pending = forceAll
    ? allEntries
    : allEntries.filter((e) => !e.synced_slots || !e.synced_slots[slotId]);

  if (pending.length === 0) {
    return {
      slotId,
      syncedCount: 0,
      alreadyUpToDate: true,
      syncedIds: [],
    };
  }

  const syncToken = `sync_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const memoryPrompt = buildMuseMemorySyncPrompt(pending, { ackToken: syncToken });
  const res = await dispatchToSlot({
    slotId,
    prompt: memoryPrompt,
    expectMedia: "none",
    newChat: true,
    useSystemPrefix: false,
    injectMistakes: false,
    injectHighlights: false,
    respectCooldown: true,
    visible,
    timeoutMs,
  });

  const ids = pending.map((e) => e.id);
  const ackConfirmed =
    !res.timedOut &&
    !res.serviceBusy &&
    Boolean(res.assistantText && (res.assistantText.includes(syncToken) || /\bACK\b|rules stored|已记住|已保存|收到/i.test(res.assistantText)));
  if (ackConfirmed) {
    markMistakesSyncedForSlot(slotId, ids, { project });
  }

  return {
    slotId,
    syncedCount: ackConfirmed ? ids.length : 0,
    syncedIds: ackConfirmed ? ids : [],
    ackConfirmed,
    alreadyUpToDate: false,
    assistantText: res.assistantText,
    timedOut: res.timedOut,
    screenshotPath: res.screenshotPath,
  };
}
