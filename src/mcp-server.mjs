#!/usr/bin/env node
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  addSlotConfig,
  findSlotsByRole,
  getSlotConfig,
  removeSlotConfig,
  sanitizeFileSegment,
  updateSlotConfig,
} from "./config.mjs";
import { extractLastFrame, renderProject } from "./ffmpeg-render.mjs";
import { checkSlotSession, dispatchToSlot, getAllSlotsStatus, reserveLeastBusySlot } from "./muse-driver.mjs";
import {
  buildSubtitlesFromManifest,
  burnSubtitlesToVideo,
  inspectClipContactSheet,
  parseSrtFile,
  transcribeWithWhisper,
} from "./subtitle-engine.mjs";
import {
  initProject,
  listProjects,
  readCharacterBible,
  readShotManifest,
  resolveProjectDir,
  upsertCharacterBible,
  upsertShots,
} from "./project.mjs";

const server = new McpServer({
  name: "muse-studio",
  version: "1.0.0",
});

function jsonResult(data) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

const SlotIdSchema = z
  .string()
  .min(1)
  .regex(/^[a-zA-Z0-9_-]+$/, "Slot ID may only contain letters, numbers, underscores, and hyphens")
  .describe("Configured Muse account slot ID (e.g. muse1, muse2, muse3, muse4, or any custom slot)");
const AspectEnum = z.enum(["9:16", "16:9", "1:1", "4:3", "3:4", "21:9"]);

function pickBestSlotForRole(role) {
  const candidates = findSlotsByRole(role);
  if (candidates.length === 0) {
    throw new Error(`No slot configured with role "${role}".`);
  }
  return reserveLeastBusySlot(candidates);
}

// 1. Studio status & project overview
server.registerTool(
  "studio_status",
  {
    title: "Studio & Multi-Account Status",
    description:
      "Inspect the configuration, role assignment, profile initialization state, queued tasks, and busy/idle status of all configured Muse slots, plus existing AI video projects.",
    inputSchema: {},
  },
  async () => {
    return jsonResult({
      slots: getAllSlotsStatus(),
      projects: listProjects(),
    });
  }
);

// 2. Verify live login session for a slot
server.registerTool(
  "studio_check_session",
  {
    title: "Check Muse Slot Session",
    description:
      "Open the specified Muse slot in its isolated persistent Chrome profile and verify whether it is logged in and ready without waitlist.",
    inputSchema: {
      slot: SlotIdSchema,
      visible: z.boolean().optional().default(false),
    },
  },
  async ({ slot, visible }) => {
    const res = await checkSlotSession(slot, { visible });
    return jsonResult(res);
  }
);

// 3. Dynamically customize slot role / system prefix / proxy
server.registerTool(
  "studio_configure_slot",
  {
    title: "Configure Slot Role or Proxy",
    description:
      "Update a Muse slot's label, role, system_prefix, email, proxy, or timeout_ms in config/accounts.json.",
    inputSchema: {
      slot: SlotIdSchema,
      label: z.string().optional(),
      role: z.string().optional(),
      email: z.string().optional(),
      proxy: z.string().optional(),
      system_prefix: z.string().optional(),
      timeout_ms: z.number().int().positive().optional(),
    },
  },
  async ({ slot, ...patch }) => {
    const cleanPatch = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    const updated = updateSlotConfig(slot, cleanPatch);
    return jsonResult(updated);
  }
);

// 3b. Dynamically add a new Muse account slot (unlimited accounts)
server.registerTool(
  "studio_add_slot",
  {
    title: "Add New Muse Account Slot",
    description:
      "Register a new Muse account slot (e.g. muse4, muse5, storyboard, b_roll) in config/accounts.json with its own isolated persistent Chrome profile, role, prompt prefix, and optional proxy.",
    inputSchema: {
      slot: SlotIdSchema,
      email: z.string().min(1),
      role: z.string().optional().default("general"),
      label: z.string().optional(),
      proxy: z.string().optional().default(""),
      default_media_kind: z.enum(["image", "video", "any", "none"]).optional().default("any"),
      system_prefix: z.string().optional().default(""),
      timeout_ms: z.number().int().positive().optional().default(300000),
    },
  },
  async ({ slot, ...data }) => {
    const created = addSlotConfig(slot, data);
    return jsonResult(created);
  }
);

