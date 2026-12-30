import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import { loadAccountsConfig, sanitizeFileSegment } from "./config.mjs";
import { readShotManifest, resolveProjectDir } from "./project.mjs";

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
    return await execFileAsync("ffmpeg", args, { maxBuffer: 30 * 1024 * 1024 });
  } catch (err) {
    throw new Error(`ffmpeg failed: ${err.stderr || err.message}`);
  }
}

export async function probeVideoInfo(filePath) {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Media file not found: ${abs}`);
  }
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error",
    "-show_format",
    "-show_streams",
    "-of", "json",
    abs,
  ]);
  const info = JSON.parse(stdout);
  const vStream = (info.streams || []).find((s) => s.codec_type === "video");
  const aStream = (info.streams || []).find((s) => s.codec_type === "audio");
  return {
    path: abs,
    durationSec: Number(Number(info.format?.duration || 0).toFixed(2)),
    bytes: Number(info.format?.size || fs.statSync(abs).size),
    video: vStream
      ? {
          codec: vStream.codec_name,
          width: vStream.width,
          height: vStream.height,
          fps: vStream.r_frame_rate,
        }
      : null,
    audio: aStream
      ? {
          codec: aStream.codec_name,
          sampleRate: Number(aStream.sample_rate || 0),
          channels: aStream.channels,
        }
      : null,
  };
}

/**
 * Generate a 3x2 (or custom cols x rows) visual QC contact sheet PNG from a video clip
 * so the director agent can inspect facial/wardrobe consistency and motion artifacts with read_file.
 */
export async function inspectClipContactSheet(videoPath, outputImagePath, { cols = 3, rows = 2, tileWidth = 360 } = {}) {
  const info = await probeVideoInfo(videoPath);
  const totalFrames = cols * rows;
  const duration = Math.max(0.2, info.durationSec);
  const outPath = outputImagePath
    ? path.resolve(outputImagePath)
    : path.join(path.dirname(info.path), `${sanitizeFileSegment(path.basename(info.path, path.extname(info.path)))}_qc_sheet.png`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-qc-"));
  try {
    const frameFiles = [];
    for (let i = 0; i < totalFrames; i += 1) {
      const ratio = totalFrames === 1 ? 0.5 : i / (totalFrames - 1);
      // Avoid seeking right at EOF where ffmpeg may produce 0 frames
      const ts = Math.max(0, Math.min(duration - 0.08, duration * ratio));
      const framePath = path.join(tmpDir, `f_${String(i).padStart(2, "0")}.png`);
      await runFfmpeg([
        "-y",
        "-ss", ts.toFixed(3),
        "-i", info.path,
        "-frames:v", "1",
        "-vf", `scale=${tileWidth}:-2:flags=lanczos`,
        framePath,
      ]).catch(async () => {
        // Fallback to first frame if EOF seek fails on ultra-short clips
        await runFfmpeg([
          "-y",
          "-i", info.path,
          "-frames:v", "1",
          "-vf", `scale=${tileWidth}:-2:flags=lanczos`,
          framePath,
        ]);
      });
      if (fs.existsSync(framePath)) {
        frameFiles.push(framePath);
      }
    }

    if (frameFiles.length === 0) {
      throw new Error(`Could not extract any inspection frames from ${info.path}`);
    }

    await runFfmpeg([
      "-y",
      "-i", path.join(tmpDir, "f_%02d.png"),
      "-vf", `tile=${cols}x${rows}:padding=8:margin=8:color=0x111111`,
      "-frames:v", "1",
      outPath,
    ]);

    return {
      ...info,
      contactSheetPath: outPath,
      framesExtracted: frameFiles.length,
      grid: `${cols}x${rows}`,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function formatSrtTimestamp(seconds) {
  const msTotal = Math.max(0, Math.round(seconds * 1000));
  const hrs = Math.floor(msTotal / 3600000);
  const mins = Math.floor((msTotal % 3600000) / 60000);
  const secs = Math.floor((msTotal % 60000) / 1000);
  const ms = msTotal % 1000;
  return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

export function writeSrtFile(cues, outPath) {
  const abs = path.resolve(outPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const blocks = cues.map((cue, idx) => {
    const start = formatSrtTimestamp(cue.start);
    const end = formatSrtTimestamp(cue.end);
    return `${idx + 1}\n${start} --> ${end}\n${String(cue.text || "").trim()}`;
  });
  fs.writeFileSync(abs, `${blocks.join("\n\n")}\n`, "utf8");
  return abs;
}

function parseSrtTimeToSec(str) {
  const m = String(str).trim().match(/^(\d+):(\d+):(\d+)[,.](\d+)$/);
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
}

export function parseSrtFile(srtPath) {
  const abs = path.resolve(srtPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`SRT file not found: ${abs}`);
  }
  const content = fs.readFileSync(abs, "utf8").replace(/\r\n/g, "\n").trim();
  if (!content) return [];
  const cues = [];
  for (const block of content.split(/\n{2,}/)) {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    const timeLineIdx = lines.findIndex((l) => l.includes("-->"));
    if (timeLineIdx === -1) continue;
    const [startStr, endStr] = lines[timeLineIdx].split("-->");
    const text = lines.slice(timeLineIdx + 1).join("\n").trim();
    if (!text) continue;
    const start = parseSrtTimeToSec(startStr);
    const end = parseSrtTimeToSec(endStr);
    if (end > start) {
      cues.push({ start: Number(start.toFixed(3)), end: Number(end.toFixed(3)), text });
    }
  }
  return cues;
}

function splitDialogueSentences(text, maxChars = 16) {
  const cleaned = String(text || "").replace(/\s+/g, " ").trim();
  if (!cleaned) return [];
  const rawParts = cleaned
    .split(/(?<=[。！？!?；;…\n])|(?<=,)\s+|(?<=，)/)
    .map((s) => s.replace(/^["“”'‘’\s]+|["“”'‘’\s]+$/g, "").trim())
    .filter(Boolean);

  const chunks = [];
  for (const part of rawParts) {
    if (part.length <= maxChars) {
      chunks.push(part);
    } else {
      for (let i = 0; i < part.length; i += maxChars) {
        chunks.push(part.slice(i, i + maxChars));
      }
    }
  }
  return chunks;
}

/**
 * Build timed subtitle cues from shot-manifest.json dialogues using actual clip durations (accounting for xfade overlap).
 */
export async function buildSubtitlesFromManifest(projectNameOrPath, { transitionSec = 0, maxCharsPerLine = 16 } = {}) {
  const projectDir = resolveProjectDir(projectNameOrPath);
  const manifest = readShotManifest(projectDir);
  const cues = [];
  let cursor = 0;

  for (let i = 0; i < manifest.shots.length; i += 1) {
    const shot = manifest.shots[i];
    const clipPath = shot.edited_clip_path || shot.clip_path;
    let duration = Number(shot.duration_sec || 0);
    if (clipPath && fs.existsSync(clipPath)) {
      const probed = await probeVideoInfo(clipPath).catch(() => null);
      if (probed && probed.durationSec > 0) {
        duration = probed.durationSec;
      }
    }
    if (duration <= 0) continue;

    const effectiveStart = i === 0 ? 0 : Math.max(0, cursor - transitionSec);
    const dialogue = String(shot.dialogue || "").trim();
    if (dialogue) {
      const pieces = splitDialogueSentences(dialogue, maxCharsPerLine);
      const totalChars = pieces.reduce((acc, s) => acc + Math.max(1, s.length), 0);
      const padStart = Math.min(0.25, duration * 0.08);
      const usableDuration = Math.max(0.4, duration - padStart * 2);
      let subCursor = effectiveStart + padStart;
      for (const piece of pieces) {
        const segDur = (usableDuration * Math.max(1, piece.length)) / totalChars;
        cues.push({
          start: Number(subCursor.toFixed(3)),
          end: Number((subCursor + Math.max(0.35, segDur - 0.05)).toFixed(3)),
          text: piece,
          shot_id: shot.shot_id,
        });
        subCursor += segDur;
      }
    }
    cursor = effectiveStart + duration;
  }
  return cues;
}

/**
 * Optional local offline speech-to-text using whisper-cli (whisper.cpp) if installed on the user's Mac.
 */
export async function transcribeWithWhisper(videoPath, { modelPath, language = "zh", outputSrtPath } = {}) {
  const absVideo = path.resolve(videoPath);
  if (!fs.existsSync(absVideo)) {
    throw new Error(`Video not found: ${absVideo}`);
  }
  let bin = null;
  for (const candidate of ["whisper-cli", "whisper"]) {
    try {
      const { stdout } = await execFileAsync("which", [candidate]);
      if (stdout.trim()) {
        bin = candidate;
        break;
      }
    } catch {
      // keep checking
    }
  }
  if (!bin) {
    throw new Error(
      "Local whisper-cli is not installed. Either install it via `brew install whisper-cpp`, or omit use_whisper to generate subtitles directly from shot-manifest.json / custom cues."
    );
  }
  if (bin === "whisper-cli" && !modelPath) {
    throw new Error("whisper-cli requires model_path (e.g. path to ggml-base.bin or ggml-medium.bin).");
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-whisper-"));
  const wavPath = path.join(tmpDir, "audio.wav");
  const outPrefix = path.join(tmpDir, "transcript");
  try {
    await runFfmpeg(["-y", "-i", absVideo, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavPath]);
    if (bin === "whisper-cli") {
      await execFileAsync(bin, ["-m", path.resolve(modelPath), "-f", wavPath, "-l", language, "-osrt", "-of", outPrefix], {
        maxBuffer: 20 * 1024 * 1024,
      });
    } else {
      await execFileAsync(bin, [wavPath, "--language", language, "--output_format", "srt", "--output_dir", tmpDir], {
        maxBuffer: 20 * 1024 * 1024,
      });
    }
    const producedSrt = fs.existsSync(`${outPrefix}.srt`) ? `${outPrefix}.srt` : path.join(tmpDir, "audio.srt");
    if (!fs.existsSync(producedSrt)) {
      throw new Error("Whisper finished without creating an .srt file.");
    }
    const cues = parseSrtFile(producedSrt);
    const finalSrt = outputSrtPath
      ? path.resolve(outputSrtPath)
      : path.join(path.dirname(absVideo), `${path.basename(absVideo, path.extname(absVideo))}.srt`);
    writeSrtFile(cues, finalSrt);
    return { srtPath: finalSrt, cues };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/\n/g, "<br/>");
}

/**
 * Render crisp CJK-safe transparent PNG subtitle overlays via local headless Chrome (bypasses missing libass/libfreetype in Homebrew ffmpeg).
 */
async function renderSubtitleOverlayPngs(cues, { width, height, aspectRatio, outDir, style = {} }) {
  const cfg = loadAccountsConfig();
  const isVertical = height > width || aspectRatio === "9:16" || aspectRatio === "3:4";
  const fontSize = style.fontSize || (isVertical ? 54 : 44);
  // Keep vertical captions well above Douyin / Xiaohongshu / Reels bottom UI controls
  const bottomMarginPx = style.bottomMarginPx ?? (isVertical ? Math.round(height * 0.19) : Math.round(height * 0.08));
  const maxBoxWidthPx = Math.round(width * (isVertical ? 0.86 : 0.8));
  const textColor = style.textColor || "#FFFFFF";
  const strokeColor = style.strokeColor || "#000000";
  const bgColor = style.bgColor || "rgba(0, 0, 0, 0.42)";

  const browser = await chromium.launch({
    channel: cfg.chrome_channel || "chrome",
    headless: true,
    args: ["--no-sandbox", "--disable-gpu"],
  });

  const pngPaths = [];
  try {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    for (let i = 0; i < cues.length; i += 1) {
      const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${width}px;
    height: ${height}px;
    background: transparent;
    overflow: hidden;
    font-family: "PingFang SC", "Hiragino Sans GB", "STHeiti", "Helvetica Neue", Arial, sans-serif;
  }
  .stage {
    position: relative;
    width: 100%;
    height: 100%;
    display: flex;
    align-items: flex-end;
    justify-content: center;
    padding-bottom: ${bottomMarginPx}px;
  }
  .caption {
    max-width: ${maxBoxWidthPx}px;
    padding: 12px 24px;
    border-radius: 14px;
    background: ${bgColor};
    color: ${textColor};
    font-size: ${fontSize}px;
    font-weight: 700;
    line-height: 1.35;
    text-align: center;
    letter-spacing: 0.5px;
    -webkit-text-stroke: 2px ${strokeColor};
    paint-order: stroke fill;
    text-shadow: 0 3px 10px rgba(0, 0, 0, 0.85);
    word-break: break-word;
  }
</style>
</head>
<body>
  <div class="stage"><div class="caption">${escapeHtml(cues[i].text)}</div></div>
</body>
</html>`;
      await page.setContent(html, { waitUntil: "load" });
      const pngPath = path.join(outDir, `sub_${String(i).padStart(4, "0")}.png`);
      await page.screenshot({ path: pngPath, omitBackground: true });
      pngPaths.push(pngPath);
    }
    return pngPaths;
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * Burn styled subtitles onto an MP4 using FFmpeg native overlay filter (works without libass/drawtext).
 */
