import fs from "node:fs";
import path from "node:path";
import { assertValidSlotId, findPrimarySlotForRole, getSlotConfig, sanitizeFileSegment } from "./config.mjs";
import { lintStoryboardManifest } from "./director-linter.mjs";
import { extractLastFrame, renderProject } from "./ffmpeg-render.mjs";
import { buildSlotPlanForShot, dispatchMediaTask } from "./providers/router.mjs";
import {
  ensureEpisodeDirs,
  formatEpisodeTag,
  readSeriesMemory,
  readShotManifest,
  upsertSeriesEpisodeHandoff,
  upsertShots,
} from "./project.mjs";
import {
  buildEpisodeOverviewSheet,
  estimateDialogueWindowLocally,
  inspectClipTechnicalHealth,
} from "./subtitle-engine.mjs";

function dedupeExistingPaths(list = []) {
  const seen = new Set();
  const out = [];
  for (const p of list) {
    if (!p) continue;
    const abs = path.resolve(p);
    if (!seen.has(abs) && fs.existsSync(abs)) {
      seen.add(abs);
      out.push(abs);
    }
  }
  return out;
}

/**
 * Automated end-to-end serial episode production runner (zero LLM calls between shots):
 * 1. Runs pending/failed shots one-by-one under global anti-rate-limit serialization + Muse Mistake Book injection.
 * 2. Auto-chains previous shot last_frame_path when `chain_from_prev` is true.
 * 3. Auto-retries on Meta upstream `serviceBusy` after cooldown, with optional serial fallback slot.
 * 4. Runs zero-token local FFmpeg health checks (black frames, silence, duration) & speech window estimation.
 * 5. Renders native-FPS BT.709 preview/final MP4 with synced subtitles, generates ONE compact episode overview QC sheet,
 *    extracts episode ending frame, and archives handoff state into series-memory.json.
 */