// 3c. Remove a Muse account slot from config (keeps profile directory untouched on disk)
server.registerTool(
  "studio_remove_slot",
  {
    title: "Remove Muse Account Slot",
    description:
      "Remove a slot entry from config/accounts.json (browser profile folder on disk is kept intact for safety).",
    inputSchema: {
      slot: SlotIdSchema,
    },
  },
  async ({ slot }) => {
    return jsonResult(removeSlotConfig(slot));
  }
);

// 4. Initialize AI video project directory & state files
server.registerTool(
  "studio_init_project",
  {
    title: "Initialize Video Project",
    description:
      "Create a structured Muse Studio video project directory with character-bible.json, shot-manifest.json, and assets/{characters,frames,clips,edits,final}.",
    inputSchema: {
      name: z.string().min(1).describe("Project slug or absolute directory path"),
      title: z.string().optional(),
      aspect_ratio: AspectEnum.optional().default("9:16"),
      target_fps: z.number().int().min(12).max(60).optional().default(30),
      synopsis: z.string().optional().default(""),
    },
  },
  async ({ name, title, aspect_ratio, target_fps, synopsis }) => {
    const res = initProject({
      name,
      title,
      aspectRatio: aspect_ratio,
      targetFps: target_fps,
      synopsis,
    });
    return jsonResult(res);
  }
);

// 5. Inspect project state (bible + manifest)
server.registerTool(
  "studio_get_project",
  {
    title: "Read Project Bible & Shot Manifest",
    description: "Read character-bible.json and shot-manifest.json for a video project.",
    inputSchema: {
      project: z.string().min(1),
    },
  },
  async ({ project }) => {
    const projectDir = resolveProjectDir(project);
    return jsonResult({
      projectDir,
      bible: readCharacterBible(projectDir),
      manifest: readShotManifest(projectDir),
    });
  }
);

// 6. Update character bible
server.registerTool(
  "studio_update_bible",
  {
    title: "Update Character Bible",
    description:
      "Record or update style guardrails and character definitions (including muse1-generated reference image paths) to lock visual identity across shots.",
    inputSchema: {
      project: z.string().min(1),
      style_guardrails: z.string().optional(),
      synopsis: z.string().optional(),
      character: z
        .object({
          id: z.string().min(1),
          name: z.string().optional(),
          appearance: z.string().optional(),
          wardrobe: z.string().optional(),
          voice_style: z.string().optional(),
          reference_images: z.array(z.string()).optional(),
        })
        .optional(),
    },
  },
  async ({ project, style_guardrails, synopsis, character }) => {
    const res = await upsertCharacterBible(project, {
      styleGuardrails: style_guardrails,
      synopsis,
      character,
    });
    return jsonResult(res);
  }
);

// 7. Update shot manifest
server.registerTool(
  "studio_update_manifest",
  {
    title: "Update Shot Manifest",
    description:
      "Add or update storyboard shots in shot-manifest.json (prompts, assigned slot, duration, reference images, generated clip paths, status).",
    inputSchema: {
      project: z.string().min(1),
      aspect_ratio: AspectEnum.optional(),
      target_fps: z.number().int().min(12).max(60).optional(),
      shots: z.array(
        z.object({
          shot_id: z.string().min(1),
          order_index: z.number().int().optional(),
          title: z.string().optional(),
          assigned_slot: SlotIdSchema.optional(),
          duration_sec: z.number().int().min(4).max(30).optional(),
          camera: z.string().optional(),
          dialogue: z.string().optional(),
          audio_notes: z.string().optional(),
          prompt: z.string().optional(),
          reference_images: z.array(z.string()).optional(),
          clip_path: z.string().optional(),
          edited_clip_path: z.string().optional(),
          last_frame_path: z.string().optional(),
          status: z.enum(["pending", "generating", "review", "editing", "done", "approved", "failed"]).optional(),
          notes: z.string().optional(),
        })
      ),
    },
  },
  async ({ project, aspect_ratio, target_fps, shots }) => {
    const res = await upsertShots(project, {
      aspectRatio: aspect_ratio,
      targetFps: target_fps,
      shots,
    });
    return jsonResult(res);
  }
);

