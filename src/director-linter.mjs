import { readShotManifest } from "./project.mjs";

export const ALLOWED_SHOT_SCALES = new Set([
  "ECU",         // Extreme close-up (hands / props / eyes)
  "CU",          // Close-up (face / emotion)
  "MCU",         // Medium close-up
  "MS",          // Medium shot
  "WS",          // Wide / establishing shot
  "OTS",         // Over-the-shoulder (viewer/character foreground presence)
  "BACK_FOLLOW", // Back-view leading follow shot
]);

export const ALLOWED_LOOK_GRADES = new Set([
  "none",
  "dreamy_warm_bloom",
  "indie_natural",
]);

export const ALLOWED_SHOT_TRANSITIONS = new Set([
  "hard_cut",
  "fade",
  "dissolve",
  "j_cut",
  "l_cut",
  "none",
]);

const FRONTAL_WIDE_SCALES = new Set(["MS", "WS"]);

/**
 * Infer approximate shot scale from explicit `shot_scale`, `camera`, or `prompt` when omitted.
 */
export function inferShotScale(shot = {}) {
  const explicit = String(shot.shot_scale || "").trim().toUpperCase();
  if (ALLOWED_SHOT_SCALES.has(explicit)) return explicit;

  const text = `${shot.camera || ""}\n${shot.prompt || ""}`;
  if (/\b(over[- ]the[- ]shoulder|ots)\b|过肩|侧后脑勺|前景剪影/i.test(text)) return "OTS";
  if (/\b(back[- ]view|from behind|follow shot from behind)\b|背影跟拍|背对镜头/i.test(text)) return "BACK_FOLLOW";
  if (/\b(extreme close[- ]?up|macro|ecu)\b|极近特写|大特写|手部特写|道具特写/i.test(text)) return "ECU";
  if (/\b(close[- ]?up|tight shot)\b|特写|近景/i.test(text)) return "CU";
  if (/\b(medium close[- ]?up|mcu)\b|中近景/i.test(text)) return "MCU";
  if (/\b(wide shot|panoramic|establishing|full ensemble|group wide)\b|全景|大远景|航拍/i.test(text)) return "WS";
  return "MS";
}

