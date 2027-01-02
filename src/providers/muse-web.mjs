import { dispatchToSlot } from "../muse-driver.mjs";
import { normalizeProviderResult } from "./base.mjs";

/**
 * Muse Web Playwright Provider Adapter (thin wrapper around existing serial muse-driver.mjs).
 */
export async function executeMuseWebTask({
  slotId,
  prompt,
  attachments = [],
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
  const res = await dispatchToSlot({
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

  return normalizeProviderResult({
    ...res,
    provider: "muse-web",
  });
}