// 8. Specialized tool: muse1 (Character Modeling & Visual Assets)
server.registerTool(
  "muse1_character",
  {
    title: "Muse1: Character Modeling & First-Frame Design",
    description:
      "Dispatch a character design, turnaround sheet, or first-frame key visual generation task to the character-modeling slot (default: muse1). Automatically downloads images into the project's assets/characters directory and updates character-bible.json.",
    inputSchema: {
      project: z.string().min(1).describe("Project name or path"),
      character_id: z.string().min(1).describe("Character or keyframe identifier (used for filename and bible registration)"),
      character_name: z.string().optional(),
      prompt: z.string().min(1).describe("Detailed Muse Image 2 visual prompt"),
      aspect_ratio: AspectEnum.optional().default("9:16"),
      reference_images: z.array(z.string()).optional().default([]),
      slot: SlotIdSchema.optional().describe("Override slot ID (defaults to muse1 or idle character_modeling slot)"),
      new_chat: z.boolean().optional().default(true),
      visible: z.boolean().optional().default(false),
      timeout_ms: z.number().int().positive().optional(),
    },
  },
  async ({ project, character_id, character_name, prompt, aspect_ratio, reference_images, slot, new_chat, visible, timeout_ms }) => {
    const targetSlot = slot || "muse1";
    const projectDir = resolveProjectDir(project);
    const outDir = path.join(projectDir, "assets", "characters");
    const fullPrompt = `${prompt}\nAspect ratio: ${aspect_ratio}. Generate a crisp, high-resolution image with Muse Image 2.`;

    const result = await dispatchToSlot({
      slotId: targetSlot,
      prompt: fullPrompt,
      attachments: reference_images,
      outputDir: outDir,
      filePrefix: character_id,
      expectMedia: "image",
      newChat: new_chat,
      timeoutMs: timeout_ms,
      visible,
    });

    const imagePaths = result.savedFiles.filter((f) => f.kind === "image").map((f) => f.path);
    if (imagePaths.length > 0) {
      try {
        await upsertCharacterBible(projectDir, {
          character: {
            id: character_id,
            name: character_name || character_id,
            reference_images: imagePaths,
          },
        });
      } catch {
        // project may not have bible initialized yet
      }
    }
    return jsonResult({ ...result, registeredReferenceImages: imagePaths });
  }
);

