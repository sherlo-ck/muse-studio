import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { resolveBinary, sanitizeFileSegment } from "./config.mjs";
import { probeMedia } from "./ffmpeg-render.mjs";

const execFileAsync = promisify(execFile);
const FFMPEG_BIN = resolveBinary("ffmpeg");
const FFPROBE_BIN = resolveBinary("ffprobe");
const VOXCPM_BIN = resolveBinary("voxcpm");
const COLAB_BIN = resolveBinary("colab");

const ALLOWED_GPUS = new Set(["T4", "L4", "G4", "A100", "H100"]);
const ALLOWED_AUTH_MODES = new Set(["oauth2", "adc"]);
const ALLOWED_AUDIO_EXTS = new Set([".wav", ".mp3", ".m4a", ".flac", ".ogg", ".aac"]);
const ALLOWED_DEVICES = new Set(["auto", "mps", "cpu", "cuda"]);
const ALLOWED_TIMESTAMP_LEVELS = new Set(["segment", "word", "char"]);
const SAFE_LANG_RE = /^[a-zA-Z]{2,8}(?:[-_][a-zA-Z0-9]{2,8})?$/;

export function deriveVoiceoverSidecarPaths(targetWavPath) {
  const abs = path.resolve(targetWavPath);
  const dir = path.dirname(abs);
  const ext = path.extname(abs);
  const stem = ext ? path.basename(abs, ext) : path.basename(abs);
  return {
    tsJsonPath: path.join(dir, `${stem}.timestamps.json`),
    srtOutPath: path.join(dir, `${stem}.srt`),
  };
}

function pyBool(val) {
  return val ? "True" : "False";
}

