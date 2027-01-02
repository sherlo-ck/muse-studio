import fs from "node:fs";
import path from "node:path";
import { assertSafeAttachmentFile, sanitizeFileSegment } from "../config.mjs";
import { buildMuseMistakeBlock } from "../mistake-book.mjs";
import { buildMuseHighlightBlock } from "../craft-review.mjs";
import { assertSafeRemoteMediaUrlAsync, assertValidApiBaseUrl, normalizeProviderResult } from "./base.mjs";

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 250 * 1024 * 1024;
const API_REQUEST_TIMEOUT_MS = 45000;
const DOWNLOAD_TIMEOUT_MS = 180000;
const LOCAL_GATEWAY_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fileToDataUri(filePath) {
  const abs = assertSafeAttachmentFile(filePath, { allowedKinds: ["image"] });
  const stat = fs.statSync(abs);
  if (stat.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(`Reference image "${abs}" (${stat.size} bytes) exceeds ${MAX_ATTACHMENT_BYTES} byte upload limit.`);
  }
  const ext = path.extname(abs).toLowerCase();
  const mime =
    ext === ".png"
      ? "image/png"
      : ext === ".webp"
        ? "image/webp"
        : ext === ".gif"
          ? "image/gif"
          : "image/jpeg";
  const b64 = fs.readFileSync(abs).toString("base64");
  return `data:${mime};base64,${b64}`;
}

function getApiKeyForSlot(slotCfg, defaultEnvName) {
  const envName = String(slotCfg.api_key_env || defaultEnvName || "").trim();
  if (!envName || !/^[A-Z][A-Z0-9_]*$/.test(envName)) {
    throw new Error(`Invalid api_key_env "${envName}" on slot "${slotCfg.slotId}".`);
  }
  const key = process.env[envName];
  if (!key) {
    throw new Error(`Missing API key in environment variable ${envName} for provider "${slotCfg.provider}" (slot "${slotCfg.slotId}").`);
  }
  return { envName, key };
}

async function fetchWithValidatedRedirects(initialUrl, { allowLocalhost = false, timeoutMs = DOWNLOAD_TIMEOUT_MS, maxRedirects = 4 } = {}) {
  let currentUrl = await assertSafeRemoteMediaUrlAsync(initialUrl, { allowLocalhost });
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const res = await fetch(currentUrl, {
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) {
        throw new Error(`Remote media redirect (${res.status}) missing Location header`);
      }
      const nextUrl = new URL(location, currentUrl).href;
      currentUrl = await assertSafeRemoteMediaUrlAsync(nextUrl, { allowLocalhost });
      continue;
    }
    return { res, finalUrl: currentUrl };
  }
  throw new Error(`Remote media download exceeded ${maxRedirects} redirects`);
}

async function downloadRemoteVideo(videoUrl, outputDir, filePrefix, { allowLocalhost = false } = {}) {
  const { res, finalUrl } = await fetchWithValidatedRedirects(videoUrl, { allowLocalhost });
  if (!res.ok) {
    throw new Error(`Failed to download remote video (${res.status} ${res.statusText})`);
  }
  const declaredLen = Number(res.headers.get("content-length") || 0);
  if (declaredLen > MAX_DOWNLOAD_BYTES) {
    throw new Error(`Remote video content-length (${declaredLen} bytes) exceeds ${MAX_DOWNLOAD_BYTES} byte safety cap.`);
  }
  const chunks = [];
  let totalBytes = 0;
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_DOWNLOAD_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error(`Remote video download exceeded ${MAX_DOWNLOAD_BYTES} byte safety cap.`);
      }
      chunks.push(Buffer.from(value));
    }
  } else {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_DOWNLOAD_BYTES) {
      throw new Error(`Remote video download exceeded ${MAX_DOWNLOAD_BYTES} byte safety cap.`);
    }
    chunks.push(buf);
    totalBytes = buf.length;
  }

  const buf = Buffer.concat(chunks, totalBytes);
  if (buf.length < 1024) {
    throw new Error(`Downloaded remote video is suspiciously small (${buf.length} bytes).`);
  }
  fs.mkdirSync(outputDir, { recursive: true });
  const safePrefix = sanitizeFileSegment(filePrefix || `clip_${Date.now()}`, "clip");
  const outPath = path.join(outputDir, `${safePrefix}_01.mp4`);
  fs.writeFileSync(outPath, buf);
  return {
    path: outPath,
    kind: "video",
    contentType: res.headers.get("content-type") || "video/mp4",
    bytes: buf.length,
    sourceUrl: finalUrl,
  };
}

