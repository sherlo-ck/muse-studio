import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const STUDIO_ROOT = path.resolve(__dirname, "..");
export const ACCOUNTS_CONFIG_PATH = path.join(STUDIO_ROOT, "config", "accounts.json");
export const SELECTORS_CONFIG_PATH = path.join(STUDIO_ROOT, "config", "selectors.json");

const SLOT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const RESERVED_KEYS = new Set(["__proto__", "prototype", "constructor", "toString", "valueOf"]);
const ALLOWED_PROXY_RE = /^(https?|socks5h?):\/\/[^\s]+$/i;
const ALLOWED_PERMISSION_POLICIES = new Set(["deny", "allow_once", "allow_task", "manual"]);

export function normalizePermissionPolicy(policy, fallback = "deny") {
  const val = String(policy || "").trim().toLowerCase();
  return ALLOWED_PERMISSION_POLICIES.has(val) ? val : fallback;
}

export function assertValidSlotId(slotId) {
  if (typeof slotId !== "string" || !SLOT_ID_RE.test(slotId) || RESERVED_KEYS.has(slotId)) {
    throw new Error(`Invalid slotId "${slotId}". Use 1-64 characters of letters, numbers, underscores, or hyphens.`);
  }
}

export function assertValidProxy(proxy) {
  if (!proxy) return "";
  const trimmed = String(proxy).trim();
  if (!trimmed) return "";
  if (!ALLOWED_PROXY_RE.test(trimmed)) {
    throw new Error(`Invalid proxy URL "${trimmed}". Allowed schemes: http://, https://, socks5://, socks5h://`);
  }
  return trimmed;
}

export function sanitizeFileSegment(raw, fallback = "asset") {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return `${fallback}_${Date.now()}`;
  }
  return cleaned;
}

/**
 * Atomic JSON write using temp file + rename to prevent half-written/corrupted state files.
 */
export function writeJsonAtomic(filePath, data, { mode } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  const opts = mode ? { encoding: "utf8", mode } : { encoding: "utf8" };
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, opts);
  if (mode) {
    try {
      fs.chmodSync(tmpPath, mode);
    } catch {
      // ignore chmod errors on non-POSIX filesystems
    }
  }
  fs.renameSync(tmpPath, filePath);
}

export function resolveBinary(name) {
  const home = os.homedir();
  for (const dir of [
    path.join(home, ".muse-studio", "venvs", "voxcpm", "bin"),
    path.join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
  ]) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return name;
}

function hasOwn(obj, key) {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
}

export function expandHome(targetPath) {
  if (!targetPath) return targetPath;
  if (targetPath === "~") return os.homedir();
  if (targetPath.startsWith("~/")) {
    return path.join(os.homedir(), targetPath.slice(2));
  }
  return path.resolve(targetPath);
}

export const DEFAULT_CONCURRENCY = {
  global_serial: true,
  video_serial: true,
  min_task_gap_ms: 5000,
  min_video_gap_ms: 20000,
  busy_cooldown_ms: 60000,
};

export function normalizeConcurrencyConfig(rawConcurrency = {}) {
  const toNonNegInt = (val, fallback) => {
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : fallback;
  };
  return {
    global_serial:
      rawConcurrency.global_serial === undefined ? DEFAULT_CONCURRENCY.global_serial : Boolean(rawConcurrency.global_serial),
    video_serial:
      rawConcurrency.video_serial === undefined ? DEFAULT_CONCURRENCY.video_serial : Boolean(rawConcurrency.video_serial),
    min_task_gap_ms: toNonNegInt(rawConcurrency.min_task_gap_ms, DEFAULT_CONCURRENCY.min_task_gap_ms),
    min_video_gap_ms: toNonNegInt(rawConcurrency.min_video_gap_ms, DEFAULT_CONCURRENCY.min_video_gap_ms),
    busy_cooldown_ms: toNonNegInt(rawConcurrency.busy_cooldown_ms, DEFAULT_CONCURRENCY.busy_cooldown_ms),
  };
}

export function loadAccountsConfig() {
  const raw = JSON.parse(fs.readFileSync(ACCOUNTS_CONFIG_PATH, "utf8"));
  const projectsRoot = expandHome(process.env.MUSE_STUDIO_PROJECTS_ROOT || raw.projects_root || "~/.muse-studio/projects");
  const profilesRoot = expandHome(process.env.MUSE_STUDIO_PROFILES_ROOT || raw.profiles_root || "~/.muse-studio/profiles");
  const logsRoot = expandHome(process.env.MUSE_STUDIO_LOGS_ROOT || raw.logs_root || "~/.muse-studio/logs");

  fs.mkdirSync(projectsRoot, { recursive: true });
  fs.mkdirSync(profilesRoot, { recursive: true, mode: 0o700 });
  fs.mkdirSync(logsRoot, { recursive: true });

  return {
    ...raw,
    concurrency: normalizeConcurrencyConfig(raw.concurrency),
    projectsRoot,
    profilesRoot,
    logsRoot,
  };
}

export function getConcurrencyConfig() {
  return loadAccountsConfig().concurrency;
}