// 9. Specialized tool: muse2 (Primary Video Production - 2B token main slot)
server.registerTool(
  "muse2_video",
  {
    title: "Muse2: Generate Storyboard Video Clip",
    description:
      "Dispatch a Muse Video 2 clip generation task to the primary video slot (default: muse2). Uploads character/first-frame reference images, waits for video render, saves the .mp4 into assets/clips, and updates shot-manifest.json.",
    inputSchema: {
      project: z.string().min(1),
      shot_id: z.string().min(1).describe("Shot identifier, e.g. shot_01"),
      prompt: z.string().min(1).describe("Detailed Muse Video 2 prompt including camera, motion, dialogue, and audio"),
      duration_sec: z.number().int().min(4).max(30).optional().default(12),
      aspect_ratio: AspectEnum.optional().default("9:16"),
      reference_images: z.array(z.string()).optional().default([]),
      slot: SlotIdSchema.optional().describe("Override slot ID (defaults to muse2)"),
      extract_end_frame: z.boolean().optional().default(true).describe("Auto-extract last PNG frame for seamless continuation of the next shot"),
      new_chat: z.boolean().optional().default(true),
      visible: z.boolean().optional().default(false),
      timeout_ms: z.number().int().positive().optional(),
    },
  },
  async ({
    project,
    shot_id,
    prompt,
    duration_sec,
    aspect_ratio,
    reference_images,
    slot,
    extract_end_frame,
    new_chat,
    visible,
    timeout_ms,
  }) => {
    const targetSlot = slot || "muse2";
    const projectDir = resolveProjectDir(project);
    const outDir = path.join(projectDir, "assets", "clips");
    const fullPrompt = `Generate a ${duration_sec}-second ${aspect_ratio} video with Muse Video 2 (with synchronized native audio):\n${prompt}`;

    const result = await dispatchToSlot({
      slotId: targetSlot,
      prompt: fullPrompt,
      attachments: reference_images,
      outputDir: outDir,
      filePrefix: shot_id,
      expectMedia: "video",
      newChat: new_chat,
      timeoutMs: timeout_ms,
      visible,
    });

    const videoFile = result.savedFiles.find((f) => f.kind === "video") || null;
    let lastFrame = null;
    if (videoFile && extract_end_frame) {
      const safeShot = sanitizeFileSegment(shot_id, "shot");
      const frameTarget = path.join(projectDir, "assets", "frames", `${safeShot}_last_frame.png`);
      lastFrame = await extractLastFrame(videoFile.path, frameTarget).catch(() => null);
    }

    try {
      await upsertShots(projectDir, {
        shots: [
          {
            shot_id,
            assigned_slot: targetSlot,
            duration_sec,
            prompt,
            reference_images,
            clip_path: videoFile?.path,
            last_frame_path: lastFrame?.framePath,
            status: videoFile ? "review" : "failed",
          },
        ],
      });
    } catch {
      // ignore if manifest not initialized
    }

    return jsonResult({ ...result, videoFile, lastFrame });
  }
);

// 10. Specialized tool: muse3 (Video Editing / Continuation / QC)
server.registerTool(
  "muse3_edit",
  {
    title: "Muse3: Localized Video Edit or Clip Continuation",
    description:
      "Dispatch a localized video edit, clip continuation, or refinement task to the edit slot (default: muse3). Uploads the source video (and optional reference images), saves the refined .mp4 into assets/edits, and updates shot-manifest.json.",
    inputSchema: {
      project: z.string().min(1),
      shot_id: z.string().min(1),
      source_media_paths: z.array(z.string()).min(1).describe("Source video and/or reference image paths to upload"),
      instruction: z.string().min(1).describe("Natural-language edit or clip continuation instruction"),
      mode: z.enum(["edit", "extend"]).optional().default("edit"),
      duration_sec: z.number().int().min(4).max(30).optional().default(12),
      aspect_ratio: AspectEnum.optional().default("9:16"),
      slot: SlotIdSchema.optional().describe("Override slot ID (defaults to muse3)"),
      new_chat: z.boolean().optional().default(true),
      visible: z.boolean().optional().default(false),
      timeout_ms: z.number().int().positive().optional(),
    },
  },
  async ({
    project,
    shot_id,
    source_media_paths,
    instruction,
    mode,
    duration_sec,
    aspect_ratio,
    slot,
    new_chat,
    visible,
    timeout_ms,
  }) => {
    const targetSlot = slot || "muse3";
    const projectDir = resolveProjectDir(project);
    const outDir = path.join(projectDir, "assets", "edits");
    const modeHeader =
      mode === "extend"
        ? `Continue/extend the uploaded clip seamlessly for ${duration_sec} seconds in ${aspect_ratio} with synchronized audio:`
        : `Edit the uploaded video in ${aspect_ratio} while keeping untouched background, identity, and camera motion identical:`;

    const result = await dispatchToSlot({
      slotId: targetSlot,
      prompt: `${modeHeader}\n${instruction}`,
      attachments: source_media_paths,
      outputDir: outDir,
      filePrefix: `${shot_id}_${mode}`,
      expectMedia: "video",
      newChat: new_chat,
      timeoutMs: timeout_ms,
      visible,
    });

    const videoFile = result.savedFiles.find((f) => f.kind === "video") || null;
    try {
      await upsertShots(projectDir, {
        shots: [
          {
            shot_id,
            edited_clip_path: videoFile?.path,
            status: videoFile ? "done" : "review",
          },
        ],
      });
    } catch {
      // ignore
    }

    return jsonResult({ ...result, videoFile });
  }
);