export async function burnSubtitlesToVideo({
  videoPath,
  cues,
  outputPath,
  aspectRatio,
  style = {},
  crf = 18,
  saveSrtPath,
}) {
  const info = await probeVideoInfo(videoPath);
  if (!info.video) {
    throw new Error(`No video stream found in ${info.path}`);
  }
  const validCues = (cues || []).filter((c) => c && c.text && Number(c.end) > Number(c.start));
  if (validCues.length === 0) {
    throw new Error("No valid subtitle cues provided (each cue needs start < end and non-empty text).");
  }

  const width = info.video.width || RESOLUTION_MAP[aspectRatio || "9:16"].width;
  const height = info.video.height || RESOLUTION_MAP[aspectRatio || "9:16"].height;
  const targetOut = outputPath
    ? path.resolve(outputPath)
    : path.join(path.dirname(info.path), `${path.basename(info.path, path.extname(info.path))}_subtitled.mp4`);
  fs.mkdirSync(path.dirname(targetOut), { recursive: true });

  const srtOut = saveSrtPath
    ? path.resolve(saveSrtPath)
    : path.join(path.dirname(targetOut), `${path.basename(targetOut, path.extname(targetOut))}.srt`);
  writeSrtFile(validCues, srtOut);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-subs-"));
  try {
    const pngPaths = await renderSubtitleOverlayPngs(validCues, {
      width,
      height,
      aspectRatio: aspectRatio || (height > width ? "9:16" : "16:9"),
      outDir: tmpDir,
      style,
    });

    // Apply in chunks of 25 overlays per FFmpeg pass to stay fast and avoid huge filter graphs
    const CHUNK_SIZE = 25;
    let currentInput = info.path;
    for (let offset = 0; offset < validCues.length; offset += CHUNK_SIZE) {
      const sliceCues = validCues.slice(offset, offset + CHUNK_SIZE);
      const slicePngs = pngPaths.slice(offset, offset + CHUNK_SIZE);
      const isLast = offset + CHUNK_SIZE >= validCues.length;
      const passOut = isLast ? targetOut : path.join(tmpDir, `pass_${offset}.mp4`);

      const args = ["-y", "-i", currentInput];
      for (const png of slicePngs) {
        args.push("-i", png);
      }

      const filters = [];
      let prevLabel = "[0:v]";
      for (let j = 0; j < sliceCues.length; j += 1) {
        const inputIdx = j + 1;
        const outLabel = j === sliceCues.length - 1 ? "[vout]" : `[v${j}]`;
        const start = Number(sliceCues[j].start).toFixed(3);
        const end = Number(sliceCues[j].end).toFixed(3);
        filters.push(`${prevLabel}[${inputIdx}:v]overlay=0:0:enable='between(t,${start},${end})'${outLabel}`);
        prevLabel = outLabel;
      }

      args.push(
        "-filter_complex", filters.join(";"),
        "-map", "[vout]",
        "-map", "0:a?",
        "-c:v", "libx264",
        "-preset", "medium",
        "-crf", String(crf),
        "-pix_fmt", "yuv420p",
        "-c:a", "copy",
        "-movflags", "+faststart",
        passOut
      );
      await runFfmpeg(args);
      currentInput = passOut;
    }

    const finalInfo = await probeVideoInfo(targetOut);
    return {
      outputPath: targetOut,
      srtPath: srtOut,
      cueCount: validCues.length,
      resolution: `${finalInfo.video.width}x${finalInfo.video.height}`,
      durationSec: finalInfo.durationSec,
      bytes: finalInfo.bytes,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