export function updateConcurrencyConfig(patch) {
  const raw = JSON.parse(fs.readFileSync(ACCOUNTS_CONFIG_PATH, "utf8"));
  raw.concurrency = normalizeConcurrencyConfig({ ...(raw.concurrency || {}), ...(patch || {}) });
  writeJsonAtomic(ACCOUNTS_CONFIG_PATH, raw, { mode: 0o600 });
  return raw.concurrency;
}

export function loadSelectorsConfig() {
  return JSON.parse(fs.readFileSync(SELECTORS_CONFIG_PATH, "utf8"));
}

export function listSlotIds() {
  const raw = JSON.parse(fs.readFileSync(ACCOUNTS_CONFIG_PATH, "utf8"));
  return Object.keys(raw.slots || {});
}

export function getSlotConfig(slotId) {
  assertValidSlotId(slotId);
  const cfg = loadAccountsConfig();
  if (!hasOwn(cfg.slots, slotId)) {
    const valid = Object.keys(cfg.slots || {}).join(", ");
    throw new Error(`Unknown slot "${slotId}". Valid slots: ${valid}`);
  }
  const slot = cfg.slots[slotId];
  const profileDir = path.join(cfg.profilesRoot, slotId);
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const envProxy = process.env[`MUSE_${slotId.toUpperCase()}_PROXY`] || process.env.MUSE_PROXY || "";
  const effectiveProxy = assertValidProxy(slot.proxy || envProxy || cfg.default_proxy || "");
  return {
    slotId,
    ...slot,
    baseUrl: cfg.base_url,
    chromeChannel: cfg.chrome_channel || "chrome",
    defaultHeadless: process.env.MUSE_VISIBLE === "1" ? false : Boolean(cfg.default_headless),
    permissionPromptPolicy: normalizePermissionPolicy(slot.permission_prompt_policy || cfg.permission_prompt_policy, "deny"),
    profileDir,
    proxy: effectiveProxy,
    logsRoot: cfg.logsRoot,
    projectsRoot: cfg.projectsRoot,
  };
}

export function updateSlotConfig(slotId, patch) {
  assertValidSlotId(slotId);
  const raw = JSON.parse(fs.readFileSync(ACCOUNTS_CONFIG_PATH, "utf8"));
  if (!hasOwn(raw.slots, slotId)) {
    throw new Error(`Unknown slot "${slotId}"`);
  }
  const safePatch = { ...patch };
  if (safePatch.proxy !== undefined) {
    safePatch.proxy = assertValidProxy(safePatch.proxy);
  }
  if (safePatch.permission_prompt_policy !== undefined) {
    safePatch.permission_prompt_policy = normalizePermissionPolicy(safePatch.permission_prompt_policy, "deny");
  }
  raw.slots[slotId] = { ...raw.slots[slotId], ...safePatch };
  writeJsonAtomic(ACCOUNTS_CONFIG_PATH, raw, { mode: 0o600 });
  return getSlotConfig(slotId);
}

export function addSlotConfig(slotId, slotData) {
  assertValidSlotId(slotId);
  const raw = JSON.parse(fs.readFileSync(ACCOUNTS_CONFIG_PATH, "utf8"));
  if (!raw.slots) raw.slots = {};
  if (hasOwn(raw.slots, slotId)) {
    throw new Error(`Slot "${slotId}" already exists. Use studio_configure_slot to update it.`);
  }
  raw.slots[slotId] = {
    label: slotData.label || slotId,
    email: slotData.email || "",
    role: slotData.role || "general",
    proxy: assertValidProxy(slotData.proxy || ""),
    timeout_ms: slotData.timeout_ms || 300000,
    default_media_kind: slotData.default_media_kind || "any",
    system_prefix: slotData.system_prefix || "",
  };
  writeJsonAtomic(ACCOUNTS_CONFIG_PATH, raw, { mode: 0o600 });
  return getSlotConfig(slotId);
}

export function removeSlotConfig(slotId) {
  assertValidSlotId(slotId);
  const raw = JSON.parse(fs.readFileSync(ACCOUNTS_CONFIG_PATH, "utf8"));
  if (!hasOwn(raw.slots, slotId)) {
    throw new Error(`Unknown slot "${slotId}"`);
  }
  const removed = raw.slots[slotId];
  delete raw.slots[slotId];
  writeJsonAtomic(ACCOUNTS_CONFIG_PATH, raw, { mode: 0o600 });
  return { removedSlotId: slotId, removed, remainingSlots: Object.keys(raw.slots) };
}

export function findSlotsByRole(role) {
  const cfg = loadAccountsConfig();
  return Object.entries(cfg.slots || {})
    .filter(([, s]) => s.role === role)
    .map(([id]) => id);
}

export function findPrimarySlotForRole(role, fallbackSlot = null) {
  const matches = findSlotsByRole(role);
  if (matches.length > 0) return matches[0];
  if (fallbackSlot) {
    const cfg = loadAccountsConfig();
    if (hasOwn(cfg.slots, fallbackSlot)) return fallbackSlot;
  }
  const all = listSlotIds();
  if (all.length === 0) {
    throw new Error("No Muse slots configured in config/accounts.json.");
  }
  return all[0];
}