export async function runEpisodePipeline({
  project,
  episode = 1,
  onlyShotIds = null,
  forceReshoot = false,
  primarySlot = null,
  fallbackSlot = null,
  maxBusyRetries = 2,
  autoChainLastFrame = true,
  autoRender = true,
  transition = "none",
  transitionSec = 0.4,
  jCutLeadSec = 0.5,
  lookGrade = "none",
  bgmPath = null,
  bgmMood = null,
  bgmVolume = null,
  bgmDucking = true,
  preferredProvider = null,
  allowCrossProviderFailover = false,
  autoFixNoMusicForBgm = true,
  burnSubtitles = true,
  renderOutputPath = null,
  exportVerticalSpinoff = false,
  verticalBgStyle = "blur",
  verticalTitle = "",
  verticalSubtitle = "",
  framesPerClip = 3,
  tileWidth = 260,
  visible = false,
}) {
  const epPaths = ensureEpisodeDirs(project, episode);
  const manifest = readShotManifest(epPaths.projectDir, epPaths.episodeNumber);
  if (!manifest.shots || manifest.shots.length === 0) {
    throw new Error(`No shots found in ${epPaths.manifestPath}. Call studio_update_manifest first.`);
  }

  const mainSlot = primarySlot || findPrimarySlotForRole("video_generation", "muse1");
  assertValidSlotId(mainSlot);
  getSlotConfig(mainSlot);

  let standbySlot = null;
  if (fallbackSlot !== "") {
    standbySlot = fallbackSlot || findPrimarySlotForRole("video_edit_and_extend", "muse3");
    if (standbySlot) {
      assertValidSlotId(standbySlot);
      getSlotConfig(standbySlot);
    }
  }
  const hasUnifiedBgm = Boolean(bgmPath || bgmMood);
  const directorLint = lintStoryboardManifest(manifest, {
    episode: epPaths.episodeNumber,
    hasUnifiedBgm,
    autoFix: hasUnifiedBgm && autoFixNoMusicForBgm,
  });
  const patchedPromptByShotId = new Map(
    (directorLint.patchedShots || []).map((p) => [p.shot_id, p.prompt])
  );

  const targetSet = Array.isArray(onlyShotIds) && onlyShotIds.length > 0 ? new Set(onlyShotIds) : null;

  const shotReports = [];
  let prevLastFramePath = null;
  let newlyShotCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let busyRetriesTotal = 0;
  const exhaustedSlots = new Set();

  for (const shot of manifest.shots) {
    const existingClip = shot.edited_clip_path || shot.clip_path;
    const hasExisting = Boolean(existingClip && fs.existsSync(existingClip));

    // Keep incoming previous shot's frame separate from THIS shot's own frame so reshoots never self-chain
    const incomingPrevFrame = prevLastFramePath;

    const selected = !targetSet || targetSet.has(shot.shot_id);
    const shouldSkip =
      !selected || (!forceReshoot && hasExisting && shot.status !== "failed" && shot.status !== "pending");

    if (shouldSkip) {
      let health = null;
      let thisShotLastFrame = shot.last_frame_path && fs.existsSync(shot.last_frame_path) ? shot.last_frame_path : null;
      if (hasExisting) {
        health = await inspectClipTechnicalHealth(existingClip).catch(() => null);
        if (!thisShotLastFrame) {
          const safeShot = sanitizeFileSegment(shot.shot_id, "shot");
          const lf = await extractLastFrame(
            existingClip,
            path.join(epPaths.framesDir, `${safeShot}_last_frame.png`)
          ).catch(() => null);
          if (lf?.framePath) thisShotLastFrame = lf.framePath;
        }
      }
      // Advance prevLastFramePath strictly to THIS shot's own frame (or null if shot has no clip)
      prevLastFramePath = thisShotLastFrame;
      skippedCount += 1;
      shotReports.push({
        shot_id: shot.shot_id,
        action: "skipped_existing",
        status: shot.status,
        clipPath: hasExisting ? existingClip : null,
        durationSec: health?.durationSec ?? null,
        healthy: health ? health.healthy : null,
        issues: health?.issues || [],
      });
      continue;
    }

    if (!shot.prompt || !String(shot.prompt).trim()) {
      prevLastFramePath = null;
      failedCount += 1;
      await upsertShots(epPaths.projectDir, {
        episode: epPaths.episodeNumber,
        shots: [
          {
            shot_id: shot.shot_id,
            status: "failed",
            qc_status: "needs_fix",
            qc_notes: "Shot prompt is empty; skipped dispatch to avoid wasting Muse quota.",
          },
        ],
      });
      shotReports.push({
        shot_id: shot.shot_id,
        action: "failed",
        error: "Shot prompt is empty",
      });
      continue;
    }

    // Build reference images (optionally chaining previous shot's ending frame first)
    const refs = [];
    if (autoChainLastFrame && shot.chain_from_prev && incomingPrevFrame) {
      refs.push(incomingPrevFrame);
    }
    if (Array.isArray(shot.reference_images)) {
      refs.push(...shot.reference_images);
    }
    const attachments = dedupeExistingPaths(refs);

    const aspectRatio = manifest.aspect_ratio || "9:16";
    const durationSec = Number(shot.duration_sec || 12);
    const shotPromptBase = patchedPromptByShotId.get(shot.shot_id) || shot.prompt;
    const fullPrompt = `Generate a ${durationSec}-second ${aspectRatio} video with Muse Video 2 (with synchronized native audio):\n${shotPromptBase}`;

    // Respect explicit primarySlot override; avoid dispatching video to legacy image-only assigned_slot (e.g. muse2)
    let initialSlot = mainSlot;
    if (!primarySlot && shot.assigned_slot) {
      try {
        const assignedCfg = getSlotConfig(shot.assigned_slot);
        if (assignedCfg.default_media_kind !== "image") {
          initialSlot = shot.assigned_slot;
        }
      } catch {
        initialSlot = mainSlot;
      }
    }

    const slotPlan = buildSlotPlanForShot({
      shot,
      primarySlot: initialSlot,
      standbySlot,
      maxBusyRetries,
      preferredProvider,
      allowCrossProviderFailover,
      exhaustedSlots,
    });

    let finalResult = null;
    let videoFile = null;
    let usedSlot = slotPlan[0] || initialSlot;
    let attempts = 0;
    let lastErr = null;
    let prevAttemptWasBusy = false;
    const failedErrorSlots = new Set();

    for (let attemptIdx = 0; attemptIdx < slotPlan.length; attemptIdx += 1) {
      const candidateSlot = slotPlan[attemptIdx];
      if (exhaustedSlots.has(candidateSlot) || failedErrorSlots.has(candidateSlot)) continue;
      usedSlot = candidateSlot;
      attempts += 1;
      if (prevAttemptWasBusy) {
        busyRetriesTotal += 1;
        prevAttemptWasBusy = false;
      }

      try {
        const usedCfg = getSlotConfig(usedSlot);
        const promptForProvider = usedCfg.provider === "muse-web" ? fullPrompt : shotPromptBase;
        const res = await dispatchMediaTask({
          slotId: usedSlot,
          prompt: promptForProvider,
          attachments,
          durationSec,
          aspectRatio,
          outputDir: epPaths.clipsDir,
          filePrefix: shot.shot_id,
          expectMedia: "video",
          project: epPaths.projectDir,
          newChat: true,
          respectCooldown: true,
          visible,
        });
        finalResult = res;
        videoFile = res.savedFiles.find((f) => f.kind === "video") || null;
        if (videoFile) break;
        if (res.quotaExceeded) {
          exhaustedSlots.add(usedSlot);
          continue;
        }
        if (res.serviceBusy) {
          prevAttemptWasBusy = true;
          continue;
        }
        break;
      } catch (err) {
        lastErr = err.message;
        failedErrorSlots.add(usedSlot);
        // Continue to a different standby/failover slot if one exists in slotPlan
        const hasOtherCandidate = slotPlan
          .slice(attemptIdx + 1)
          .some((s) => s !== usedSlot && !exhaustedSlots.has(s) && !failedErrorSlots.has(s));
        if (!hasOtherCandidate) break;
      }
    }

    if (!videoFile) {
      prevLastFramePath = null;
      failedCount += 1;
      const allSlotsExhausted = attempts === 0 && exhaustedSlots.size > 0;
      const hitQuota = Boolean(finalResult?.quotaExceeded) || allSlotsExhausted;
      await upsertShots(epPaths.projectDir, {
        episode: epPaths.episodeNumber,
        shots: [
          {
            shot_id: shot.shot_id,
            assigned_slot: usedSlot,
            status: "failed",
            qc_status: "needs_fix",
            qc_notes:
              lastErr ||
              (allSlotsExhausted
                ? `All configured video slots exhausted quota (${Array.from(exhaustedSlots).join(", ")}); skipped dispatch`
                : hitQuota
                  ? `Video quota exhausted on ${usedSlot}`
                  : finalResult?.serviceBusy
                    ? "Meta upstream video service busy after retries"
                    : "No video downloaded"),
          },
        ],
      });
      shotReports.push({
        shot_id: shot.shot_id,
        action: "failed",
        slotId: usedSlot,
        attempts,
        serviceBusy: Boolean(finalResult?.serviceBusy),
        quotaExceeded: hitQuota,
        timedOut: Boolean(finalResult?.timedOut),
        error: lastErr || (allSlotsExhausted ? "All configured video slots exhausted quota" : null),
        screenshotPath: finalResult?.screenshotPath || null,
      });
      continue;
    }

    newlyShotCount += 1;
    const safeShot = sanitizeFileSegment(shot.shot_id, "shot");
    const lastFrame = await extractLastFrame(
      videoFile.path,
      path.join(epPaths.framesDir, `${safeShot}_last_frame.png`)
    ).catch(() => null);
    prevLastFramePath = lastFrame?.framePath || null;

    const speechEst = await estimateDialogueWindowLocally(videoFile.path, {
      prompt: shot.prompt,
      dialogue: shot.dialogue,
    });
    const health = speechEst.health;

    // Clear stale edited_clip_path and dialogue_cues whenever a shot is freshly generated / reshot
    const shotUpdate = {
      shot_id: shot.shot_id,
      assigned_slot: usedSlot,
      clip_path: videoFile.path,
      edited_clip_path: null,
      dialogue_cues: null,
      dialogue_start_sec: speechEst.start,
      dialogue_end_sec: speechEst.end,
      last_frame_path: lastFrame?.framePath || null,
      status: "review",
      qc_status: health.healthy ? "pending" : "needs_fix",
      qc_defects: health.healthy ? [] : health.issues,
    };

    await upsertShots(epPaths.projectDir, {
      episode: epPaths.episodeNumber,
      shots: [shotUpdate],
    });

    shotReports.push({
      shot_id: shot.shot_id,
      action: "generated",
      slotId: usedSlot,
      attempts,
      elapsedSec: finalResult.elapsedSec,
      waitedCooldownMs: finalResult.waitedCooldownMs,
      appliedMistakeIds: finalResult.appliedMistakeIds || [],
      appliedHighlightIds: finalResult.appliedHighlightIds || [],
      resolvedPermissionPrompts: finalResult.resolvedPermissionPrompts?.length || 0,
      clipPath: videoFile.path,
      lastFramePath: lastFrame?.framePath || null,
      durationSec: health.durationSec,
      healthy: health.healthy,
      issues: health.issues,
      speechWindow: { start: speechEst.start, end: speechEst.end, source: speechEst.source },
    });
  }

  // Reload updated manifest and build compact episode overview QC sheet + render + ending frame handoff
  const updatedManifest = readShotManifest(epPaths.projectDir, epPaths.episodeNumber);
  const availableClips = updatedManifest.shots
    .map((s) => ({ shot_id: s.shot_id, path: s.edited_clip_path || s.clip_path }))
    .filter((item) => Boolean(item.path) && fs.existsSync(item.path));

  let overviewSheet = null;
  if (availableClips.length > 0) {
    overviewSheet = await buildEpisodeOverviewSheet(
      availableClips,
      path.join(epPaths.finalDir, `${epPaths.episodeTag}_overview_qc.png`),
      { framesPerClip, tileWidth }
    ).catch((err) => ({ error: err.message }));
  }

  let renderResult = null;
  if (autoRender && availableClips.length > 0) {
    const defaultOut = path.join(
      epPaths.finalDir,
      `${sanitizeFileSegment(updatedManifest.project_name || "episode")}_${epPaths.episodeTag}_full.mp4`
    );
    renderResult = await renderProject({
      project: epPaths.projectDir,
      episode: epPaths.episodeNumber,
      outputPath: renderOutputPath || defaultOut,
      transition,
      transitionSec,
      jCutLeadSec,
      lookGrade,
      bgmPath: bgmPath || undefined,
      bgmMood: bgmMood || undefined,
      bgmVolume,
      bgmDucking,
      burnSubtitles,
      matchSourceFps: true,
      exportVerticalSpinoff,
      verticalBgStyle,
      verticalTitle: verticalTitle || updatedManifest.title || "",
      verticalSubtitle,
    });
  }

  // Extract episode-level ending frame ONLY from the true final shot of the episode (unsubtitled) so Episode N+1 never inherits an intermediate shot or burned captions
  let endingFramePath = null;
  const lastManifestShot = updatedManifest.shots[updatedManifest.shots.length - 1];
  const lastShotClipPath = lastManifestShot ? lastManifestShot.edited_clip_path || lastManifestShot.clip_path : null;
  const tailSource = lastShotClipPath && fs.existsSync(lastShotClipPath) ? lastShotClipPath : null;
  if (tailSource) {
    const epEnd = await extractLastFrame(
      tailSource,
      path.join(epPaths.framesDir, `${formatEpisodeTag(epPaths.episodeNumber)}_ending_frame.png`)
    ).catch(() => null);
    endingFramePath = epEnd?.framePath || null;
  }

  const allDone = updatedManifest.shots.length > 0 && availableClips.length === updatedManifest.shots.length;
  const existingMem = readSeriesMemory(epPaths.projectDir);
  const prevEpRec = (existingMem.episodes || []).find((e) => Number(e.episode_number) === epPaths.episodeNumber);
  const preserveCompleted =
    newlyShotCount === 0 && (prevEpRec?.status === "completed" || prevEpRec?.status === "approved");
  await upsertSeriesEpisodeHandoff(epPaths.projectDir, {
    episode_number: epPaths.episodeNumber,
    title: updatedManifest.title || epPaths.episodeTag,
    final_video_path: renderResult?.outputPath || undefined,
    vertical_video_path: renderResult?.verticalSpinoff?.outputPath || undefined,
    ending_frame_path: endingFramePath || undefined,
    status: preserveCompleted ? prevEpRec.status : allDone ? "review" : "in_progress",
  });

  return {
    project: updatedManifest.project_name || path.basename(epPaths.projectDir),
    episode: epPaths.episodeNumber,
    episodeTag: epPaths.episodeTag,
    summary: {
      totalShots: updatedManifest.shots.length,
      availableClips: availableClips.length,
      newlyShot: newlyShotCount,
      skipped: skippedCount,
      failed: failedCount,
      busyRetries: busyRetriesTotal,
      exhaustedSlots: Array.from(exhaustedSlots),
      directorCinemaScore: directorLint.cinemaScore,
      directorHighWarnings: directorLint.warningCounts.high,
    },
    directorLint: {
      passed: directorLint.passed,
      cinemaScore: directorLint.cinemaScore,
      uniqueScales: directorLint.uniqueScales,
      warningCounts: directorLint.warningCounts,
      warnings: directorLint.warnings,
    },
    shots: shotReports,
    overviewSheet,
    render: renderResult
      ? {
          outputPath: renderResult.outputPath,
          srtPath: renderResult.subtitles?.srtPath || null,
          verticalSpinoffPath: renderResult.verticalSpinoff?.outputPath || null,
          durationSec: renderResult.durationSec,
          fps: renderResult.fps,
          resolution: renderResult.resolution,
          bytes: renderResult.bytes,
        }
      : null,
    endingFramePath,
  };
}