/**
 * Volcengine Ark / Jimeng Seedance async video generation API adapter.
 * Expects ARK_API_KEY (or slot.api_key_env) in environment; never stores secrets in files.
 */
async function runSeedanceApi({
  slotCfg,
  prompt,
  attachments = [],
  durationSec = 10,
  aspectRatio = "16:9",
  outputDir,
  filePrefix,
  timeoutMs = 300000,
}) {
  const startedAt = Date.now();
  const { key } = getApiKeyForSlot(slotCfg, "ARK_API_KEY");
  const baseUrl = assertValidApiBaseUrl(
    slotCfg.api_base_url,
    "https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks"
  );
  const model = slotCfg.model || "doubao-seedance-1-0-pro-250528";
  const content = [{ type: "text", text: `${prompt} --ratio ${aspectRatio} --dur ${durationSec}` }];
  for (const img of attachments.slice(0, 4)) {
    if (fs.existsSync(img)) {
      content.push({ type: "image_url", image_url: { url: fileToDataUri(img) } });
    }
  }

  const isLocalGateway = LOCAL_GATEWAY_RE.test(baseUrl);
  const createRes = await fetch(baseUrl, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(API_REQUEST_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({ model, content }),
  });

  const createJson = await createRes.json().catch(() => ({}));
  if (!createRes.ok) {
    const quota = createRes.status === 402 || createRes.status === 429 || /quota|insufficient|limit/i.test(JSON.stringify(createJson));
    return normalizeProviderResult({
      slotId: slotCfg.slotId,
      provider: "seedance-api",
      elapsedSec: (Date.now() - startedAt) / 1000,
      serviceBusy: createRes.status === 429 || createRes.status >= 500 || quota,
      quotaExceeded: quota,
      assistantText: createJson?.error?.message || `HTTP ${createRes.status}`,
      rawMeta: { status: createRes.status },
    });
  }

  const taskId = createJson.id || createJson.task_id || createJson.data?.id;
  if (!taskId) {
    throw new Error(`Seedance API did not return a task id: ${JSON.stringify(createJson).slice(0, 300)}`);
  }

  const deadline = Date.now() + timeoutMs;
  let transientPollErrors = 0;
  while (Date.now() < deadline) {
    await sleep(4000);
    let pollRes;
    try {
      pollRes = await fetch(`${baseUrl}/${encodeURIComponent(taskId)}`, {
        redirect: "error",
        signal: AbortSignal.timeout(API_REQUEST_TIMEOUT_MS),
        headers: { Authorization: `Bearer ${key}` },
      });
    } catch (netErr) {
      transientPollErrors += 1;
      if (transientPollErrors >= 5) {
        return normalizeProviderResult({
          slotId: slotCfg.slotId,
          provider: "seedance-api",
          elapsedSec: (Date.now() - startedAt) / 1000,
          serviceBusy: true,
          assistantText: `Seedance poll network error: ${netErr.message}`,
          rawMeta: { taskId },
        });
      }
      continue;
    }
    const pollJson = await pollRes.json().catch(() => ({}));
    if (!pollRes.ok) {
      if (pollRes.status === 429 || pollRes.status >= 500) {
        transientPollErrors += 1;
        if (transientPollErrors >= 5) {
          return normalizeProviderResult({
            slotId: slotCfg.slotId,
            provider: "seedance-api",
            elapsedSec: (Date.now() - startedAt) / 1000,
            serviceBusy: true,
            quotaExceeded: pollRes.status === 429,
            assistantText: pollJson?.error?.message || `Seedance poll HTTP ${pollRes.status}`,
            rawMeta: { taskId, status: pollRes.status },
          });
        }
        continue;
      }
      return normalizeProviderResult({
        slotId: slotCfg.slotId,
        provider: "seedance-api",
        elapsedSec: (Date.now() - startedAt) / 1000,
        quotaExceeded: pollRes.status === 402,
        assistantText: pollJson?.error?.message || `Seedance poll failed with HTTP ${pollRes.status}`,
        rawMeta: { taskId, status: pollRes.status },
      });
    }
    transientPollErrors = 0;
    const status = String(pollJson.status || pollJson.data?.status || "").toLowerCase();
    if (status === "succeeded" || status === "completed" || status === "success") {
      const videoUrl =
        pollJson.content?.video_url ||
        pollJson.output?.video_url ||
        pollJson.data?.video_url ||
        pollJson.result?.video_url;
      if (!videoUrl) {
        throw new Error(`Seedance task ${taskId} succeeded without video_url`);
      }
      const saved = await downloadRemoteVideo(videoUrl, outputDir, filePrefix, { allowLocalhost: isLocalGateway });
      return normalizeProviderResult({
        slotId: slotCfg.slotId,
        provider: "seedance-api",
        elapsedSec: (Date.now() - startedAt) / 1000,
        savedFiles: [saved],
        assistantText: `Seedance task ${taskId} succeeded (${model})`,
        rawMeta: { taskId, model },
      });
    }
    if (status === "failed" || status === "cancelled" || status === "error") {
      return normalizeProviderResult({
        slotId: slotCfg.slotId,
        provider: "seedance-api",
        elapsedSec: (Date.now() - startedAt) / 1000,
        serviceBusy: /busy|rate|overload/i.test(JSON.stringify(pollJson)),
        assistantText: pollJson.error?.message || `Seedance task ${taskId} ${status}`,
        rawMeta: { taskId, status },
      });
    }
  }

  return normalizeProviderResult({
    slotId: slotCfg.slotId,
    provider: "seedance-api",
    elapsedSec: (Date.now() - startedAt) / 1000,
    timedOut: true,
    assistantText: `Seedance task ${taskId} timed out after ${timeoutMs}ms`,
    rawMeta: { taskId },
  });
}

