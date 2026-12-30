import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { formatEpisodeTag, readShotManifest, resolveEpisodePaths, resolveProjectDir, upsertShots } from "./project.mjs";
import { buildSubtitlesFromManifest, burnSubtitlesToVideo, parseSrtFile } from "./subtitle-engine.mjs";

const execFileAsync = promisify(execFile);

const RESOLUTION_MAP = {
  "9:16": { width: 1080, height: 1920 },
  "16:9": { width: 1920, height: 1080 },
  "1:1": { width: 1080, height: 1080 },
  "4:3": { width: 1440, height: 1080 },
  "3:4": { width: 1080, height: 1440 },
  "21:9": { width: 2520, height: 1080 },
};

const ALLOWED_TRANSITIONS = new Set(["none", "fade", "dissolve", "wipeleft", "wiperight", "smoothleft", "smoothright"]);

async function runFfmpeg(args) {
  try {
    const { stdout, stderr } = await execFileAsync("ffmpeg", args, { maxBuffer: 30 * 1024 * 1024 });
    return { stdout, stderr };
  } catch (err) {
    const detail = err.stderr || err.message;
    throw new Error(`ffmpeg failed: ${detail}`);
  }
}

async function hasAudioStream(filePath) {
  try {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error",
      "-select_streams", "a",
      "-show_entries", "stream=index",
      "-of", "csv=p=0",
      filePath,
    ]);
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

export async function probeMedia(filePath) {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error",
    "-show_format",
    "-show_streams",
    "-of", "json",
    filePath,
  ]);
  return JSON.parse(stdout);
}

/**
 * Extract the exact last frame of a video clip for Muse Video 2 clip continuation.
 */
export async function extractLastFrame(videoPath, outputImagePath) {
  const absVideo = path.resolve(videoPath);
  if (!fs.existsSync(absVideo)) {
    throw new Error(`Video not found: ${absVideo}`);
  }
  const outPath = outputImagePath
    ? path.resolve(outputImagePath)
    : path.join(path.dirname(absVideo), `${path.basename(absVideo, path.extname(absVideo))}_last_frame.png`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  const attempts = [
    ["-y", "-sseof", "-0.1", "-i", absVideo, "-update", "1", "-frames:v", "1", "-q:v", "2", outPath],
    ["-y", "-sseof", "-0.04", "-i", absVideo, "-update", "1", "-frames:v", "1", "-q:v", "2", outPath],
    ["-y", "-i", absVideo, "-update", "1", "-frames:v", "1", "-q:v", "2", outPath],
  ];

  let lastErr = null;
  for (const args of attempts) {
    try {
      await runFfmpeg(args);
      if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
        return {
          videoPath: absVideo,
          framePath: outPath,
          bytes: fs.statSync(outPath).size,
        };
      }
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`Failed to extract last frame to ${outPath}: ${lastErr?.message || "no frame written"}`);
}

function parseFrameRate(rawFps) {
  if (!rawFps) return null;
  if (typeof rawFps === "number" && Number.isFinite(rawFps) && rawFps > 0) return Math.round(rawFps);
  const str = String(rawFps).trim();
  if (str.includes("/")) {
    const [num, den] = str.split("/").map(Number);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Math.round(num / den);
    }
  }
  const parsed = Number(str);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
}

/**
 * Normalize, apply optional xfade transitions, optional BGM with sidechain ducking,
 * and optional styled CJK subtitle burn-in into one distribution-ready MP4.
 */
