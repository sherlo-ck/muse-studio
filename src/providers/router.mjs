import fs from "node:fs";
import path from "node:path";
import { getSlotConfig, listSlotIds, loadAccountsConfig } from "../config.mjs";
import { normalizeCapabilities, normalizeProviderId } from "./base.mjs";
import { executeHttpVideoApiTask } from "./http-video-api.mjs";
import { executeMuseWebTask } from "./muse-web.mjs";

function isSlotReady(slotCfg) {
  const provider = normalizeProviderId(slotCfg.provider, "muse-web");
  if (provider === "muse-web") {
    const hasProfile =
      fs.existsSync(path.join(slotCfg.profileDir, "Default")) ||
      (fs.existsSync(slotCfg.profileDir) &&
        fs.readdirSync(slotCfg.profileDir).filter((n) => n !== ".muse-slot.lock").length > 0);
    return { ready: hasProfile, reason: hasProfile ? "browser_profile_initialized" : "login_required" };
  }
  const defaultEnv = provider === "kling-api" ? "KLING_API_KEY" : "ARK_API_KEY";
  const envName = slotCfg.api_key_env || defaultEnv;
  const present = Boolean(process.env[envName]);
  return {
    ready: present,
    reason: present ? `env:${envName}_configured` : `missing_env:${envName}`,
  };
}

export function listConfiguredProviders() {
  const cfg = loadAccountsConfig();
  const slotIds = listSlotIds();
  const providers = slotIds.map((id) => {
    const slotCfg = getSlotConfig(id);
    const provider = normalizeProviderId(slotCfg.provider, "muse-web");
    const capabilities = normalizeCapabilities(slotCfg.capabilities, provider);
    const readiness = isSlotReady(slotCfg);
    return {
      slotId: id,
      label: slotCfg.label || id,
      role: slotCfg.role || "general",
      provider,
      defaultMediaKind: slotCfg.default_media_kind || "any",
      priority: Number.isFinite(Number(slotCfg.priority)) ? Number(slotCfg.priority) : 10,
      capabilities,
      model: slotCfg.model || null,
      apiKeyEnv: provider === "muse-web" ? null : slotCfg.api_key_env || (provider === "kling-api" ? "KLING_API_KEY" : "ARK_API_KEY"),
      ready: readiness.ready,
      readinessReason: readiness.reason,
    };
  });
  providers.sort((a, b) => a.priority - b.priority || a.slotId.localeCompare(b.slotId));
  return {
    count: providers.length,
    defaultProvider: cfg.default_provider || "muse-web",
    providers,
  };
}

/**
 * Build an ordered candidate slot plan for a single shot considering:
 * 1. Explicit per-shot `engine_preference` or episode `preferredProvider`
 * 2. Per-shot `required_capabilities` (e.g. ["action_fight"], ["2d_3d_hybrid"])
 * 3. Default serial primarySlot -> busy retries -> standbySlot -> optional ready cross-provider failover
 */
export function buildSlotPlanForShot({
  shot,
  primarySlot,
  standbySlot = null,
  maxBusyRetries = 2,
  preferredProvider = null,
  allowCrossProviderFailover = false,
  exhaustedSlots = new Set(),
}) {
  const all = listConfiguredProviders().providers.filter((p) => p.defaultMediaKind !== "image");
  const wantProvider = shot?.engine_preference || preferredProvider || null;
  const reqCaps = Array.isArray(shot?.required_capabilities)
    ? shot.required_capabilities.map((c) => String(c).toLowerCase().trim()).filter(Boolean)
    : [];

  let chosenPrimary = primarySlot;

  // If shot explicitly asks for a provider or capability, prefer a ready matching slot
  if (wantProvider || reqCaps.length > 0) {
    const matched = all.find((p) => {
      if (exhaustedSlots.has(p.slotId)) return false;
      if (!p.ready) return false;
      if (wantProvider && p.provider !== wantProvider && p.slotId !== wantProvider) return false;
      if (reqCaps.length > 0 && !reqCaps.every((c) => p.capabilities.includes(c))) return false;
      return true;
    });
    if (matched) {
      chosenPrimary = matched.slotId;
    }
  }

  const slotPlan = [];
  if (!exhaustedSlots.has(chosenPrimary)) {
    slotPlan.push(chosenPrimary);
    for (let r = 0; r < maxBusyRetries; r += 1) {
      slotPlan.push(chosenPrimary);
    }
  }
  if (standbySlot && !exhaustedSlots.has(standbySlot) && !slotPlan.includes(standbySlot)) {
    slotPlan.push(standbySlot);
  }
  if (allowCrossProviderFailover) {
    for (const p of all) {
      if (p.ready && !slotPlan.includes(p.slotId) && !exhaustedSlots.has(p.slotId)) {
        slotPlan.push(p.slotId);
      }
    }
  }
  return slotPlan;
}

/**
 * Unified media dispatch entry point: routes seamlessly to muse-web or external HTTP video APIs.
 */
export async function dispatchMediaTask({
  slotId,
  prompt,
  attachments = [],
  durationSec = 10,
  aspectRatio = "16:9",
  outputDir,
  filePrefix,
  expectMedia = "video",
  project = null,
  newChat = true,
  useSystemPrefix = true,
  respectCooldown = true,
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
  const provider = normalizeProviderId(slotCfg.provider, "muse-web");

  if (provider === "muse-web") {
    return executeMuseWebTask({
      slotId,
      prompt,
      attachments,
      outputDir,
      filePrefix,
      expectMedia,
      project,
      newChat,
      useSystemPrefix,
      respectCooldown,
      mistakeTags,
      injectMistakes,
      maxMistakeRules,
      injectHighlights,
      maxHighlightRecipes,
      permissionPolicy,
      timeoutMs,
      visible,
    });
  }

  return executeHttpVideoApiTask({
    slotCfg: { ...slotCfg, provider },
    prompt,
    attachments,
    durationSec,
    aspectRatio,
    outputDir,
    filePrefix,
    project,
    mistakeTags,
    injectMistakes,
    maxMistakeRules,
    injectHighlights,
    maxHighlightRecipes,
    timeoutMs,
  });
}