// 11. Generic dispatcher for any custom prompt/slot or role-based load balancing
server.registerTool(
  "muse_dispatch",
  {
    title: "Dispatch Raw Task to Any Muse Slot or Role Pool",
    description:
      "Send any custom prompt (with optional file attachments) directly to a specific slot (muse1, muse2, muse4, ...) or omit slot and pass role (e.g. video_generation) to auto-select the least-busy matching slot.",
    inputSchema: {
      slot: SlotIdSchema.optional(),
      role: z.string().optional().describe("Auto-pick an idle/least-recently-used slot matching this role when slot is omitted"),
      prompt: z.string().min(1),
      attachments: z.array(z.string()).optional().default([]),
      output_dir: z.string().optional(),
      file_prefix: z.string().optional(),
      expect_media: z.enum(["image", "video", "any", "none"]).optional().default("any"),
      new_chat: z.boolean().optional().default(true),
      use_system_prefix: z.boolean().optional().default(true),
      visible: z.boolean().optional().default(false),
      timeout_ms: z.number().int().positive().optional(),
    },
  },
  async ({
    slot,
    role,
    prompt,
    attachments,
    output_dir,
    file_prefix,
    expect_media,
    new_chat,
    use_system_prefix,
    visible,
    timeout_ms,
  }) => {
    const targetSlot = slot || (role ? pickBestSlotForRole(role) : null);
    if (!targetSlot) {
      throw new Error("Provide either slot or role.");
    }
    getSlotConfig(targetSlot);
    const res = await dispatchToSlot({
      slotId: targetSlot,
      prompt,
      attachments,
      outputDir: output_dir,
      filePrefix: file_prefix,
      expectMedia: expect_media,
      newChat: new_chat,
      useSystemPrefix: use_system_prefix,
      visible,
      timeoutMs: timeout_ms,
    });
    return jsonResult(res);
  }
);

// 12. Extract last frame of a clip for seamless continuation
server.registerTool(
  "studio_extract_last_frame",
  {
    title: "Extract Last Frame from Video Clip",
    description: "Use local FFmpeg to extract the exact final frame of an MP4 clip as PNG for Muse Video 2 continuation.",
    inputSchema: {
      video_path: z.string().min(1),
      output_image_path: z.string().optional(),
    },
  },
  async ({ video_path, output_image_path }) => {
    const res = await extractLastFrame(video_path, output_image_path);
    return jsonResult(res);
  }
);