/**
 * Kling REST API async video generation adapter (supports text2video and image2video with optional tail frame).
 */
async function runKlingApi({
  slotCfg,
  prompt,
  attachments = [],
  durationSec = 10,
  aspectRatio = "16:9",
  outputDir,
  filePrefix,
  timeoutMs = 300000,
}) {
  const startedAt = Date.now();
  const { key } = getApiKeyForSlot(slotCfg, "KLING_API_KEY");
  const rootUrl = assertValidApiBaseUrl(slotCfg.api_base_url, "https://api.klingai.com/v1");
  const hasImage = attachments.length > 0 && fs.existsSync(attachments[0]);
  const endpoint = `${rootUrl}/videos/${hasImage ? "image2video" : "text2video"}`;
  const model = slotCfg.model || "kling-v2-master";
  const body = {
    model_name: model,
    prompt,
    duration: String(durationSec <= 5 ? 5 : 10),
    aspect_ratio: aspectRatio,
  };
  const isLocalGateway = LOCAL_GATEWAY_RE.test(rootUrl);
  const readBoundedB64 = (filePath) => {
    const abs = assertSafeAttachmentFile(filePath, { allowedKinds: ["image"] });
    const stat = fs.statSync(abs);
    if (stat.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Reference image "${abs}" (${stat.size} bytes) exceeds ${MAX_ATTACHMENT_BYTES} byte upload limit.`);
    }
    return fs.readFileSync(abs).toString("base64");
  };
  if (hasImage) {
    body.image = readBoundedB64(attachments[0]);
    if (attachments.length > 1 && fs.existsSync(attachments[1])) {
      body.image_tail = readBoundedB64(attachments[1]);
    }
  }

  const createRes = await fetch(endpoint, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(API_REQUEST_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify(body),
  });
  const createJson = await createRes.json().catch(() => ({}));
  if (!createRes.ok) {
    const quota = createRes.status === 402 || createRes.status === 429 || /quota|balance|limit/i.test(JSON.stringify(createJson));
    return normalizeProviderResult({
      slotId: slotCfg.slotId,
      provider: "kling-api",
      elapsedSec: (Date.now() - startedAt) / 1000,
      serviceBusy: createRes.status === 429 || createRes.status >= 500 || quota,
      quotaExceeded: quota,
      assistantText: createJson?.message || `HTTP ${createRes.status}`,
      rawMeta: { status: createRes.status },
    });
  }

  const taskId = createJson.data?.task_id || createJson.task_id;
  if (!taskId) {
    throw new Error(`Kling API did not return task_id: ${JSON.stringify(createJson).slice(0, 300)}`);
  }

  const deadline = Date.now() + timeoutMs;
  let transientPollErrors = 0;
  while (Date.now() < deadline) {
    await sleep(4000);
    let pollRes;
    try {
      pollRes = await fetch(`${endpoint}/${encodeURIComponent(taskId)}`, {
        redirect: "error",
        signal: AbortSignal.timeout(API_REQUEST_TIMEOUT_MS),
        headers: { Authorization: `Bearer ${key}` },
      });
    } catch (netErr) {
      transientPollErrors += 1;
      if (transientPollErrors >= 5) {
        return normalizeProviderResult({
          slotId: slotCfg.slotId,
          provider: "kling-api",
          elapsedSec: (Date.now() - startedAt) / 1000,
          serviceBusy: true,
          assistantText: `Kling poll network error: ${netErr.message}`,
          rawMeta: { taskId },
        });
      }
      continue;
    }
    const pollJson = await pollRes.json().catch(() => ({}));
    if (!pollRes.ok) {
      if (pollRes.status === 429 || pollRes.status >= 500) {
        transientPollErrors += 1;
        if (transientPollErrors >= 5) {
          return normalizeProviderResult({
            slotId: slotCfg.slotId,
            provider: "kling-api",
            elapsedSec: (Date.now() - startedAt) / 1000,
            serviceBusy: true,
            quotaExceeded: pollRes.status === 429,
            assistantText: pollJson?.message || `Kling poll HTTP ${pollRes.status}`,
            rawMeta: { taskId, status: pollRes.status },
          });
        }
        continue;
      }
      return normalizeProviderResult({
        slotId: slotCfg.slotId,
        provider: "kling-api",
        elapsedSec: (Date.now() - startedAt) / 1000,
        quotaExceeded: pollRes.status === 402,
        assistantText: pollJson?.message || `Kling poll failed with HTTP ${pollRes.status}`,
        rawMeta: { taskId, status: pollRes.status },
      });
    }
    transientPollErrors = 0;
    const status = String(pollJson.data?.task_status || pollJson.status || "").toLowerCase();
    if (status === "succeed" || status === "succeeded" || status === "completed") {
      const videoUrl =
        pollJson.data?.task_result?.videos?.[0]?.url ||
        pollJson.data?.video_url ||
        pollJson.video_url;
      if (!videoUrl) {
        throw new Error(`Kling task ${taskId} succeeded without video URL`);
      }
      const saved = await downloadRemoteVideo(videoUrl, outputDir, filePrefix, { allowLocalhost: isLocalGateway });
      return normalizeProviderResult({
        slotId: slotCfg.slotId,
        provider: "kling-api",
        elapsedSec: (Date.now() - startedAt) / 1000,
        savedFiles: [saved],
        assistantText: `Kling task ${taskId} succeeded (${model})`,
        rawMeta: { taskId, model },
      });
    }
    if (status === "failed" || status === "error") {
      return normalizeProviderResult({
        slotId: slotCfg.slotId,
        provider: "kling-api",
        elapsedSec: (Date.now() - startedAt) / 1000,
        serviceBusy: /busy|rate|overload/i.test(JSON.stringify(pollJson)),
        assistantText: pollJson.data?.task_status_msg || `Kling task ${taskId} failed`,
        rawMeta: { taskId, status },
      });
    }
  }

  return normalizeProviderResult({
    slotId: slotCfg.slotId,
    provider: "kling-api",
    elapsedSec: (Date.now() - startedAt) / 1000,
    timedOut: true,
    assistantText: `Kling task ${taskId} timed out after ${timeoutMs}ms`,
    rawMeta: { taskId },
  });
}

export async function executeHttpVideoApiTask({
  slotCfg,
  prompt,
  attachments = [],
  durationSec = 10,
  aspectRatio = "16:9",
  outputDir,
  filePrefix,
  project = null,
  mistakeTags = [],
  injectMistakes = true,
  maxMistakeRules = 6,
  injectHighlights = true,
  maxHighlightRecipes = 3,
  timeoutMs,
}) {
  const promptBlocks = [];
  let appliedMistakeIds = [];
  let appliedHighlightIds = [];
  if (injectMistakes) {
    const built = buildMuseMistakeBlock({
      prompt,
      mediaKind: "video",
      project,
      tags: mistakeTags,
      maxRules: maxMistakeRules,
    });
    if (built.blockText) {
      promptBlocks.push(built.blockText);
      appliedMistakeIds = built.appliedIds;
    }
  }
  if (injectHighlights) {
    const builtHl = buildMuseHighlightBlock({
      prompt,
      mediaKind: "video",
      project,
      tags: mistakeTags,
      maxRecipes: maxHighlightRecipes,
    });
    if (builtHl.blockText) {
      promptBlocks.push(builtHl.blockText);
      appliedHighlightIds = builtHl.appliedIds;
    }
  }
  promptBlocks.push(prompt);
  const finalPrompt = promptBlocks.join("\n\n");

  const effectiveTimeout = timeoutMs || slotCfg.timeout_ms || 300000;
  const res =
    slotCfg.provider === "kling-api"
      ? await runKlingApi({ slotCfg, prompt: finalPrompt, attachments, durationSec, aspectRatio, outputDir, filePrefix, timeoutMs: effectiveTimeout })
      : await runSeedanceApi({ slotCfg, prompt: finalPrompt, attachments, durationSec, aspectRatio, outputDir, filePrefix, timeoutMs: effectiveTimeout });

  return {
    ...res,
    appliedMistakeIds,
    appliedHighlightIds,
  };
}
