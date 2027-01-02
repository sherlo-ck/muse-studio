import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { resolveBinary, sanitizeFileSegment } from "./config.mjs";
import { probeMedia } from "./ffmpeg-render.mjs";

const execFileAsync = promisify(execFile);
const FFMPEG_BIN = resolveBinary("ffmpeg");
const COLAB_BIN = resolveBinary("colab");

const ALLOWED_GPUS = new Set(["T4", "L4", "G4", "A100", "H100"]);
const ALLOWED_AUTH_MODES = new Set(["oauth2", "adc"]);

const PRESET_MODELS = {
  live: {
    modelName: "realesr-general-x4v3",
    description: "Photorealistic live-action / UGC / short-drama preset (natural skin & texture)",
    defaultDenoise: 0.35,
  },
  anime: {
    modelName: "realesr-animevideov3",
    description: "Anime / comic-drama (漫剧) temporal-consistent video upscaler",
    defaultDenoise: 0.0,
  },
};

function safeFiniteNumber(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function buildColabRealesrganScript({ modelName, scale, denoiseStrength, tile, targetHeight, crf }) {
  const safeScale = Number(scale) === 4 ? 4 : 2;
  const safeDenoise = safeFiniteNumber(denoiseStrength, 0.35, 0.0, 1.0);
  const safeTile = Math.round(safeFiniteNumber(tile, 400, 0, 1024));
  const safeCrf = Math.round(safeFiniteNumber(crf, 18, 12, 28));
  const safeTargetH =
    targetHeight !== null && targetHeight !== undefined && Number.isFinite(Number(targetHeight))
      ? Math.round(safeFiniteNumber(targetHeight, 1080, 480, 2160))
      : null;

  return `#!/usr/bin/env python3
import os
import sys
import glob
import json
import shutil
import subprocess
import urllib.request

# Ensure PyTorch 2.6+ can load official Real-ESRGAN .pth checkpoints safely
os.environ.setdefault("TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD", "1")

INPUT_VIDEO = "/content/in_video.mp4"
OUTPUT_VIDEO = "/content/out_upscaled.mp4"
WORK_DIR = "/content/muse_upscale_work"
FRAMES_IN = os.path.join(WORK_DIR, "frames_in")
FRAMES_OUT = os.path.join(WORK_DIR, "frames_out")
MODEL_NAME = ${JSON.stringify(String(modelName))}
OUTSCALE = ${safeScale}
DENOISE = ${safeDenoise}
TILE = ${safeTile}
TARGET_HEIGHT = ${safeTargetH !== null ? safeTargetH : "None"}
CRF = ${safeCrf}

os.makedirs(FRAMES_IN, exist_ok=True)
os.makedirs(FRAMES_OUT, exist_ok=True)

def run(cmd):
    print("[colab-upscale] $", " ".join(cmd), flush=True)
    subprocess.run(cmd, check=True)

if not os.path.isfile(INPUT_VIDEO):
    raise FileNotFoundError(f"Missing uploaded video: {INPUT_VIDEO}")

# 1. Inspect source FPS & audio
probe_raw = subprocess.check_output([
    "ffprobe", "-v", "error", "-show_streams", "-of", "json", INPUT_VIDEO
]).decode("utf-8")
probe = json.loads(probe_raw)
v_stream = next((s for s in probe.get("streams", []) if s.get("codec_type") == "video"), {})
has_audio = any(s.get("codec_type") == "audio" for s in probe.get("streams", []))
fps_raw = v_stream.get("r_frame_rate") or v_stream.get("avg_frame_rate") or "24/1"

# 2. Ensure Real-ESRGAN runtime dependencies & torchvision compatibility shim
try:
    import realesrgan  # noqa: F401
except ImportError:
    try:
        run([sys.executable, "-m", "pip", "install", "-q", "realesrgan", "basicsr-fixed"])
    except subprocess.CalledProcessError:
        run([sys.executable, "-m", "pip", "install", "-q", "realesrgan", "basicsr", "facexlib", "gfpgan"])

# Patch legacy basicsr import against modern torchvision (>=0.18)
import types
import torchvision.transforms.functional as _tvf
if "torchvision.transforms.functional_tensor" not in sys.modules:
    shim = types.ModuleType("torchvision.transforms.functional_tensor")
    shim.rgb_to_grayscale = _tvf.rgb_to_grayscale
    sys.modules["torchvision.transforms.functional_tensor"] = shim

import cv2
import torch
from realesrgan import RealESRGANer
from realesrgan.archs.srvgg_arch import SRVGGNetCompact

device = "cuda" if torch.cuda.is_available() else "cpu"
print(f"[colab-upscale] device={device} model={MODEL_NAME} scale={OUTSCALE} fps={fps_raw}", flush=True)

weights_dir = "/content/realesrgan_weights"
os.makedirs(weights_dir, exist_ok=True)

MODEL_URLS = {
    "realesr-general-x4v3": [
        ("realesr-general-x4v3.pth", "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesr-general-x4v3.pth"),
        ("realesr-general-wdn-x4v3.pth", "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesr-general-wdn-x4v3.pth"),
    ],
    "realesr-animevideov3": [
        ("realesr-animevideov3.pth", "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesr-animevideov3.pth"),
    ],
}

for fname, url in MODEL_URLS[MODEL_NAME]:
    dst = os.path.join(weights_dir, fname)
    if not os.path.isfile(dst) or os.path.getsize(dst) < 1_000_000:
        print(f"[colab-upscale] downloading {fname}...", flush=True)
        tmp_dst = dst + ".part"
        urllib.request.urlretrieve(url, tmp_dst)
        if os.path.getsize(tmp_dst) < 1_000_000:
            os.remove(tmp_dst)
            raise RuntimeError(f"Downloaded weight {fname} is unexpectedly small/corrupt.")
        with open(tmp_dst, "rb") as _wf:
            head = _wf.read(64).lstrip()
            if head.startswith(b"<") or head.startswith(b"{"):
                os.remove(tmp_dst)
                raise RuntimeError(f"Downloaded weight {fname} appears to be HTML/JSON error instead of PyTorch checkpoint.")
        os.replace(tmp_dst, dst)

if MODEL_NAME == "realesr-general-x4v3":
    net = SRVGGNetCompact(num_in_ch=3, num_out_ch=3, num_feat=64, num_conv=32, upscale=4, act_type="prelu")
    main_w = os.path.join(weights_dir, "realesr-general-x4v3.pth")
    wdn_w = os.path.join(weights_dir, "realesr-general-wdn-x4v3.pth")
    dni_weight = None
    model_path = main_w
    if 0.0 < DENOISE < 1.0:
        model_path = [main_w, wdn_w]
        dni_weight = [DENOISE, 1.0 - DENOISE]
else:
    net = SRVGGNetCompact(num_in_ch=3, num_out_ch=3, num_feat=64, num_conv=16, upscale=4, act_type="prelu")
    model_path = os.path.join(weights_dir, "realesr-animevideov3.pth")
    dni_weight = None

upsampler = RealESRGANer(
    scale=4,
    model_path=model_path,
    dni_weight=dni_weight,
    model=net,
    tile=TILE,
    tile_pad=10,
    pre_pad=0,
    half=(device == "cuda"),
    gpu_id=0 if device == "cuda" else None,
)

# 3. Extract frames losslessly
run(["ffmpeg", "-y", "-i", INPUT_VIDEO, "-qscale:v", "1", "-qmin", "1", "-qmax", "1", "-vsync", "0", os.path.join(FRAMES_IN, "frame_%06d.png")])
frame_paths = sorted(glob.glob(os.path.join(FRAMES_IN, "frame_*.png")))
total = len(frame_paths)
if total == 0:
    raise RuntimeError("No frames extracted from input video")

for idx, fp in enumerate(frame_paths, 1):
    img = cv2.imread(fp, cv2.IMREAD_UNCHANGED)
    out, _ = upsampler.enhance(img, outscale=OUTSCALE)
    cv2.imwrite(os.path.join(FRAMES_OUT, os.path.basename(fp)), out)
    if idx % 30 == 0 or idx == total:
        print(f"[colab-upscale] progress {idx}/{total}", flush=True)

# 4. Re-encode BT.709 H.264 MP4 preserving original audio stream
vf_parts = []
if TARGET_HEIGHT:
    vf_parts.append(f"scale=-2:{TARGET_HEIGHT}:flags=lanczos:out_color_matrix=bt709")
else:
    vf_parts.append("scale=trunc(iw/2)*2:trunc(ih/2)*2:out_color_matrix=bt709")

cmd = [
    "ffmpeg", "-y",
    "-framerate", fps_raw,
    "-i", os.path.join(FRAMES_OUT, "frame_%06d.png"),
    "-i", INPUT_VIDEO,
    "-vf", ",".join(vf_parts),
    "-map", "0:v:0",
]
if has_audio:
    cmd += ["-map", "1:a:0", "-c:a", "copy"]
cmd += [
    "-c:v", "libx264",
    "-preset", "medium",
    "-crf", str(CRF),
    "-pix_fmt", "yuv420p",
    "-colorspace", "bt709",
    "-color_trc", "bt709",
    "-color_primaries", "bt709",
    "-movflags", "+faststart",
    OUTPUT_VIDEO,
]
run(cmd)
shutil.rmtree(WORK_DIR, ignore_errors=True)
print(json.dumps({"ok": True, "frames": total, "output": OUTPUT_VIDEO}))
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

async function upscaleLocalFallback({ inputPath, outputPath, scale, targetHeight, crf }) {
  const probed = await probeMedia(inputPath);
  const vStream = (probed?.streams || []).find((s) => s.codec_type === "video");
  const srcH = Number(vStream?.height || 720);
  const desiredH = targetHeight ? safeFiniteNumber(targetHeight, 1080, 480, 2160) : Math.min(2160, Math.round(srcH * Number(scale)));
  const evenH = Math.round(desiredH) % 2 === 0 ? Math.round(desiredH) : Math.round(desiredH) + 1;
  const safeCrf = Math.round(safeFiniteNumber(crf, 18, 12, 28));

  // High-precision Lanczos + Contrast Adaptive Sharpening (CAS) in BT.709 while copying audio untouched
  const vf = `scale=-2:${evenH}:flags=lanczos:out_color_matrix=bt709,cas=strength=0.35,unsharp=3:3:0.35:3:3:0.0`;
  await execFileAsync(
    FFMPEG_BIN,
    [
      "-y",
      "-i", inputPath,
      "-vf", vf,
      "-map", "0:v:0",
      "-map", "0:a?",
      "-c:v", "libx264",
      "-preset", "medium",
      "-crf", String(safeCrf),
      "-pix_fmt", "yuv420p",
      "-colorspace", "bt709",
      "-color_trc", "bt709",
      "-color_primaries", "bt709",
      "-c:a", "copy",
      "-movflags", "+faststart",
      outputPath,
    ],
    { maxBuffer: 30 * 1024 * 1024 }
  );

  const outProbe = await probeMedia(outputPath);
  const outV = (outProbe?.streams || []).find((s) => s.codec_type === "video");
  return {
    backend: "local_ffmpeg_lanczos_cas",
    sourcePath: inputPath,
    outputPath,
    resolution: `${outV?.width || "?"}x${outV?.height || evenH}`,
    durationSec: Number(Number(outProbe?.format?.duration || 0).toFixed(2)),
    bytes: fs.statSync(outputPath).size,
  };
}

/**
 * Upscale a 720p Muse Video 2 clip or assembled episode to 1080p/2K/4K.
 * - `backend: "colab"` (default): provisions a Colab T4 GPU via `google-colab-cli`, runs Real-ESRGAN
 *   (`live` -> realesr-general-x4v3, `anime` -> realesr-animevideov3), preserves original audio,
 *   downloads the upscaled MP4, and ALWAYS stops the remote VM in `finally`.
 * - `backend: "local"`: offline FFmpeg Lanczos + CAS sharpening fallback.
 */
export async function upscaleVideo({
  videoPath,
  outputPath = null,
  preset = "live",
  scale = 2,
  targetHeight = null,
  denoiseStrength = null,
  tile = 400,
  gpu = "T4",
  backend = "colab",
  authMode = "oauth2",
  crf = 18,
}) {
  const absInput = path.resolve(videoPath);
  if (!fs.existsSync(absInput)) {
    throw new Error(`Input video not found: ${absInput}`);
  }
  const safeGpu = String(gpu || "T4").toUpperCase();
  if (!ALLOWED_GPUS.has(safeGpu)) {
    throw new Error(`Unsupported GPU "${gpu}". Allowed: ${Array.from(ALLOWED_GPUS).join(", ")}`);
  }
  const safeAuth = String(authMode || "oauth2").toLowerCase();
  if (!ALLOWED_AUTH_MODES.has(safeAuth)) {
    throw new Error(`Unsupported authMode "${authMode}". Allowed: oauth2, adc`);
  }

  const presetKey = preset === "anime" ? "anime" : "live";
  const presetCfg = PRESET_MODELS[presetKey];
  const safeScale = Number(scale) === 4 ? 4 : 2;
  const effDenoise =
    denoiseStrength === null || denoiseStrength === undefined
      ? presetCfg.defaultDenoise
      : safeFiniteNumber(denoiseStrength, presetCfg.defaultDenoise, 0.0, 1.0);

  const baseName = sanitizeFileSegment(path.basename(absInput, path.extname(absInput)), "video");
  const suffix = targetHeight ? `${Math.round(Number(targetHeight))}p` : `${safeScale}x_${presetKey}`;
  const targetOut = outputPath
    ? path.resolve(outputPath)
    : path.join(path.dirname(absInput), `${baseName}_upscaled_${suffix}.mp4`);
  fs.mkdirSync(path.dirname(targetOut), { recursive: true });

  if (backend === "local") {
    return upscaleLocalFallback({
      inputPath: absInput,
      outputPath: targetOut,
      scale: safeScale,
      targetHeight,
      crf,
    });
  }

  const sessionName = `muse-up-${Date.now().toString(36)}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-colab-up-"));
  const remoteScriptPath = path.join(tmpDir, "run_realesrgan.py");
  const globalFlags = safeAuth === "adc" ? ["--auth=adc"] : [];

  fs.writeFileSync(
    remoteScriptPath,
    buildColabRealesrganScript({
      modelName: presetCfg.modelName,
      scale: safeScale,
      denoiseStrength: effDenoise,
      tile,
      targetHeight,
      crf,
    }),
    "utf8"
  );

  let vmCreated = false;
  try {
    await runColab([...globalFlags, "new", "-s", sessionName, "--gpu", safeGpu], { timeoutMs: 300000 });
    vmCreated = true;

    await runColab([...globalFlags, "upload", "-s", sessionName, absInput, "/content/in_video.mp4"], { timeoutMs: 600000 });
    const execRes = await runColab([...globalFlags, "exec", "-s", sessionName, "-f", remoteScriptPath], { timeoutMs: 2400000 });
    await runColab([...globalFlags, "download", "-s", sessionName, "/content/out_upscaled.mp4", targetOut], { timeoutMs: 600000 });

    if (!fs.existsSync(targetOut) || fs.statSync(targetOut).size === 0) {
      throw new Error(`Upscaled output was not downloaded to ${targetOut}`);
    }

    const outProbe = await probeMedia(targetOut);
    const outV = (outProbe?.streams || []).find((s) => s.codec_type === "video");
    return {
      backend: "colab_realesrgan",
      gpu: safeGpu,
      preset: presetKey,
      model: presetCfg.modelName,
      scale: safeScale,
      sourcePath: absInput,
      outputPath: targetOut,
      resolution: `${outV?.width || "?"}x${outV?.height || "?"}`,
      durationSec: Number(Number(outProbe?.format?.duration || 0).toFixed(2)),
      bytes: fs.statSync(targetOut).size,
      remoteLogTail: String(execRes.stdout || "").slice(-500),
    };
  } finally {
    if (vmCreated) {
      await runColab([...globalFlags, "stop", "-s", sessionName], { timeoutMs: 60000 }).catch(() => {});
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