// 13. Render / assemble final video via local FFmpeg (with xfade, BGM ducking, and optional CJK subtitle burn-in)
server.registerTool(
  "studio_render",
  {
    title: "Assemble & Render Final Video (FFmpeg)",
    description:
      "Concatenate project shots (preferring edited_clip_path over clip_path) or explicit clip_paths, upscale/fit to target aspect ratio (e.g. 1080x1920), apply optional smooth xfade transitions, optional BGM mixing with voice ducking, optional styled CJK subtitle burn-in, and normalize audio to -14 LUFS.",
    inputSchema: {
      project: z.string().optional(),
      clip_paths: z.array(z.string()).optional(),
      output_path: z.string().optional(),
      aspect_ratio: AspectEnum.optional(),
      fps: z.number().int().min(12).max(60).optional(),
      normalize_audio: z.boolean().optional().default(true),
      crf: z.number().int().min(12).max(28).optional().default(18),
      transition: z.enum(["none", "fade", "dissolve", "wipeleft", "wiperight", "smoothleft", "smoothright"]).optional().default("none"),
      transition_sec: z.number().min(0.1).max(2.0).optional().default(0.4),
      bgm_path: z.string().optional().describe("Optional background music audio file (.mp3/.wav/.m4a)"),
      bgm_volume: z.number().min(0.02).max(1.0).optional().default(0.18),
      bgm_ducking: z.boolean().optional().default(true).describe("Auto-duck BGM volume under voice dialogue via sidechain compression"),
      burn_subtitles: z.boolean().optional().default(false).describe("Burn CJK-safe styled subtitles from srt_path, subtitle_cues, or shot-manifest.json dialogues"),
      srt_path: z.string().optional(),
      subtitle_cues: z
        .array(
          z.object({
            start: z.number().min(0),
            end: z.number().positive(),
            text: z.string().min(1),
          })
        )
        .optional(),
    },
  },
  async ({
    project,
    clip_paths,
    output_path,
    aspect_ratio,
    fps,
    normalize_audio,
    crf,
    transition,
    transition_sec,
    bgm_path,
    bgm_volume,
    bgm_ducking,
    burn_subtitles,
    srt_path,
    subtitle_cues,
  }) => {
    const res = await renderProject({
      project,
      clipPaths: clip_paths,
      outputPath: output_path,
      aspectRatio: aspect_ratio,
      fps,
      normalizeAudio: normalize_audio,
      crf,
      transition,
      transitionSec: transition_sec,
      bgmPath: bgm_path,
      bgmVolume: bgm_volume,
      bgmDucking: bgm_ducking,
      burnSubtitles: burn_subtitles,
      srtPath: srt_path,
      subtitleCues: subtitle_cues,
    });
    return jsonResult(res);
  }
);

// 14. Visual QC inspection contact sheet generator
server.registerTool(
  "studio_inspect_clip",
  {
    title: "Generate Visual QC Contact Sheet & Probe Clip",
    description:
      "Probe a video clip (duration, resolution, fps, audio) and generate a 3x2 grid contact sheet PNG so the director agent can inspect frames via read_file to catch facial drift, extra fingers, wardrobe glitches, or black frames.",
    inputSchema: {
      video_path: z.string().min(1),
      output_image_path: z.string().optional(),
      cols: z.number().int().min(1).max(5).optional().default(3),
      rows: z.number().int().min(1).max(4).optional().default(2),
      tile_width: z.number().int().min(160).max(720).optional().default(360),
    },
  },
  async ({ video_path, output_image_path, cols, rows, tile_width }) => {
    const res = await inspectClipContactSheet(video_path, output_image_path, {
      cols,
      rows,
      tileWidth: tile_width,
    });
    return jsonResult(res);
  }
);

