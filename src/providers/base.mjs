export const SUPPORTED_PROVIDERS = new Set([
  "muse-web",
  "seedance-api",
  "kling-api",
  "http-video-api",
]);

export const DEFAULT_PROVIDER_CAPABILITIES = {
  "muse-web": ["dialogue_native", "character_consistency", "free_quota"],
  "seedance-api": ["high_motion", "2d_3d_hybrid", "diegetic_text", "first_last_frame"],
  "kling-api": ["action_fight", "first_last_frame", "camera_control"],
  "http-video-api": ["custom_api"],
};

function isPrivateOrMetadataHost(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0" || host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true; // AWS/GCP/Alibaba cloud metadata & link-local
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  }
  if (host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("::ffff:127.") || host.startsWith("::ffff:169.254.") || host.startsWith("::ffff:10.") || host.startsWith("::ffff:192.168.")) {
    return true;
  }
  return false;
}

function isExplicitLocalhost(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

export function assertValidApiBaseUrl(url, fallback = "") {
  const val = String(url || fallback || "").trim();
  if (!val) return "";
  let parsed;
  try {
    parsed = new URL(val);
  } catch {
    throw new Error(`Invalid provider api_base_url "${val}". Must be a valid https:// URL (or http://localhost / http://127.0.0.1).`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid provider api_base_url "${val}": embedded credentials are not allowed.`);
  }
  if (parsed.protocol === "http:") {
    if (!isExplicitLocalhost(parsed.hostname)) {
      throw new Error(`Invalid provider api_base_url "${val}". Plain http:// is only allowed for localhost / 127.0.0.1.`);
    }
  } else if (parsed.protocol === "https:") {
    if (isPrivateOrMetadataHost(parsed.hostname) && !isExplicitLocalhost(parsed.hostname)) {
      throw new Error(`Invalid provider api_base_url "${val}". Private network and cloud metadata endpoints are blocked.`);
    }
  } else {
    throw new Error(`Invalid provider api_base_url "${val}". Must use https:// (or http://localhost / http://127.0.0.1 for local gateways).`);
  }
  return val.replace(/\/+$/, "");
}

/**
 * Strict SSRF guard for remote media URLs returned by third-party video APIs:
 * allows https:// public hosts only (or explicit localhost only if caller opts in for local gateways).
 */
export function assertSafeRemoteMediaUrl(url, { allowLocalhost = false } = {}) {
  const val = String(url || "").trim();
  let parsed;
  try {
    parsed = new URL(val);
  } catch {
    throw new Error(`Invalid remote media URL: "${val}"`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Unsafe remote media URL with embedded credentials: "${val}"`);
  }
  if (parsed.protocol === "http:") {
    if (!allowLocalhost || !isExplicitLocalhost(parsed.hostname)) {
      throw new Error(`Blocked insecure remote media URL "${val}": only https:// is permitted.`);
    }
    return parsed.href;
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Blocked remote media URL protocol "${parsed.protocol}"`);
  }
  if (isPrivateOrMetadataHost(parsed.hostname)) {
    if (!allowLocalhost || !isExplicitLocalhost(parsed.hostname)) {
      throw new Error(`Blocked SSRF target in remote media URL: "${parsed.hostname}"`);
    }
  }
  return parsed.href;
}

export function normalizeProviderId(raw, fallback = "muse-web") {
  const v = String(raw || "").trim().toLowerCase();
  if (!v) return fallback;
  if (!SUPPORTED_PROVIDERS.has(v)) {
    throw new Error(`Unsupported provider "${raw}". Allowed: ${Array.from(SUPPORTED_PROVIDERS).join(", ")}`);
  }
  return v;
}

export function normalizeCapabilities(raw, provider = "muse-web") {
  if (Array.isArray(raw) && raw.length > 0) {
    return Array.from(new Set(raw.map((c) => String(c || "").trim().toLowerCase()).filter(Boolean)));
  }
  return [...(DEFAULT_PROVIDER_CAPABILITIES[provider] || [])];
}

export function normalizeProviderResult({
  slotId,
  provider,
  elapsedSec = 0,
  savedFiles = [],
  serviceBusy = false,
  quotaExceeded = false,
  timedOut = false,
  assistantText = "",
  appliedMistakeIds = [],
  resolvedPermissionPrompts = [],
  waitedCooldownMs = 0,
  screenshotPath = null,
  rawMeta = null,
}) {
  return {
    slotId,
    provider,
    elapsedSec: Number(Number(elapsedSec || 0).toFixed(1)),
    savedFiles: Array.isArray(savedFiles) ? savedFiles : [],
    serviceBusy: Boolean(serviceBusy),
    quotaExceeded: Boolean(quotaExceeded),
    timedOut: Boolean(timedOut),
    assistantText: String(assistantText || ""),
    appliedMistakeIds: Array.isArray(appliedMistakeIds) ? appliedMistakeIds : [],
    resolvedPermissionPrompts: Array.isArray(resolvedPermissionPrompts) ? resolvedPermissionPrompts : [],
    waitedCooldownMs: Number(waitedCooldownMs || 0),
    screenshotPath,
    rawMeta,
  };
}
