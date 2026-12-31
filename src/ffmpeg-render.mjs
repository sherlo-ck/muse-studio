import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { resolveBinary } from "./config.mjs";
import { formatEpisodeTag, readShotManifest, resolveEpisodePaths, resolveProjectDir, upsertShots } from "./project.mjs";
import {
  buildSubtitlesFromManifest,
  burnSubtitlesToVideo,
  parseSrtFile,
  renderTitleBannerOverlayPng,
} from "./subtitle-engine.mjs";

const execFileAsync = promisify(execFile);
const FFMPEG_BIN = resolveBinary("ffmpeg");
const FFPROBE_BIN = resolveBinary("ffprobe");

const RESOLUTION_MAP = {
  "9:16": { width: 1080, height: 1920 },
  "16:9": { width: 1920, height: 1080 },
  "1:1": { width: 1080, height: 1080 },
  "4:3": { width: 1440, height: 1080 },
  "3:4": { width: 1080, height: 1440 },
  "21:9": { width: 2520, height: 1080 },
};

const ALLOWED_TRANSITIONS = new Set(["none", "fade", "dissolve", "wipeleft", "wiperight", "smoothleft", "smoothright"]);
const ALLOWED_VERTICAL_BG = new Set(["blur", "black"]);

async function runFfmpeg(args) {
  try {
    const { stdout, stderr } = await execFileAsync(FFMPEG_BIN, args, { maxBuffer: 30 * 1024 * 1024 });
    return { stdout, stderr };
  } catch (err) {
    const detail = err.stderr || err.message;
    throw new Error(`ffmpeg failed: ${detail}`);
  }
}