export async function renderProject({
  project,
  episode = 1,
  clipPaths,
  outputPath,
  aspectRatio,
  fps,
  matchSourceFps = true,
  normalizeAudio = true,
  crf = 18,
  transition = "none",
  transitionSec = 0.4,
  bgmPath,
  bgmVolume = 0.18,
  bgmDucking = true,
  burnSubtitles = false,
  srtPath,
  subtitleCues,
  subtitleStyle = {},
}) {
  if (!ALLOWED_TRANSITIONS.has(transition)) {
    throw new Error(`Unsupported transition "${transition}". Allowed: ${Array.from(ALLOWED_TRANSITIONS).join(", ")}`);
  }

  let resolvedClips = [];
  let effectiveAspect = aspectRatio || "9:16";
  let effectiveFps = fps || null;
  let manifestTargetFps = null;
  let projectDir = null;
  let episodePaths = null;

  if (project) {
    projectDir = resolveProjectDir(project);
    episodePaths = resolveEpisodePaths(projectDir, episode);
    const manifest = readShotManifest(projectDir, episode);
    if (!aspectRatio && manifest.aspect_ratio) effectiveAspect = manifest.aspect_ratio;
    if (manifest.target_fps) manifestTargetFps = manifest.target_fps;

    if (!clipPaths || clipPaths.length === 0) {
      resolvedClips = manifest.shots
        .map((s) => s.edited_clip_path || s.clip_path)
        .filter((p) => Boolean(p) && fs.existsSync(p));
    }
  }

  if (clipPaths && clipPaths.length > 0) {
    resolvedClips = clipPaths.map((p) => path.resolve(p));
  }

  if (resolvedClips.length === 0) {
    throw new Error("No valid video clips found to render. Ensure clips exist on disk or pass clip_paths.");
  }

  for (const clip of resolvedClips) {
    if (!fs.existsSync(clip)) {
      throw new Error(`Clip file does not exist: ${clip}`);
    }
  }

  // Prefer native source FPS (typically 24fps from Muse Video 2) to avoid 24->30 frame duplication judder
  if (!effectiveFps) {
    if (matchSourceFps) {
      const firstProbe = await probeMedia(resolvedClips[0]).catch(() => null);
      const firstVideo = (firstProbe?.streams || []).find((s) => s.codec_type === "video");
      const srcFps = parseFrameRate(firstVideo?.r_frame_rate || firstVideo?.avg_frame_rate);
      if (srcFps && srcFps >= 12 && srcFps <= 60) {
        effectiveFps = srcFps;
      }
    }
    if (!effectiveFps) {
      effectiveFps = manifestTargetFps || 24;
    }
  }

  const absBgm = bgmPath ? path.resolve(bgmPath) : null;
  if (absBgm && !fs.existsSync(absBgm)) {
    throw new Error(`BGM audio file not found: ${absBgm}`);
  }

  const dims = RESOLUTION_MAP[effectiveAspect] || RESOLUTION_MAP["9:16"];
  const targetOut = outputPath
    ? path.resolve(outputPath)
    : episodePaths
      ? path.join(episodePaths.finalDir, `${formatEpisodeTag(episodePaths.episodeNumber)}_final_${Date.now()}.mp4`)
      : path.join(process.cwd(), `muse_final_${Date.now()}.mp4`);
  fs.mkdirSync(path.dirname(targetOut), { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-render-"));
  const normalizedClips = [];
  const clipDurations = [];

  try {
    // Step 1: Normalize every clip to uniform dimensions, fps, pix_fmt, and stereo 48kHz audio
    for (let i = 0; i < resolvedClips.length; i += 1) {
      const src = resolvedClips[i];
      const normPath = path.join(tmpDir, `clip_${String(i).padStart(3, "0")}.mp4`);
      const withAudio = await hasAudioStream(src);
      const vf = `scale=${dims.width}:${dims.height}:flags=lanczos:force_original_aspect_ratio=decrease:out_color_matrix=bt709,pad=${dims.width}:${dims.height}:(ow-iw)/2:(oh-ih)/2:color=black,fps=${effectiveFps},setsar=1,settb=AVTB`;

      const args = ["-y", "-i", src];
      if (!withAudio) {
        args.push("-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000");
      }
      args.push("-vf", vf);
      if (withAudio) {
        if (normalizeAudio) {
          args.push("-af", "loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000");
        } else {
          args.push("-af", "aresample=48000");
        }
        args.push("-map", "0:v:0", "-map", "0:a:0");
      } else {
        args.push("-map", "0:v:0", "-map", "1:a:0", "-shortest");
      }
      args.push(
        "-c:v", "libx264",
        "-preset", "medium",
        "-crf", String(crf),
        "-pix_fmt", "yuv420p",
        "-colorspace", "bt709",
        "-color_trc", "bt709",
        "-color_primaries", "bt709",
        "-c:a", "aac",
        "-b:a", "192k",
        "-ac", "2",
        "-ar", "48000",
        normPath
      );
      await runFfmpeg(args);
      normalizedClips.push(normPath);
      const probed = await probeMedia(normPath);
      clipDurations.push(Number(probed?.format?.duration || 0));
    }

    // Step 2: Concatenate clips (hard cut or smooth xfade + acrossfade)
    const minDur = Math.min(...clipDurations);
    const useXfade =
      transition !== "none" &&
      normalizedClips.length > 1 &&
      transitionSec > 0 &&
      minDur > transitionSec * 2.2;
    const effectiveTransitionSec = useXfade ? transitionSec : 0;

    const assembledPath = path.join(tmpDir, "assembled.mp4");

    if (useXfade) {
      const args = ["-y"];
      for (const clip of normalizedClips) {
        args.push("-i", clip);
      }
      const vFilters = [];
      const aFilters = [];
      let cumulative = clipDurations[0];
      let prevV = "[0:v]";
      let prevA = "[0:a]";

      for (let i = 1; i < normalizedClips.length; i += 1) {
        const offset = Math.max(0.05, cumulative - effectiveTransitionSec);
        const nextV = i === normalizedClips.length - 1 ? "[vout]" : `[vx${i}]`;
        const nextA = i === normalizedClips.length - 1 ? "[aout]" : `[ax${i}]`;
        vFilters.push(`${prevV}[${i}:v]xfade=transition=${transition}:duration=${effectiveTransitionSec.toFixed(3)}:offset=${offset.toFixed(3)}${nextV}`);
        aFilters.push(`${prevA}[${i}:a]acrossfade=d=${effectiveTransitionSec.toFixed(3)}:c1=tri:c2=tri${nextA}`);
        prevV = nextV;
        prevA = nextA;
        cumulative = offset + clipDurations[i];
      }

      args.push(
        "-filter_complex", `${vFilters.join(";")};${aFilters.join(";")}`,
        "-map", "[vout]",
        "-map", "[aout]",
        "-c:v", "libx264",
        "-preset", "medium",
        "-crf", String(crf),
        "-pix_fmt", "yuv420p",
        "-colorspace", "bt709",
        "-color_trc", "bt709",
        "-color_primaries", "bt709",
        "-c:a", "aac",
        "-b:a", "192k",
        "-movflags", "+faststart",
        assembledPath
      );
      await runFfmpeg(args);
    } else if (normalizedClips.length === 1) {
      fs.copyFileSync(normalizedClips[0], assembledPath);
    } else {
      const listFile = path.join(tmpDir, "concat.txt");
      const listBody = normalizedClips.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join("\n");
      fs.writeFileSync(listFile, `${listBody}\n`, "utf8");
      await runFfmpeg([
        "-y",
        "-f", "concat",
        "-safe", "0",
        "-i", listFile,
        "-c", "copy",
        "-movflags", "+faststart",
        assembledPath,
      ]);
    }

    // Step 3: Optional BGM mixing with automatic sidechain ducking under dialogue
    let workingVideo = assembledPath;
    if (absBgm) {
      const mixedPath = path.join(tmpDir, "mixed_bgm.mp4");
      const clampedVol = Math.max(0.02, Math.min(1.0, Number(bgmVolume || 0.18)));
      const bgmFilter = bgmDucking
        ? `[1:a]volume=${clampedVol.toFixed(3)},aresample=48000[bgm];[0:a]asplit=2[voice][sc];[bgm][sc]sidechaincompress=threshold=0.04:ratio=6:attack=25:release=300[ducked];[voice][ducked]amix=inputs=2:duration=first:dropout_transition=2,loudnorm=I=-14:TP=-1.5:LRA=11[aout]`
        : `[1:a]volume=${clampedVol.toFixed(3)},aresample=48000[bgm];[0:a][bgm]amix=inputs=2:duration=first:dropout_transition=2,loudnorm=I=-14:TP=-1.5:LRA=11[aout]`;

      await runFfmpeg([
        "-y",
        "-i", workingVideo,
        "-stream_loop", "-1",
        "-i", absBgm,
        "-filter_complex", bgmFilter,
        "-map", "0:v:0",
        "-map", "[aout]",
        "-c:v", "copy",
        "-c:a", "aac",
        "-b:a", "192k",
        "-shortest",
        "-movflags", "+faststart",
        mixedPath,
      ]);
      workingVideo = mixedPath;
    }

    // Step 4: Optional subtitle burn-in (SRT / explicit cues / auto-built from project manifest)
    let subtitleResult = null;
    const shouldBurnSubs = Boolean(burnSubtitles || srtPath || (subtitleCues && subtitleCues.length > 0));
    if (shouldBurnSubs) {
      let cues = subtitleCues;
      if (!cues || cues.length === 0) {
        if (srtPath) {
          cues = parseSrtFile(srtPath);
        } else if (projectDir) {
          cues = await buildSubtitlesFromManifest(projectDir, {
            episode,
            transitionSec: effectiveTransitionSec,
            maxCharsPerLine: effectiveAspect === "9:16" ? 15 : 22,
          });
        }
      }
      if (cues && cues.length > 0) {
        subtitleResult = await burnSubtitlesToVideo({
          videoPath: workingVideo,
          cues,
          outputPath: targetOut,
          aspectRatio: effectiveAspect,
          style: subtitleStyle,
          crf,
        });
      } else {
        fs.copyFileSync(workingVideo, targetOut);
      }
    } else {
      fs.copyFileSync(workingVideo, targetOut);
    }

    const probe = await probeMedia(targetOut);
    const durationSec = Number(probe?.format?.duration || 0);

    if (projectDir) {
      await upsertShots(projectDir, { episode, finalOutput: targetOut });
    }

    return {
      outputPath: targetOut,
      clipCount: resolvedClips.length,
      clips: resolvedClips,
      aspectRatio: effectiveAspect,
      resolution: `${dims.width}x${dims.height}`,
      fps: effectiveFps,
      transition: useXfade ? transition : "none",
      transitionSec: effectiveTransitionSec,
      bgmMixed: Boolean(absBgm),
      subtitles: subtitleResult ? { srtPath: subtitleResult.srtPath, cueCount: subtitleResult.cueCount } : null,
      durationSec: Number(durationSec.toFixed(2)),
      bytes: fs.statSync(targetOut).size,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
