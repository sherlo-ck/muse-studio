import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { readShotManifest, resolveProjectDir, upsertShots } from "./project.mjs";

const execFileAsync = promisify(execFile);

const RESOLUTION_MAP = {
  "9:16": { width: 1080, height: 1920 },
  "16:9": { width: 1920, height: 1080 },
  "1:1": { width: 1080, height: 1080 },
  "4:3": { width: 1440, height: 1080 },
  "3:4": { width: 1080, height: 1440 },
  "21:9": { width: 2520, height: 1080 },
};

async function runFfmpeg(args) {
  try {
    const { stdout, stderr } = await execFileAsync("ffmpeg", args, { maxBuffer: 20 * 1024 * 1024 });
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

/**
 * Normalize and concatenate multiple clips into one distribution-ready MP4.
 */
export async function renderProject({
  project,
  clipPaths,
  outputPath,
  aspectRatio,
  fps,
  normalizeAudio = true,
  crf = 18,
}) {
  let resolvedClips = [];
  let effectiveAspect = aspectRatio || "9:16";
  let effectiveFps = fps || 30;
  let projectDir = null;

  if (project) {
    projectDir = resolveProjectDir(project);
    const manifest = readShotManifest(projectDir);
    if (!aspectRatio && manifest.aspect_ratio) effectiveAspect = manifest.aspect_ratio;
    if (!fps && manifest.target_fps) effectiveFps = manifest.target_fps;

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

  const dims = RESOLUTION_MAP[effectiveAspect] || RESOLUTION_MAP["9:16"];
  const targetOut = outputPath
    ? path.resolve(outputPath)
    : projectDir
      ? path.join(projectDir, "assets", "final", `final_${Date.now()}.mp4`)
      : path.join(process.cwd(), `muse_final_${Date.now()}.mp4`);
  fs.mkdirSync(path.dirname(targetOut), { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-render-"));
  const normalizedClips = [];

  try {
    // Step 1: Normalize every clip to uniform dimensions, fps, pix_fmt, and stereo 48kHz audio
    for (let i = 0; i < resolvedClips.length; i += 1) {
      const src = resolvedClips[i];
      const normPath = path.join(tmpDir, `clip_${String(i).padStart(3, "0")}.mp4`);
      const withAudio = await hasAudioStream(src);
      const vf = `scale=${dims.width}:${dims.height}:flags=lanczos:force_original_aspect_ratio=decrease,pad=${dims.width}:${dims.height}:(ow-iw)/2:(oh-ih)/2:color=black,fps=${effectiveFps},setsar=1`;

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
        "-c:a", "aac",
        "-b:a", "192k",
        "-ac", "2",
        "-ar", "48000",
        normPath
      );
      await runFfmpeg(args);
      normalizedClips.push(normPath);
    }

    // Step 2: Lossless stream-copy concat of uniformly encoded clips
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
      targetOut,
    ]);

    const probe = await probeMedia(targetOut);
    const durationSec = Number(probe?.format?.duration || 0);

    if (projectDir) {
      await upsertShots(projectDir, { finalOutput: targetOut });
    }

    return {
      outputPath: targetOut,
      clipCount: resolvedClips.length,
      clips: resolvedClips,
      aspectRatio: effectiveAspect,
      resolution: `${dims.width}x${dims.height}`,
      fps: effectiveFps,
      durationSec: Number(durationSec.toFixed(2)),
      bytes: fs.statSync(targetOut).size,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
