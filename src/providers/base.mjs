import dns from "node:dns/promises";
import net from "node:net";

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

function isPrivateIpv4Octets(a, b) {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // Cloud metadata & link-local
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function extractIpv4FromMappedIpv6(host) {
  // Dotted form: ::ffff:127.0.0.1
  const dotted = host.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i);
  if (dotted) {
    return [Number(dotted[1]), Number(dotted[2]), Number(dotted[3]), Number(dotted[4])];
  }
  // WHATWG URL normalized hex form: ::ffff:7f00:1 or ::ffff:a9fe:a9fe
  const hex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  }
  // Expanded leading-zero form: 0:0:0:0:0:ffff:...
  const expanded = host.match(/^(?:0{1,4}:){5}ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (expanded) {
    const hi = parseInt(expanded[1], 16);
    const lo = parseInt(expanded[2], 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  }
  return null;
}

export function isPrivateIpAddress(ip) {
  const clean = String(ip || "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (!clean) return true;

  const ipVer = net.isIP(clean);
  if (ipVer === 4) {
    const parts = clean.split(".").map(Number);
    return isPrivateIpv4Octets(parts[0], parts[1]);
  }
  if (ipVer === 6) {
    if (clean === "::" || clean === "::1" || /^0+(?::0+){7}$/.test(clean) || /^0+(?::0+){6}:0*1$/.test(clean)) {
      return true;
    }
    const mappedV4 = extractIpv4FromMappedIpv6(clean);
    if (mappedV4) {
      return isPrivateIpv4Octets(mappedV4[0], mappedV4[1]);
    }
    // IPv6 link-local fe80::/10 (fe80..febf), unique local fc00::/7 (fc..fd), multicast ff00::/8
    const firstHextet = clean.split(":")[0] || "";
    if (/^fe[89ab][0-9a-f]?$/i.test(firstHextet) || /^f[cd][0-9a-f]{0,2}$/i.test(firstHextet) || /^ff[0-9a-f]{0,2}$/i.test(firstHextet)) {
      return true;
    }
    // NAT64 well-known prefix 64:ff9b::/96 wrapping IPv4
    if (clean.startsWith("64:ff9b:")) {
      return true;
    }
    return false;
  }
  return false;
}

export function isPrivateOrMetadataHost(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "0.0.0.0" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    return true;
  }
  if (net.isIP(host)) {
    return isPrivateIpAddress(host);
  }
  // Catch dotted IPv4 / non-canonical mapped IPv6 strings even if not parsed by net.isIP
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    return isPrivateIpv4Octets(Number(ipv4[1]), Number(ipv4[2]));
  }
  const mappedV4 = extractIpv4FromMappedIpv6(host);
  if (mappedV4) {
    return isPrivateIpv4Octets(mappedV4[0], mappedV4[1]);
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

/**
 * Async SSRF guard that also resolves DNS records (A/AAAA) to block DNS-based private/metadata bypasses (e.g. nip.io / rebinding).
 */
export async function assertSafeRemoteMediaUrlAsync(url, { allowLocalhost = false, lookupFn = null } = {}) {
  const href = assertSafeRemoteMediaUrl(url, { allowLocalhost });
  const parsed = new URL(href);
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (allowLocalhost && isExplicitLocalhost(host)) {
    return href;
  }
  if (net.isIP(host)) {
    if (isPrivateIpAddress(host)) {
      throw new Error(`Blocked SSRF target IP in remote media URL: "${host}"`);
    }
    return href;
  }
  const resolver = lookupFn || ((h) => dns.lookup(h, { all: true, verbatim: true }));
  let records;
  try {
    records = await resolver(host);
  } catch (err) {
    throw new Error(`Failed to resolve remote media host "${host}": ${err.message}`);
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`Remote media host "${host}" resolved to no IP addresses.`);
  }
  for (const rec of records) {
    const addr = typeof rec === "string" ? rec : rec?.address;
    if (!addr || isPrivateIpAddress(addr)) {
      throw new Error(`Blocked SSRF target: host "${host}" resolved to private/reserved IP "${addr}"`);
    }
  }
  return href;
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
  appliedHighlightIds = [],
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
    appliedHighlightIds: Array.isArray(appliedHighlightIds) ? appliedHighlightIds : [],
    resolvedPermissionPrompts: Array.isArray(resolvedPermissionPrompts) ? resolvedPermissionPrompts : [],
    waitedCooldownMs: Number(waitedCooldownMs || 0),
    screenshotPath,
    rawMeta,
  };
}