function pyStr(val) {
  return JSON.stringify(String(val ?? ""))
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function safeFiniteNumber(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function sanitizeAudioExt(filePath) {
  const ext = path.extname(filePath || "").toLowerCase();
  return ALLOWED_AUDIO_EXTS.has(ext) ? ext : ".wav";
}

async function videoHasAudioStream(filePath) {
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

export function formatSrtTime(sec) {
  const msTotal = Math.max(0, Math.round((Number(sec) || 0) * 1000));
  const h = Math.floor(msTotal / 3600000);
  const m = Math.floor((msTotal % 3600000) / 60000);
  const s = Math.floor((msTotal % 60000) / 1000);
  const ms = msTotal % 1000;
  const pad = (n, len = 2) => String(n).padStart(len, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
}

/**
 * Group fine-grained word/char items into natural readable subtitle cues (split on punctuation,
 * pauses > 0.45s, or maxCharsPerLine) while preserving segment-level items verbatim.
 */
export function buildCuesFromTimestampsPayload(raw, { maxCharsPerLine = 15, pauseSplitSec = 0.45 } = {}) {
  const items = Array.isArray(raw?.items)
    ? raw.items
    : Array.isArray(raw?.segments)
      ? raw.segments
      : Array.isArray(raw)
        ? raw
        : [];
  if (items.length === 0) return [];

  const level = String(raw?.level || items[0]?.level || "segment").toLowerCase();
  const normalized = items
    .map((seg) => ({
      start: Number(seg.start ?? seg.start_sec ?? seg.begin),
      end: Number(seg.end ?? seg.end_sec ?? seg.finish),
      text: String(seg.text ?? seg.word ?? seg.token ?? "").trim(),
    }))
    .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end >= s.start && s.text.length > 0);

  if (normalized.length === 0) return [];
  if (level === "segment") return normalized;

  const grouped = [];
  let cur = null;
  const hardBreakRe = /[。！？!?；;，,、]$/;

  for (const item of normalized) {
    if (!cur) {
      cur = { start: item.start, end: item.end, text: item.text };
      continue;
    }
    const gap = item.start - cur.end;
    const needsSpace = /[a-zA-Z0-9]$/.test(cur.text) && /^[a-zA-Z0-9]/.test(item.text);
    const candidate = needsSpace ? `${cur.text} ${item.text}` : `${cur.text}${item.text}`;
    const shouldSplit =
      gap > pauseSplitSec ||
      hardBreakRe.test(cur.text) ||
      candidate.length > maxCharsPerLine;

    if (shouldSplit) {
      grouped.push(cur);
      cur = { start: item.start, end: item.end, text: item.text };
    } else {
      cur.end = Math.max(cur.end, item.end);
      cur.text = candidate;
    }
  }
  if (cur) grouped.push(cur);
  return grouped;
}

function writeSrtFromTimestampsJson(tsJsonPath, srtOutPath, { maxCharsPerLine = 15 } = {}) {
  if (!tsJsonPath || !fs.existsSync(tsJsonPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(tsJsonPath, "utf8"));
    const cues = buildCuesFromTimestampsPayload(raw, { maxCharsPerLine });
    if (cues.length === 0) return null;

    const blocks = cues.map(
      (c, i) => `${i + 1}\n${formatSrtTime(c.start)} --> ${formatSrtTime(c.end)}\n${c.text}`
    );
    fs.writeFileSync(srtOutPath, `${blocks.join("\n\n")}\n`, "utf8");
    return srtOutPath;
  } catch {
    return null;
  }
}

export function buildColabVoxcpmScript({
  mode,
  text,
  control,
  promptText,
  refRemotePath,
  promptRemotePath,
  cfgValue,
  inferenceTimesteps,
  seed,
  timestamps,
  timestampLevel,
  timestampLanguage,
}) {
  const safeCfg = safeFiniteNumber(cfgValue, 2.0, 0.1, 10.0);
  const safeSteps = Math.round(safeFiniteNumber(inferenceTimesteps, 10, 1, 50));
  const hasSeed = seed !== null && seed !== undefined && Number.isFinite(Number(seed));
  const safeSeed = hasSeed ? Math.round(Number(seed)) : 0;

  return `#!/usr/bin/env python3
import os
import sys
import json
import subprocess

os.environ.setdefault("TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD", "1")

def run(cmd):
    print("[colab-voxcpm] $", " ".join(cmd), flush=True)
    subprocess.run(cmd, check=True)

try:
    import voxcpm  # noqa: F401
except ImportError:
    run([sys.executable, "-m", "pip", "install", "-q", "git+https://github.com/OpenBMB/VoxCPM.git", "stable-ts"])

help_out = subprocess.check_output(["voxcpm", ${pyStr(mode)}, "--help"], text=True, stderr=subprocess.STDOUT)
supports_seed = "--seed" in help_out
supports_timestamps = "--timestamps" in help_out

cmd = [
    "voxcpm",
    ${pyStr(mode)},
    "--text", ${pyStr(text)},
    "--output", "/content/voxcpm_out.wav",
    "--cfg-value", ${pyStr(String(safeCfg))},
    "--inference-timesteps", ${pyStr(String(safeSteps))},
    "--device", "auto",
    "--no-denoiser",
]
if ${pyBool(Boolean(control))}:
    cmd += ["--control", ${pyStr(control || "")}]
if ${pyBool(Boolean(refRemotePath))}:
    cmd += ["--reference-audio", ${pyStr(refRemotePath || "")}]
if ${pyBool(Boolean(promptRemotePath))}:
    cmd += ["--prompt-audio", ${pyStr(promptRemotePath || "")}, "--prompt-text", ${pyStr(promptText || "")}]
if supports_seed and ${pyBool(hasSeed)}:
    cmd += ["--seed", ${pyStr(String(safeSeed))}]
if supports_timestamps and ${pyBool(Boolean(timestamps))}:
    cmd += [
        "--timestamps",
        "--timestamp-output", "/content/voxcpm_out.timestamps.json",
        "--timestamp-level", ${pyStr(timestampLevel || "word")},
    ]
    if ${pyBool(Boolean(timestampLanguage))}:
        cmd += ["--timestamp-language", ${pyStr(timestampLanguage || "")}]

run(cmd)
print(json.dumps({
    "ok": True,
    "wav": "/content/voxcpm_out.wav",
    "timestamps": "/content/voxcpm_out.timestamps.json" if os.path.isfile("/content/voxcpm_out.timestamps.json") else None,
}))
`;
}

async function runColab(args, { timeoutMs = 1800000 } = {}) {
  const env = {
    ...process.env,
    PATH: `${path.join(os.homedir(), ".local", "bin")}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ""}`,
  };
  try {
    return await execFileAsync(COLAB_BIN, args, { env, timeout: timeoutMs, maxBuffer: 30 * 1024 * 1024 });
  } catch (err) {
    const detail = [err.stderr, err.stdout, err.message].filter(Boolean).join("\n").trim();
    throw new Error(`colab ${args[0] || ""} failed: ${detail}`);
  }
}

/**
 * Remux a high-fidelity WAV/MP3 voiceover track onto a video without re-encoding video frames (`-c:v copy`).
 * Supports either full replacement (`mixOriginal: false`) or mixing under original ambience (`mixOriginal: true`).
 * Automatically degrades to clean replacement if the input video has no original audio stream.
 */
export async function remuxAudioToVideo({
  videoPath,
  audioPath,
  outputPath = null,
  mixOriginal = false,
  originalVolume = 0.25,
  voiceVolume = 1.0,
  normalizeLoudness = true,
}) {
  const absVideo = path.resolve(videoPath);
  const absAudio = path.resolve(audioPath);
  if (!fs.existsSync(absVideo)) throw new Error(`Video not found: ${absVideo}`);
  if (!fs.existsSync(absAudio)) throw new Error(`Audio not found: ${absAudio}`);

  const baseName = sanitizeFileSegment(path.basename(absVideo, path.extname(absVideo)), "video");
  const targetOut = outputPath
    ? path.resolve(outputPath)
    : path.join(path.dirname(absVideo), `${baseName}_dubbed.mp4`);
  fs.mkdirSync(path.dirname(targetOut), { recursive: true });

  const hasSourceAudio = await videoHasAudioStream(absVideo);
  const effectiveMix = Boolean(mixOriginal) && hasSourceAudio;
  const srcProbe = await probeMedia(absVideo).catch(() => null);
  const srcVideoDur = Number(srcProbe?.format?.duration || 0);

  // Never let FFmpeg overwrite its own input file in place
  const samePath = absVideo === targetOut;
  const writeTarget = samePath
    ? path.join(path.dirname(targetOut), `.${path.basename(targetOut)}.${process.pid}.${Date.now()}.tmp.mp4`)
    : targetOut;

  const args = ["-y", "-i", absVideo, "-i", absAudio];
  if (effectiveMix) {
    const origVol = safeFiniteNumber(originalVolume, 0.25, 0.0, 2.0);
    const vVol = safeFiniteNumber(voiceVolume, 1.0, 0.1, 3.0);
    const loud = normalizeLoudness ? ",loudnorm=I=-14:TP=-1.5:LRA=11" : "";
    args.push(
      "-filter_complex",
      `[0:a]volume=${origVol.toFixed(3)},aresample=48000[orig];[1:a]volume=${vVol.toFixed(3)},aresample=48000[vo];[orig][vo]amix=inputs=2:duration=first:dropout_transition=2${loud}[aout]`,
      "-map", "0:v:0",
      "-map", "[aout]",
      "-c:v", "copy",
      "-c:a", "aac",
      "-b:a", "256k",
      "-ar", "48000",
      "-ac", "2",
      "-shortest",
      "-movflags", "+faststart",
      writeTarget
    );
  } else {
    const vVol = safeFiniteNumber(voiceVolume, 1.0, 0.1, 3.0);
    const volPrefix = Math.abs(vVol - 1.0) > 0.001 ? `volume=${vVol.toFixed(3)},` : "";
    // Pad trailing silence with apad and clamp to video duration so short voiceovers never truncate video frames
    const af = normalizeLoudness
      ? `${volPrefix}loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,apad`
      : `${volPrefix}aresample=48000,apad`;
    args.push(
      "-map", "0:v:0",
      "-map", "1:a:0",
      "-c:v", "copy",
      "-af", af,
      "-c:a", "aac",
      "-b:a", "256k",
      "-ar", "48000",
      "-ac", "2",
      ...(srcVideoDur > 0 ? ["-t", srcVideoDur.toFixed(3)] : ["-shortest"]),
      "-movflags", "+faststart",
      writeTarget
    );
  }

  try {
    await execFileAsync(FFMPEG_BIN, args, { maxBuffer: 30 * 1024 * 1024 });
    if (samePath) {
      fs.renameSync(writeTarget, targetOut);
    }
  } catch (err) {
    if (samePath && fs.existsSync(writeTarget)) {
      fs.unlinkSync(writeTarget);
    }
    throw err;
  }
  const probed = await probeMedia(targetOut);
  return {
    videoPath: absVideo,
    audioPath: absAudio,
    outputPath: targetOut,
    mixOriginal: effectiveMix,
    mixedOriginalSkippedNoSourceAudio: Boolean(mixOriginal) && !hasSourceAudio,
    durationSec: Number(Number(probed?.format?.duration || 0).toFixed(2)),
    bytes: fs.statSync(targetOut).size,
  };
}

/**
 * Generate 48kHz voiceover using OpenBMB VoxCPM2 (30 languages + 9 Chinese dialects,
 * prompt-based voice design, controllable voice cloning, and optional stable-ts word/char timestamps).
 * Supports both local Apple Silicon MPS (`backend: "local"`) and remote Colab T4 GPU (`backend: "colab"`).
 */
export async function generateVoiceover({
  text,
  outputPath,
  mode = "auto",
  control = "",
  referenceAudio = null,
  promptAudio = null,
  promptText = "",
  cfgValue = 2.0,
  inferenceTimesteps = 10,
  seed = null,
  timestamps = true,
  timestampLevel = "word",
  timestampLanguage = "zh",
  backend = "local",
  device = "auto",
  gpu = "T4",
  authMode = "oauth2",
  remuxToVideoPath = null,
  remuxOutputPath = null,
  mixOriginalAudio = false,
  originalAudioVolume = 0.25,
}) {
  if (!text || !String(text).trim()) {
    throw new Error("Voiceover `text` is required.");
  }

  const safeGpu = String(gpu || "T4").toUpperCase();
  if (!ALLOWED_GPUS.has(safeGpu)) {
    throw new Error(`Unsupported GPU "${gpu}". Allowed: ${Array.from(ALLOWED_GPUS).join(", ")}`);
  }
  const safeAuth = String(authMode || "oauth2").toLowerCase();
  if (!ALLOWED_AUTH_MODES.has(safeAuth)) {
    throw new Error(`Unsupported authMode "${authMode}". Allowed: oauth2, adc`);
  }
  const safeDevice = String(device || "auto").toLowerCase();
  if (!ALLOWED_DEVICES.has(safeDevice)) {
    throw new Error(`Unsupported device "${device}". Allowed: ${Array.from(ALLOWED_DEVICES).join(", ")}`);
  }
  const safeTsLevel = String(timestampLevel || "word").toLowerCase();
  if (!ALLOWED_TIMESTAMP_LEVELS.has(safeTsLevel)) {
    throw new Error(`Unsupported timestampLevel "${timestampLevel}". Allowed: ${Array.from(ALLOWED_TIMESTAMP_LEVELS).join(", ")}`);
  }
  const safeTsLang = timestampLanguage ? String(timestampLanguage).trim() : "";
  if (safeTsLang && !SAFE_LANG_RE.test(safeTsLang)) {
    throw new Error(`Invalid timestampLanguage "${timestampLanguage}".`);
  }

  const absRef = referenceAudio ? path.resolve(referenceAudio) : null;
  const absPrompt = promptAudio ? path.resolve(promptAudio) : null;
  if (absRef && !fs.existsSync(absRef)) throw new Error(`Reference audio not found: ${absRef}`);
  if (absPrompt && !fs.existsSync(absPrompt)) throw new Error(`Prompt audio not found: ${absPrompt}`);
  if (absPrompt && !String(promptText || "").trim()) {
    throw new Error("`promptText` is required when `promptAudio` is provided.");
  }

  const resolvedMode =
    mode === "design" || mode === "clone"
      ? mode
      : absRef || absPrompt
        ? "clone"
        : "design";

  const safeCfg = safeFiniteNumber(cfgValue, 2.0, 0.1, 10.0);
  const safeSteps = Math.round(safeFiniteNumber(inferenceTimesteps, 10, 1, 50));

  const targetWav = outputPath
    ? path.resolve(outputPath)
    : path.join(os.tmpdir(), `muse_voxcpm_${Date.now()}.wav`);
  fs.mkdirSync(path.dirname(targetWav), { recursive: true });

  const { tsJsonPath, srtOutPath } = deriveVoiceoverSidecarPaths(targetWav);

  if (backend === "colab") {
    const sessionName = `muse-vo-${Date.now().toString(36)}`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-colab-vo-"));
    const remoteScript = path.join(tmpDir, "run_voxcpm.py");
    const globalFlags = safeAuth === "adc" ? ["--auth=adc"] : [];
    const refRemotePath = absRef ? `/content/ref_audio${sanitizeAudioExt(absRef)}` : null;
    const promptRemotePath = absPrompt ? `/content/prompt_audio${sanitizeAudioExt(absPrompt)}` : null;

    fs.writeFileSync(
      remoteScript,
      buildColabVoxcpmScript({
        mode: resolvedMode,
        text: String(text),
        control: String(control || ""),
        promptText: String(promptText || ""),
        refRemotePath,
        promptRemotePath,
        cfgValue: safeCfg,
        inferenceTimesteps: safeSteps,
        seed,
        timestamps,
        timestampLevel: safeTsLevel,
        timestampLanguage: safeTsLang,
      }),
      "utf8"
    );

    let vmCreated = false;
    try {
      await runColab([...globalFlags, "new", "-s", sessionName, "--gpu", safeGpu], { timeoutMs: 300000 });
      vmCreated = true;
      if (absRef && refRemotePath) {
        await runColab([...globalFlags, "upload", "-s", sessionName, absRef, refRemotePath], { timeoutMs: 180000 });
      }
      if (absPrompt && promptRemotePath) {
        await runColab([...globalFlags, "upload", "-s", sessionName, absPrompt, promptRemotePath], { timeoutMs: 180000 });
      }
      await runColab([...globalFlags, "exec", "-s", sessionName, "-f", remoteScript], { timeoutMs: 1200000 });
      await runColab([...globalFlags, "download", "-s", sessionName, "/content/voxcpm_out.wav", targetWav], { timeoutMs: 180000 });
      if (timestamps) {
        await runColab([...globalFlags, "download", "-s", sessionName, "/content/voxcpm_out.timestamps.json", tsJsonPath], {
          timeoutMs: 120000,
        }).catch(() => {});
      }
    } finally {
      if (vmCreated) {
        await runColab([...globalFlags, "stop", "-s", sessionName], { timeoutMs: 60000 }).catch(() => {});
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } else {
    const cliArgs = [
      resolvedMode,
      "--text", String(text),
      "--output", targetWav,
      "--cfg-value", String(safeCfg),
      "--inference-timesteps", String(safeSteps),
      "--device", safeDevice,
      "--no-denoiser",
    ];
    if (control && String(control).trim()) {
      cliArgs.push("--control", String(control).trim());
    }
    if (absRef) {
      cliArgs.push("--reference-audio", absRef);
    }
    if (absPrompt) {
      cliArgs.push("--prompt-audio", absPrompt, "--prompt-text", String(promptText).trim());
    }
    if (seed !== null && seed !== undefined && Number.isFinite(Number(seed))) {
      cliArgs.push("--seed", String(Math.round(Number(seed))));
    }
    if (timestamps) {
      cliArgs.push(
        "--timestamps",
        "--timestamp-output", tsJsonPath,
        "--timestamp-level", safeTsLevel
      );
      if (safeTsLang) {
        cliArgs.push("--timestamp-language", safeTsLang);
      }
    }

    const env = {
      ...process.env,
      PATH: `${path.join(os.homedir(), ".muse-studio", "venvs", "voxcpm", "bin")}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ""}`,
    };
    try {
      await execFileAsync(VOXCPM_BIN, cliArgs, { env, timeout: 1200000, maxBuffer: 30 * 1024 * 1024 });
    } catch (err) {
      const detail = [err.stderr, err.stdout, err.message].filter(Boolean).join("\n").trim();
      throw new Error(`voxcpm ${resolvedMode} failed: ${detail}`);
    }
  }

  if (!fs.existsSync(targetWav) || fs.statSync(targetWav).size === 0) {
    throw new Error(`Voiceover WAV not created at ${targetWav}`);
  }

  const srtPath = timestamps ? writeSrtFromTimestampsJson(tsJsonPath, srtOutPath) : null;
  const audioProbe = await probeMedia(targetWav).catch(() => null);
  const aStream = (audioProbe?.streams || []).find((s) => s.codec_type === "audio");

  let remux = null;
  if (remuxToVideoPath) {
    remux = await remuxAudioToVideo({
      videoPath: remuxToVideoPath,
      audioPath: targetWav,
      outputPath: remuxOutputPath,
      mixOriginal: mixOriginalAudio,
      originalVolume: originalAudioVolume,
    });
  }

  return {
    backend: backend === "colab" ? "colab_voxcpm2" : "local_voxcpm2",
    mode: resolvedMode,
    wavPath: targetWav,
    sampleRate: Number(aStream?.sample_rate || 48000),
    durationSec: Number(Number(audioProbe?.format?.duration || 0).toFixed(2)),
    bytes: fs.statSync(targetWav).size,
    timestampsJsonPath: fs.existsSync(tsJsonPath) ? tsJsonPath : null,
    srtPath,
    remux,
  };
}