function splitChineseClauses(dialogue = "") {
  return String(dialogue || "")
    .split(/[。！？!?；;\n]+/)
    .map((s) => s.replace(/^["“”'‘’\s]+|["“”'‘’\s]+$/g, "").trim())
    .filter(Boolean);
}

function detectConflictingCameraMoves(prompt = "", camera = "", cameraMotion = "") {
  const text = `${camera}\n${cameraMotion}\n${prompt}`.toLowerCase();
  // Multi-cut setups are allowed to use different camera moves across cuts
  if (/\bcut\s+(to|on)\b|distinct camera setups|镜头切换|切至|切到/i.test(text)) {
    return [];
  }
  const hasPushIn = /\b(dolly[- ]?in|push[- ]?in|zoom[- ]?in)\b|推镜|慢推|前推/.test(text);
  const hasPullBack = /\b(dolly[- ]?out|pull[- ]?back|zoom[- ]?out|reveal pull)\b|拉远|后拉/.test(text);
  const hasOrbit = /\b(orbit|360[- ]?degree|arc around)\b|环绕运镜|360度环绕/.test(text);
  const hasCraneDown = /\b(crane down|boom down)\b|高空降镜|垂直下降/.test(text);

  const conflicts = [];
  if (hasPushIn && hasPullBack) conflicts.push("push-in + pull-back");
  if (hasOrbit && (hasPushIn || hasPullBack || hasCraneDown)) conflicts.push("orbit + linear push/pull/crane");
  return conflicts;
}

/**
 * Zero-token pre-shoot director storyboard linter.
 * Audits cinema grammar rules learned from viral benchmarks:
 * 1. Shot-scale alternation (max 2 consecutive frontal MS/WS shots)
 * 2. Focus character density cap (max 3 focal subjects outside wide establishing shots)
 * 3. Spoken dialogue brevity & 30%+ silent breathing room
 * 4. Single clean camera trajectory per unbroken shot
 * 5. Per-clip "no music" guard when assembling under a unified BGM track
 * 6. Rhythm variety (avoiding monotone 10s+ untrimmed single-take roll-calls)
 */
export function lintStoryboardManifest(
  manifestOrProject,
  { episode = 1, hasUnifiedBgm = false, autoFix = false } = {}
) {
  const manifest =
    typeof manifestOrProject === "string"
      ? readShotManifest(manifestOrProject, episode)
      : manifestOrProject;

  if (!manifest || !Array.isArray(manifest.shots)) {
    throw new Error("Valid shot manifest or project name is required for linting.");
  }

  const warnings = [];
  const shotMetrics = [];
  const patchedShots = [];
  let consecutiveFrontal = 0;
  let consecutiveLongUntrimmed = 0;
  let penalty = 0;

  for (let i = 0; i < manifest.shots.length; i += 1) {
    const shot = manifest.shots[i];
    const shotId = shot.shot_id || `shot_${String(i + 1).padStart(2, "0")}`;
    const rawDuration = Math.max(1, Number(shot.duration_sec || 10));
    const trimIn =
      shot.trim_in_sec !== null && shot.trim_in_sec !== undefined && Number.isFinite(Number(shot.trim_in_sec)) && Number(shot.trim_in_sec) > 0
        ? Number(shot.trim_in_sec)
        : 0;
    const trimOut =
      shot.trim_out_sec !== null && shot.trim_out_sec !== undefined && Number.isFinite(Number(shot.trim_out_sec)) && Number(shot.trim_out_sec) > trimIn
        ? Math.min(rawDuration, Number(shot.trim_out_sec))
        : rawDuration;
    const effectiveDur = Number(Math.max(0.5, trimOut - trimIn).toFixed(2));
    const scale = inferShotScale(shot);
    const focusList = Array.isArray(shot.focus_characters)
      ? shot.focus_characters
      : Array.isArray(shot.characters)
        ? shot.characters
        : null;
    const focusCount = focusList ? focusList.length : null;
    const hasMultiCut = /\bcut\s+(to|on)\b|distinct camera setups/i.test(String(shot.prompt || ""));

    // Rule 1: Shot-scale alternation
    if (FRONTAL_WIDE_SCALES.has(scale) && !hasMultiCut) {
      consecutiveFrontal += 1;
      if (consecutiveFrontal > 2) {
        penalty += 8;
        warnings.push({
          shot_id: shotId,
          severity: "high",
          rule: "consecutive_frontal_shots",
          message: `3+ consecutive frontal ${scale} shots in a row — feels like a flat roll-call.`,
          suggestion: "Switch this shot to ECU (hand/prop macro), OTS (over-the-shoulder), BACK_FOLLOW, or CU reaction.",
        });
      }
    } else {
      consecutiveFrontal = 0;
    }

    // Rule 2: Focus character density cap
    if (focusCount !== null && focusCount > 3 && scale !== "WS") {
      penalty += 7;
      warnings.push({
        shot_id: shotId,
        severity: "medium",
        rule: "overcrowded_shot",
        message: `${focusCount} focus_characters in a ${scale} shot (recommended max 1-3 focal subjects).`,
        suggestion: "Split into 2 shorter shots or demote extra characters into soft-focus background bokeh.",
      });
    }

    // Rule 3: Dialogue brevity & silent breathing room
    const dialogue = String(shot.dialogue || "").trim();
    const clauses = splitChineseClauses(dialogue);
    const longestClauseChars = clauses.reduce((max, c) => Math.max(max, c.replace(/\s+/g, "").length), 0);
    const totalChars = dialogue.replace(/[，。！？、,.!?\s"“”'‘’—\-…]+/g, "").length;
    const estSpeechSec = Number((totalChars / 4.3).toFixed(2));
    const speechRatio = Number((estSpeechSec / effectiveDur).toFixed(2));

    if (longestClauseChars > 16) {
      penalty += 4;
      warnings.push({
        shot_id: shotId,
        severity: "medium",
        rule: "verbose_dialogue",
        message: `Clause length (${longestClauseChars} chars) exceeds punchy colloquial range (4-12 chars).`,
        suggestion: "Tighten lines into short conversational beats so captions read cleanly like cinema.",
      });
    }
    if (totalChars > 0 && speechRatio > 0.72) {
      penalty += 5;
      warnings.push({
        shot_id: shotId,
        severity: "medium",
        rule: "low_breathing_room",
        message: `Estimated speech fills ${Math.round(speechRatio * 100)}% of the ${effectiveDur}s shot (target <= 70%).`,
        suggestion: "Trim dialogue or allow 30-40% silent visual reaction/atmosphere hold.",
      });
    }

    // Rule 4: Single clean camera trajectory
    const camConflicts = detectConflictingCameraMoves(shot.prompt, shot.camera, shot.camera_motion);
    if (camConflicts.length > 0) {
      penalty += 10;
      warnings.push({
        shot_id: shotId,
        severity: "high",
        rule: "conflicting_camera_moves",
        message: `Conflicting camera moves in one unbroken shot: ${camConflicts.join(", ")}.`,
        suggestion: "Keep exactly ONE smooth camera trajectory per shot, or explicitly declare multi-cut setups.",
      });
    }

    // Rule 5: Unified BGM vs per-clip AI music guard
    const promptStr = String(shot.prompt || "");
    const hasNoMusicGuard =
      /\bno\s+(?:background\s+|bg\s+)?(?:music|bgm|score|soundtrack)\b|\bwithout\s+(?:background\s+)?(?:music|bgm)\b|\bmusic[- ]free\b|无背景音乐|无配乐|不要配乐|不要背景音乐|纯环境音/i.test(
        promptStr
      );
    let patchedShot = null;
    if (hasUnifiedBgm && promptStr && !hasNoMusicGuard) {
      penalty += 4;
      warnings.push({
        shot_id: shotId,
        severity: "medium",
        rule: "missing_no_music_guard",
        message: 'Unified BGM is enabled, but this shot prompt omits "no music" (risk of conflicting per-clip AI music).',
        suggestion: 'Append "No background music, natural diegetic ambience only." to the prompt.',
      });
      if (autoFix) {
        patchedShot = {
          shot_id: shotId,
          prompt: `${promptStr.trim()}\nNo music; keep clean diegetic location acoustics only.`,
        };
      }
    }

    // Rule 6: Monotone long untrimmed takes
    if (effectiveDur >= 10 && !hasMultiCut) {
      consecutiveLongUntrimmed += 1;
      if (consecutiveLongUntrimmed >= 4) {
        penalty += 6;
        warnings.push({
          shot_id: shotId,
          severity: "low",
          rule: "monotone_long_takes",
          message: `${consecutiveLongUntrimmed} consecutive untrimmed >=10s single-take shots.`,
          suggestion: "Vary pacing with 4-6s shots, explicit trim_in_sec/trim_out_sec cuts, or 'Cut on reaction' setups.",
        });
      }
    } else {
      consecutiveLongUntrimmed = 0;
    }

    if (patchedShot) patchedShots.push(patchedShot);
    shotMetrics.push({
      shot_id: shotId,
      inferredScale: scale,
      rawDurationSec: rawDuration,
      effectiveDurationSec: effectiveDur,
      focusCount,
      dialogueChars: totalChars,
      estimatedSpeechRatio: speechRatio,
      transitionToNext: shot.transition_to_next || "default",
      lookGrade: shot.look_grade || "none",
    });
  }

  const uniqueScales = new Set(shotMetrics.map((m) => m.inferredScale));
  if (manifest.shots.length >= 4 && uniqueScales.size < 2) {
    penalty += 10;
    warnings.push({
      shot_id: "_episode",
      severity: "high",
      rule: "no_shot_scale_variety",
      message: `Entire episode uses only 1 shot scale (${Array.from(uniqueScales).join(", ")}).`,
      suggestion: "Alternate close-ups (ECU/CU), over-the-shoulder (OTS), back-view follow, and wide shots.",
    });
  }

  const cinemaScore = Math.max(0, Math.min(100, 100 - penalty));
  return {
    passed: warnings.filter((w) => w.severity === "high").length === 0,
    cinemaScore,
    shotCount: manifest.shots.length,
    uniqueScales: Array.from(uniqueScales),
    warningCounts: {
      high: warnings.filter((w) => w.severity === "high").length,
      medium: warnings.filter((w) => w.severity === "medium").length,
      low: warnings.filter((w) => w.severity === "low").length,
    },
    warnings,
    shotMetrics,
    patchedShots,
  };
}