async function hasAudioStream(filePath) {
  try {
    const { stdout } = await execFileAsync(FFPROBE_BIN, [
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
  const { stdout } = await execFileAsync(FFPROBE_BIN, [
    "-v", "error",
    "-show_format",
    "-show_streams",
    "-of", "json",
    filePath,
  ]);
  return JSON.parse(stdout);
}

async function measureFrameBlurScore(imagePath) {
  try {
    const { stderr } = await runFfmpeg([
      "-hide_banner",
      "-i", imagePath,
      "-vf", "blurdetect",
      "-f", "null",
      "-",
    ]);
    const match = stderr.match(/blur\s+mean:\s*([0-9]+(?:\.[0-9]+)?)/i);
    if (match) {
      return Number(match[1]);
    }
  } catch {
    // Fallback below if blurdetect is unavailable
  }
  return null;
}

async function measureFrameEdgeSharpness(imagePath) {
  try {
    const { stdout, stderr } = await runFfmpeg([
      "-hide_banner",
      "-i", imagePath,
      "-vf", "convolution=0 1 0 1 -4 1 0 1 0:0 1 0 1 -4 1 0 1 0:0 1 0 1 -4 1 0 1 0:0 1 0 1 -4 1 0 1 0,signalstats,metadata=print:file=-",
      "-f", "null",
      "-",
    ]);
    const combined = `${stdout || ""}\n${stderr || ""}`;
    const match = combined.match(/lavfi\.signalstats\.YAVG=([0-9]+(?:\.[0-9]+)?)/i);
    if (match) {
      return Number(match[1]);
    }
  } catch {
    // Ignore fallback failure
  }
  return null;
}

async function measureFrameLumaMean(imagePath) {
  try {
    const { stdout, stderr } = await runFfmpeg([
      "-hide_banner",
      "-i", imagePath,
      "-vf", "signalstats,metadata=print:file=-",
      "-f", "null",
      "-",
    ]);
    const combined = `${stdout || ""}\n${stderr || ""}`;
    const match = combined.match(/lavfi\.signalstats\.YAVG=([0-9]+(?:\.[0-9]+)?)/i);
    if (match) {
      return Number(match[1]);
    }
  } catch {
    // Ignore
  }
  return null;
}

/**
 * Extract the sharpest non-black frame from the final tail window of a video clip
 * (inspired by multi-frame tail auditing) for cleaner Muse Video 2 clip continuation.
 * Falls back cleanly to exact last-frame extraction if needed or when `smartSelect: false`.
 */
export async function extractLastFrame(
  videoPath,
  outputImagePath,
  { smartSelect = true, tailWindowSec = 0.45, candidateCount = 5 } = {}
) {
  const absVideo = path.resolve(videoPath);
  if (!fs.existsSync(absVideo)) {
    throw new Error(`Video not found: ${absVideo}`);
  }
  const outPath = outputImagePath
    ? path.resolve(outputImagePath)
    : path.join(path.dirname(absVideo), `${path.basename(absVideo, path.extname(absVideo))}_last_frame.png`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  if (smartSelect) {
    const probed = await probeMedia(absVideo).catch(() => null);
    const duration = Number(probed?.format?.duration || 0);
    if (duration > 0.35) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-tailframe-"));
      try {
        const safeCount = Math.max(2, Math.min(8, Number(candidateCount) || 5));
        const windowLen = Math.min(Math.max(0.16, Number(tailWindowSec) || 0.45), duration * 0.3);
        const startTs = Math.max(0, duration - windowLen);
        const endTs = Math.max(startTs, duration - 0.04);
        const candidates = [];

        for (let i = 0; i < safeCount; i += 1) {
          const ratio = safeCount === 1 ? 1 : i / (safeCount - 1);
          const ts = startTs + (endTs - startTs) * ratio;
          const candPath = path.join(tmpDir, `tail_${i}.png`);
          try {
            await runFfmpeg([
              "-y",
              "-ss", ts.toFixed(3),
              "-i", absVideo,
              "-frames:v", "1",
              "-q:v", "2",
              candPath,
            ]);
            if (fs.existsSync(candPath) && fs.statSync(candPath).size > 0) {
              const bytes = fs.statSync(candPath).size;
              const blur = await measureFrameBlurScore(candPath);
              const luma = await measureFrameLumaMean(candPath);
              const edge = blur === null ? await measureFrameEdgeSharpness(candPath) : null;
              candidates.push({
                index: i,
                tsSec: Number(ts.toFixed(3)),
                path: candPath,
                bytes,
                blur,
                edge,
                luma,
                isNearBlack: luma !== null && luma < 12,
              });
            }
          } catch {
            // Skip unreadable seek point
          }
        }

        if (candidates.length > 0) {
          const nonBlack = candidates.filter((c) => !c.isNearBlack);
          const textured = nonBlack.filter((c) => c.blur === null || c.blur > 0.001);
          const pool = textured.length > 0 ? textured : nonBlack.length > 0 ? nonBlack : candidates;

          // Score candidates: prefer lower positive blurdetect score (sharper), with slight recency tie-break
          pool.sort((a, b) => {
            const validBlurA = a.blur !== null && a.blur > 0.001;
            const validBlurB = b.blur !== null && b.blur > 0.001;
            if (validBlurA && validBlurB) {
              const scoreA = a.blur - a.index * 0.02;
              const scoreB = b.blur - b.index * 0.02;
              return scoreA - scoreB;
            }
            if (a.edge !== null && b.edge !== null) {
              return b.edge - a.edge;
            }
            return b.bytes - a.bytes;
          });

          const best = pool[0];
          fs.copyFileSync(best.path, outPath);
          return {
            videoPath: absVideo,
            framePath: outPath,
            bytes: fs.statSync(outPath).size,
            strategy: "sharpest_tail_frame",
            candidatesEvaluated: candidates.length,
            selectedTimestampSec: best.tsSec,
            blurScore: best.blur,
            lumaMean: best.luma,
          };
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  }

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
          strategy: "fallback_eof_frame",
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
 * Derive a crisp 9:16 (1080x1920) vertical spinoff from a 16:9 widescreen video at zero Muse quota cost:
 * keeps the full uncropped 16:9 picture in the visual center (y=580..1188), fills top/bottom with
 * dynamic synchronized Gaussian blur (or cinema letterbox black), optional top CJK title banner,
 * and optional synced CJK captions placed cleanly just below the widescreen frame (above platform dead zones).
 */
export async function exportVerticalSpinoff({
  videoPath,
  outputPath,
  bgStyle = "blur",
  blurSigma = 28,
  title = "",
  subtitle = "",
  cues = null,
  srtPath = null,
  subtitleStyle = {},
  crf = 18,
}) {
  const absVideo = path.resolve(videoPath);
  if (!fs.existsSync(absVideo)) {
    throw new Error(`Source video not found: ${absVideo}`);
  }
  const safeBgStyle = ALLOWED_VERTICAL_BG.has(bgStyle) ? bgStyle : "blur";
  const safeSigma = Math.max(4, Math.min(60, Number(blurSigma) || 28));

  const targetOut = outputPath
    ? path.resolve(outputPath)
    : path.join(path.dirname(absVideo), `${path.basename(absVideo, path.extname(absVideo))}_vertical.mp4`);
  fs.mkdirSync(path.dirname(targetOut), { recursive: true });

  const resolvedCues =
    Array.isArray(cues) && cues.length > 0 ? cues : srtPath ? parseSrtFile(srtPath) : [];
  const srcProbe = await probeMedia(absVideo).catch(() => null);
  const srcVideoStream = (srcProbe?.streams || []).find((s) => s.codec_type === "video");
  const srcFps = parseFrameRate(srcVideoStream?.r_frame_rate || srcVideoStream?.avg_frame_rate) || 24;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-vertical-"));
  try {
    const W = 1080;
    const H = 1920;
    const fgH = 608; // exact 16:9 height for 1080 width (even integer)
    const fgY = 580; // leaves 580px top for title banner and 732px bottom for captions + platform UI

    const bannerPng =
      String(title || "").trim() || String(subtitle || "").trim()
        ? await renderTitleBannerOverlayPng({
            width: W,
            height: H,
            title,
            subtitle,
            topMarginPx: 230,
            outPath: path.join(tmpDir, "title_banner.png"),
          })
        : null;

    const baseVerticalPath = resolvedCues.length > 0 ? path.join(tmpDir, "vertical_base.mp4") : targetOut;

    const args = ["-y", "-i", absVideo];
    if (bannerPng) {
      args.push("-i", bannerPng);
    }

    const bgChain =
      safeBgStyle === "blur"
        ? `[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos:out_color_matrix=bt709,crop=${W}:${H},gblur=sigma=${safeSigma},eq=brightness=-0.12:saturation=0.85[bg]`
        : `color=c=black:s=${W}x${H}:r=${srcFps}[bg]`;

    const fgChain = `[0:v]scale=${W}:${fgH}:force_original_aspect_ratio=decrease:flags=lanczos:out_color_matrix=bt709,pad=${W}:${fgH}:(ow-iw)/2:(oh-ih)/2:color=black[fg]`;
    const compChain = bannerPng
      ? `[bg][fg]overlay=0:${fgY}:shortest=1[mid];[mid][1:v]overlay=0:0[vout]`
      : `[bg][fg]overlay=0:${fgY}:shortest=1[vout]`;

    args.push(
      "-filter_complex", `${bgChain};${fgChain};${compChain}`,
      "-map", "[vout]",
      "-map", "0:a?",
      "-c:v", "libx264",
      "-preset", "medium",
      "-crf", String(crf),
      "-pix_fmt", "yuv420p",
      "-colorspace", "bt709",
      "-color_trc", "bt709",
      "-color_primaries", "bt709",
      "-c:a", "copy",
      "-movflags", "+faststart",
      baseVerticalPath
    );
    await runFfmpeg(args);

    let subtitleResult = null;
    if (resolvedCues.length > 0) {
      // Place captions just below the 16:9 frame (y ~ 1280-1430), well above the bottom 19% dead zone
      subtitleResult = await burnSubtitlesToVideo({
        videoPath: baseVerticalPath,
        cues: resolvedCues,
        outputPath: targetOut,
        aspectRatio: "9:16",
        style: {
          fontSize: 50,
          bottomMarginPx: 500,
          ...subtitleStyle,
        },
        crf,
      });
    }

    const probe = await probeMedia(targetOut);
    const vStream = (probe?.streams || []).find((s) => s.codec_type === "video");
    return {
      sourcePath: absVideo,
      outputPath: targetOut,
      bgStyle: safeBgStyle,
      resolution: `${vStream?.width || W}x${vStream?.height || H}`,
      fps: parseFrameRate(vStream?.r_frame_rate || vStream?.avg_frame_rate) || null,
      durationSec: Number(Number(probe?.format?.duration || 0).toFixed(2)),
      bytes: fs.statSync(targetOut).size,
      subtitles: subtitleResult ? { srtPath: subtitleResult.srtPath, cueCount: subtitleResult.cueCount } : null,
      titleApplied: Boolean(bannerPng),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Normalize, apply optional xfade transitions, optional BGM with sidechain ducking,
 * optional styled CJK subtitle burn-in, and optional 9:16 vertical spinoff export into distribution-ready MP4(s).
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
  exportVerticalSpinoff: shouldExportVertical = false,
  verticalBgStyle = "blur",
  verticalTitle = "",
  verticalSubtitle = "",
  verticalOutputPath = null,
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
    let resolvedCues = null;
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
      resolvedCues = cues && cues.length > 0 ? cues : null;
      if (resolvedCues) {
        subtitleResult = await burnSubtitlesToVideo({
          videoPath: workingVideo,
          cues: resolvedCues,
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

    // Step 5: Optional 9:16 vertical spinoff derived from clean unsubtitled workingVideo (zero double-caption overlap)
    let verticalSpinoffResult = null;
    if (shouldExportVertical) {
      let vertCues = resolvedCues;
      if (!vertCues && shouldBurnSubs && projectDir) {
        vertCues = await buildSubtitlesFromManifest(projectDir, {
          episode,
          transitionSec: effectiveTransitionSec,
          maxCharsPerLine: 15,
        }).catch(() => null);
      } else if (shouldBurnSubs && projectDir && effectiveAspect !== "9:16" && !subtitleCues && !srtPath) {
        // Re-wrap dialogue lines shorter for 9:16 vertical readability
        vertCues = await buildSubtitlesFromManifest(projectDir, {
          episode,
          transitionSec: effectiveTransitionSec,
          maxCharsPerLine: 15,
        }).catch(() => resolvedCues);
      }
      const defaultVertOut = path.join(
        path.dirname(targetOut),
        `${path.basename(targetOut, path.extname(targetOut))}_vertical.mp4`
      );
      const { bottomMarginPx: _ignoreLandscapeMargin, fontSize: _ignoreLandscapeFont, ...sharedVisualStyle } = subtitleStyle || {};
      verticalSpinoffResult = await exportVerticalSpinoff({
        videoPath: workingVideo,
        outputPath: verticalOutputPath || defaultVertOut,
        bgStyle: verticalBgStyle,
        title: verticalTitle,
        subtitle: verticalSubtitle,
        cues: vertCues,
        subtitleStyle: sharedVisualStyle,
        crf,
      });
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
      verticalSpinoff: verticalSpinoffResult,
      durationSec: Number(durationSec.toFixed(2)),
      bytes: fs.statSync(targetOut).size,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