// 15. Subtitle generator & burner (manifest / SRT / custom cues / optional local whisper-cli)
server.registerTool(
  "studio_subtitle",
  {
    title: "Generate SRT & Burn Styled CJK Subtitles",
    description:
      "Generate an .srt file and burn styled CJK-safe subtitles (avoiding vertical platform UI dead zones) onto an MP4 using headless Chrome PNG overlays + FFmpeg overlay filter. Sources: explicit cues, srt_path, project shot-manifest dialogues, or optional local whisper-cli transcription.",
    inputSchema: {
      video_path: z.string().min(1),
      output_path: z.string().optional(),
      project: z.string().optional().describe("Auto-extract timed dialogue cues from this project's shot-manifest.json"),
      srt_path: z.string().optional(),
      cues: z
        .array(
          z.object({
            start: z.number().min(0),
            end: z.number().positive(),
            text: z.string().min(1),
          })
        )
        .optional(),
      use_whisper: z.boolean().optional().default(false),
      whisper_model_path: z.string().optional(),
      language: z.string().optional().default("zh"),
      aspect_ratio: AspectEnum.optional(),
      transition_sec: z.number().min(0).max(2).optional().default(0),
      font_size: z.number().int().min(20).max(120).optional(),
      bottom_margin_px: z.number().int().min(20).max(700).optional(),
    },
  },
  async ({
    video_path,
    output_path,
    project,
    srt_path,
    cues,
    use_whisper,
    whisper_model_path,
    language,
    aspect_ratio,
    transition_sec,
    font_size,
    bottom_margin_px,
  }) => {
    let resolvedCues = cues;
    if ((!resolvedCues || resolvedCues.length === 0) && use_whisper) {
      const wt = await transcribeWithWhisper(video_path, { modelPath: whisper_model_path, language });
      resolvedCues = wt.cues;
    } else if ((!resolvedCues || resolvedCues.length === 0) && srt_path) {
      resolvedCues = parseSrtFile(srt_path);
    } else if ((!resolvedCues || resolvedCues.length === 0) && project) {
      resolvedCues = await buildSubtitlesFromManifest(project, {
        transitionSec: transition_sec,
        maxCharsPerLine: aspect_ratio === "16:9" ? 22 : 15,
      });
    }
    const res = await burnSubtitlesToVideo({
      videoPath: video_path,
      cues: resolvedCues,
      outputPath: output_path,
      aspectRatio: aspect_ratio,
      style: {
        ...(font_size ? { fontSize: font_size } : {}),
        ...(bottom_margin_px ? { bottomMarginPx: bottom_margin_px } : {}),
      },
    });
    return jsonResult(res);
  }
);

// 16. Specialized tool: muse1 episode cover / poster generator
server.registerTool(
  "muse1_cover",
  {
    title: "Muse1: Generate Episode Cover / Thumbnail",
    description:
      "Dispatch a high-CTR cover/thumbnail generation task to muse1 (or custom slot) using Muse Image 2 typography + character references, saving into assets/final/.",
    inputSchema: {
      project: z.string().min(1),
      cover_id: z.string().optional().default("cover"),
      headline_text: z.string().min(1).describe("Exact title text to render cleanly on the cover"),
      visual_prompt: z.string().min(1).describe("Scene, character expression, framing, and color mood"),
      aspect_ratio: AspectEnum.optional().default("9:16"),
      reference_images: z.array(z.string()).optional().default([]),
      slot: SlotIdSchema.optional(),
      visible: z.boolean().optional().default(false),
      timeout_ms: z.number().int().positive().optional(),
    },
  },
  async ({ project, cover_id, headline_text, visual_prompt, aspect_ratio, reference_images, slot, visible, timeout_ms }) => {
    const targetSlot = slot || "muse1";
    const projectDir = resolveProjectDir(project);
    const outDir = path.join(projectDir, "assets", "final");
    const safeCover = sanitizeFileSegment(cover_id, "cover");
    const fullPrompt = [
      `Design a high-impact cinematic episode poster/cover in ${aspect_ratio} using Muse Image 2.`,
      `Visual composition: ${visual_prompt}`,
      `Include crisp, bold, accurately spelled headline typography reading exactly: "${headline_text}".`,
      `Keep typography inside the central safe zone (away from top/bottom 18% platform overlays), strong foreground-background contrast, no garbled extra text.`,
    ].join("\n");

    const result = await dispatchToSlot({
      slotId: targetSlot,
      prompt: fullPrompt,
      attachments: reference_images,
      outputDir: outDir,
      filePrefix: safeCover,
      expectMedia: "image",
      newChat: true,
      timeoutMs: timeout_ms,
      visible,
    });
    return jsonResult(result);
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
