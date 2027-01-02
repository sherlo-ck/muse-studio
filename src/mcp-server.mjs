#!/usr/bin/env node
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  addSlotConfig,
  findPrimarySlotForRole,
  findSlotsByRole,
  getSlotConfig,
  redactProxyUrl,
  removeSlotConfig,
  sanitizeFileSegment,
  updateConcurrencyConfig,
  updateSlotConfig,
} from "./config.mjs";
import { dubShotDialogue, listBgmTracks, registerBgmTrack } from "./audio-director.mjs";
import { lintStoryboardManifest } from "./director-linter.mjs";
import { exportVerticalSpinoff, extractLastFrame, renderProject } from "./ffmpeg-render.mjs";
import { listConfiguredProviders } from "./providers/router.mjs";
import { upscaleVideo } from "./upscale-colab.mjs";
import { generateVoiceover, remuxAudioToVideo } from "./voiceover.mjs";
import { runEpisodePipeline } from "./episode-pipeline.mjs";
import {
  checkSlotSession,
  dispatchToSlot,
  getAllSlotsStatus,
  getDispatchRuntimeStatus,
  reserveLeastBusySlot,
  syncMistakesToMuseSlot,
} from "./muse-driver.mjs";
import {
  buildMuseMistakeBlock,
  listMistakes,
  recordMistake,
} from "./mistake-book.mjs";
import {
  VIDEO_REVIEW_RUBRIC,
  buildMuseHighlightBlock,
  getReferenceBenchmark,
  listHighlights,
  listProjectReviews,
  recordHighlight,
  reviewVideoAndRoute,
  saveReferenceBenchmark,
} from "./craft-review.mjs";
import {
  buildSubtitlesFromManifest,
  burnSubtitlesToVideo,
  extractVideoSlice,
  inspectClipContactSheet,
  inspectClipTechnicalHealth,
  parseSrtFile,
  transcribeWithWhisper,
} from "./subtitle-engine.mjs";
import {
  buildSeriesResumePacket,
  ensureEpisodeDirs,
  initProject,
  listProjects,
  readCharacterBible,
  readShotManifest,
  resolveProjectDir,
  upsertCharacterBible,
  upsertSeriesEpisodeHandoff,
  upsertShots,
} from "./project.mjs";

const server = new McpServer({
  name: "muse-studio",
  version: "1.1.0",
});

function jsonResult(data) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

function slimDispatchResult(res) {
  return {
    slotId: res.slotId,
    role: res.role,
    serialMode: res.serialMode,
    waitedCooldownMs: res.waitedCooldownMs,
    appliedMistakeIds: res.appliedMistakeIds || [],
    appliedHighlightIds: res.appliedHighlightIds || [],
    resolvedPermissionPrompts: (res.resolvedPermissionPrompts || []).length,
    serviceBusy: Boolean(res.serviceBusy),
    timedOut: Boolean(res.timedOut),
    elapsedSec: res.elapsedSec,
    savedFiles: (res.savedFiles || []).map((f) => ({ path: f.path, kind: f.kind, bytes: f.bytes })),
    assistantText: res.assistantText ? String(res.assistantText).slice(0, 260) : "",
    screenshotPath: res.screenshotPath,
  };
}

const SlotIdSchema = z
  .string()
  .min(1)
  .regex(/^[a-zA-Z0-9_-]+$/, "Slot ID may only contain letters, numbers, underscores, and hyphens")
  .describe("Configured Muse account slot ID (e.g. muse1, muse2, muse3, muse4, or any custom slot)");
const AspectEnum = z.enum(["9:16", "16:9", "1:1", "4:3", "3:4", "21:9"]);

function pickBestSlotForRole(role, fallbackSlot = null) {
  const candidates = findSlotsByRole(role);
  if (candidates.length === 0) {
    if (fallbackSlot) {
      return findPrimarySlotForRole(role, fallbackSlot);
    }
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
      "Inspect the configuration, role assignment, profile initialization state, queued tasks, cooldown state, anti-rate-limit serial policy, and existing AI video projects.",
    inputSchema: {},
  },
  async () => {
    return jsonResult({
      dispatch: getDispatchRuntimeStatus(),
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
      permission_policy: z.enum(["deny", "allow_once", "allow_task", "manual"]).optional(),
    },
  },
  async ({ slot, visible, permission_policy }) => {
    const res = await checkSlotSession(slot, { visible, permissionPolicy: permission_policy });
    return jsonResult(res);
  }
);

// 3. Dynamically customize slot role / system prefix / proxy
server.registerTool(
  "studio_configure_slot",
  {
    title: "Configure Slot Role or Proxy",
    description:
      "Update a Muse slot's label, role, default_media_kind, permission_prompt_policy, system_prefix, email, proxy, or timeout_ms in config/accounts.json.",
    inputSchema: {
      slot: SlotIdSchema,
      label: z.string().optional(),
      role: z.string().optional(),
      default_media_kind: z.enum(["image", "video", "any", "none"]).optional(),
      provider: z.enum(["muse-web", "seedance-api", "kling-api", "http-video-api"]).optional(),
      capabilities: z.array(z.string()).optional(),
      priority: z.number().int().min(1).max(999).optional(),
      api_key_env: z.string().regex(/^$|^[A-Z][A-Z0-9_]*$/).optional(),
      api_base_url: z.string().optional(),
      model: z.string().optional(),
      permission_prompt_policy: z.enum(["deny", "allow_once", "allow_task", "manual"]).optional(),
      email: z.string().optional(),
      proxy: z.string().optional(),
      system_prefix: z.string().optional(),
      timeout_ms: z.number().int().positive().optional(),
    },
  },
  async ({ slot, ...patch }) => {
    const cleanPatch = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    const updated = updateSlotConfig(slot, cleanPatch);
    return jsonResult({ ...updated, proxy: updated.proxy ? redactProxyUrl(updated.proxy) : "" });
  }
);

// 3a. Configure global serial lock & anti-rate-limit cooldown policy
server.registerTool(
  "studio_configure_concurrency",
  {
    title: "Configure Serial Queue & Rate-Limit Cooldown",
    description:
      "Update global_serial, video_serial, min_task_gap_ms, min_video_gap_ms, or busy_cooldown_ms in config/accounts.json to prevent Meta Muse rate-limit errors.",
    inputSchema: {
      global_serial: z.boolean().optional(),
      video_serial: z.boolean().optional(),
      min_task_gap_ms: z.number().int().min(0).optional(),
      min_video_gap_ms: z.number().int().min(0).optional(),
      busy_cooldown_ms: z.number().int().min(0).optional(),
    },
  },
  async (patch) => {
    const cleanPatch = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    const updated = updateConcurrencyConfig(cleanPatch);
    return jsonResult({ concurrency: updated, dispatch: getDispatchRuntimeStatus() });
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
      email: z.string().optional().default(""),
      role: z.string().optional().default("general"),
      provider: z.enum(["muse-web", "seedance-api", "kling-api", "http-video-api"]).optional().default("muse-web"),
      capabilities: z.array(z.string()).optional(),
      priority: z.number().int().min(1).max(999).optional(),
      api_key_env: z.string().regex(/^$|^[A-Z][A-Z0-9_]*$/).optional(),
      api_base_url: z.string().optional(),
      model: z.string().optional(),
      permission_prompt_policy: z.enum(["deny", "allow_once", "allow_task", "manual"]).optional(),
      label: z.string().optional(),
      proxy: z.string().optional().default(""),
      default_media_kind: z.enum(["image", "video", "any", "none"]).optional().default("any"),
      system_prefix: z.string().optional().default(""),
      timeout_ms: z.number().int().positive().optional().default(300000),
    },
  },
  async ({ slot, ...data }) => {
    const created = addSlotConfig(slot, data);
    return jsonResult({ ...created, proxy: created.proxy ? redactProxyUrl(created.proxy) : "" });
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
      target_fps: z.number().int().min(12).max(60).optional().default(24),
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

// 5. Inspect project state (bible + episode manifest)
server.registerTool(
  "studio_get_project",
  {
    title: "Read Project Bible & Episode Shot Manifest",
    description: "Read character-bible.json and the specified episode's shot-manifest.json (defaults to episode 1).",
    inputSchema: {
      project: z.string().min(1),
      episode: z.number().int().min(1).optional().default(1),
    },
  },
  async ({ project, episode }) => {
    const projectDir = resolveProjectDir(project);
    return jsonResult({
      projectDir,
      episode,
      bible: readCharacterBible(projectDir),
      manifest: readShotManifest(projectDir, episode),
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
          voice_profile: z
            .object({
              reference_audio: z.string().optional(),
              prompt_audio: z.string().optional(),
              prompt_text: z.string().optional(),
              default_control: z.string().optional(),
            })
            .optional(),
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

// 7. Update shot manifest (supports multi-episode series via episode number)
server.registerTool(
  "studio_update_manifest",
  {
    title: "Update Episode Shot Manifest",
    description:
      "Add or update storyboard shots in an episode's shot-manifest.json (episode 1 uses root shot-manifest.json; episode >= 2 uses episodes/epNN/shot-manifest.json).",
    inputSchema: {
      project: z.string().min(1),
      episode: z.number().int().min(1).optional().default(1),
      title: z.string().optional(),
      aspect_ratio: AspectEnum.optional(),
      target_fps: z.number().int().min(12).max(60).optional(),
      shots: z.array(
        z.object({
          shot_id: z.string().min(1),
          order_index: z.number().int().optional(),
          title: z.string().optional(),
          assigned_slot: SlotIdSchema.optional(),
          duration_sec: z.number().int().min(4).max(30).optional(),
          chain_from_prev: z.boolean().optional().describe("Auto-prepend previous shot's last_frame_path when running studio_run_episode"),
          camera: z.string().optional(),
          shot_scale: z.enum(["ECU", "CU", "MCU", "MS", "WS", "OTS", "BACK_FOLLOW"]).optional(),
          focus_characters: z.array(z.string()).optional(),
          trim_in_sec: z.number().min(0).optional(),
          trim_out_sec: z.number().positive().optional(),
          transition_to_next: z.enum(["hard_cut", "fade", "dissolve", "j_cut", "l_cut", "none"]).optional(),
          j_cut_lead_sec: z.number().min(0.1).max(1.5).optional(),
          look_grade: z.enum(["none", "dreamy_warm_bloom", "indie_natural"]).optional(),
          engine_preference: z.string().optional(),
          required_capabilities: z.array(z.string()).optional(),
          dialogue: z.string().optional(),
          dialogue_start_sec: z.number().min(0).optional(),
          dialogue_end_sec: z.number().positive().optional(),
          dialogue_cues: z
            .array(
              z.object({
                start: z.number().min(0),
                end: z.number().positive(),
                text: z.string().min(1),
              })
            )
            .optional(),
          audio_notes: z.string().optional(),
          prompt: z.string().optional(),
          reference_images: z.array(z.string()).optional(),
          clip_path: z.string().optional(),
          edited_clip_path: z.string().optional(),
          last_frame_path: z.string().optional(),
          qc_status: z.enum(["pending", "passed", "needs_fix", "fixed"]).optional(),
          qc_defects: z.array(z.string()).optional(),
          qc_notes: z.string().optional(),
          status: z.enum(["pending", "generating", "review", "editing", "done", "approved", "failed"]).optional(),
          notes: z.string().optional(),
        })
      ),
    },
  },
  async ({ project, episode, title, aspect_ratio, target_fps, shots }) => {
    const res = await upsertShots(project, {
      episode,
      title,
      aspectRatio: aspect_ratio,
      targetFps: target_fps,
      shots,
    });
    return jsonResult({
      projectDir: res.projectDir,
      episodeNumber: res.episodeNumber,
      episodeTag: res.episodeTag,
      manifestPath: res.manifestPath,
      shotCount: res.manifest.shots.length,
    });
  }
);

// 8. Specialized tool: Character Modeling & Visual Assets (routes by role "character_modeling", default muse2)
server.registerTool(
  "muse1_character",
  {
    title: "Character Modeling & First-Frame Design (Image Role)",
    description:
      "Dispatch a character design, turnaround sheet, or first-frame key visual generation task to the configured character_modeling slot (current default: muse2, pure image slot). Automatically downloads images into the project's assets/characters directory and updates character-bible.json.",
    inputSchema: {
      project: z.string().min(1).describe("Project name or path"),
      character_id: z.string().min(1).describe("Character or keyframe identifier (used for filename and bible registration)"),
      character_name: z.string().optional(),
      prompt: z.string().min(1).describe("Detailed Muse Image 2 visual prompt"),
      aspect_ratio: AspectEnum.optional().default("9:16"),
      reference_images: z.array(z.string()).optional().default([]),
      slot: SlotIdSchema.optional().describe("Override slot ID (defaults to configured character_modeling slot, e.g. muse2)"),
      new_chat: z.boolean().optional().default(true),
      visible: z.boolean().optional().default(false),
      timeout_ms: z.number().int().positive().optional(),
    },
  },
  async ({ project, character_id, character_name, prompt, aspect_ratio, reference_images, slot, new_chat, visible, timeout_ms }) => {
    const targetSlot = slot || pickBestSlotForRole("character_modeling", "muse2");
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
      project: projectDir,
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
    return jsonResult({ ...slimDispatchResult(result), registeredReferenceImages: imagePaths });
  }
);

// 9. Specialized tool: Primary Video Production (routes by role "video_generation", default muse1 2B slot, strictly serial)
server.registerTool(
  "muse2_video",
  {
    title: "Primary Storyboard Video Clip (Video Role, Serial)",
    description:
      "Dispatch a single Muse Video 2 clip generation task strictly serially to the configured video_generation slot (default: muse1). For shooting a whole episode with zero LLM loop overhead, prefer studio_run_episode.",
    inputSchema: {
      project: z.string().min(1),
      episode: z.number().int().min(1).optional().default(1),
      shot_id: z.string().min(1).describe("Shot identifier, e.g. shot_01"),
      prompt: z.string().min(1).describe("Detailed Muse Video 2 prompt including camera, motion, dialogue, and audio"),
      duration_sec: z.number().int().min(4).max(30).optional().default(12),
      aspect_ratio: AspectEnum.optional().default("9:16"),
      reference_images: z.array(z.string()).optional().default([]),
      slot: SlotIdSchema.optional().describe("Override slot ID (defaults to configured video_generation slot, e.g. muse1)"),
      extract_end_frame: z.boolean().optional().default(true).describe("Auto-extract last PNG frame for seamless continuation of the next shot"),
      new_chat: z.boolean().optional().default(true),
      visible: z.boolean().optional().default(false),
      timeout_ms: z.number().int().positive().optional(),
    },
  },
  async ({
    project,
    episode,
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
    const targetSlot = slot || pickBestSlotForRole("video_generation", "muse1");
    const epPaths = ensureEpisodeDirs(project, episode);
    const fullPrompt = `Generate a ${duration_sec}-second ${aspect_ratio} video with Muse Video 2 (with synchronized native audio):\n${prompt}`;

    const result = await dispatchToSlot({
      slotId: targetSlot,
      prompt: fullPrompt,
      attachments: reference_images,
      outputDir: epPaths.clipsDir,
      filePrefix: shot_id,
      expectMedia: "video",
      project: epPaths.projectDir,
      newChat: new_chat,
      timeoutMs: timeout_ms,
      visible,
    });

    const videoFile = result.savedFiles.find((f) => f.kind === "video") || null;
    let lastFrame = null;
    if (videoFile && extract_end_frame) {
      const safeShot = sanitizeFileSegment(shot_id, "shot");
      const frameTarget = path.join(epPaths.framesDir, `${safeShot}_last_frame.png`);
      lastFrame = await extractLastFrame(videoFile.path, frameTarget).catch(() => null);
    }

    try {
      await upsertShots(epPaths.projectDir, {
        episode: epPaths.episodeNumber,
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

    return jsonResult({ ...slimDispatchResult(result), videoFile, lastFrame });
  }
);

// 10. Specialized tool: Video Editing / Continuation / Serial Standby (routes by role "video_edit_and_extend", default muse3)
server.registerTool(
  "muse3_edit",
  {
    title: "Localized Video Edit or Serial Standby (Edit Role, Serial)",
    description:
      "Dispatch a localized video edit, clip continuation, or serial standby task to the configured video_edit_and_extend slot (default: muse3) under global anti-rate-limit serialization.",
    inputSchema: {
      project: z.string().min(1),
      episode: z.number().int().min(1).optional().default(1),
      shot_id: z.string().min(1),
      source_media_paths: z.array(z.string()).min(1).describe("Source video and/or reference image paths to upload"),
      instruction: z.string().min(1).describe("Natural-language edit or clip continuation instruction"),
      mode: z.enum(["edit", "extend"]).optional().default("edit"),
      duration_sec: z.number().int().min(4).max(30).optional().default(12),
      aspect_ratio: AspectEnum.optional().default("9:16"),
      slot: SlotIdSchema.optional().describe("Override slot ID (defaults to configured video_edit_and_extend slot, e.g. muse3)"),
      new_chat: z.boolean().optional().default(true),
      visible: z.boolean().optional().default(false),
      timeout_ms: z.number().int().positive().optional(),
    },
  },
  async ({
    project,
    episode,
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
    const targetSlot = slot || pickBestSlotForRole("video_edit_and_extend", "muse3");
    const epPaths = ensureEpisodeDirs(project, episode);
    const modeHeader =
      mode === "extend"
        ? `Continue/extend the uploaded clip seamlessly for ${duration_sec} seconds in ${aspect_ratio} with synchronized audio:`
        : `Edit the uploaded video in ${aspect_ratio} while keeping untouched background, identity, and camera motion identical:`;

    const result = await dispatchToSlot({
      slotId: targetSlot,
      prompt: `${modeHeader}\n${instruction}`,
      attachments: source_media_paths,
      outputDir: epPaths.editsDir,
      filePrefix: `${shot_id}_${mode}`,
      expectMedia: "video",
      project: epPaths.projectDir,
      newChat: new_chat,
      timeoutMs: timeout_ms,
      visible,
    });

    const videoFile = result.savedFiles.find((f) => f.kind === "video") || null;
    try {
      await upsertShots(epPaths.projectDir, {
        episode: epPaths.episodeNumber,
        shots: [
          {
            shot_id,
            edited_clip_path: videoFile?.path,
            status: videoFile ? "done" : "review",
            qc_status: videoFile ? "fixed" : "needs_fix",
          },
        ],
      });
    } catch {
      // ignore
    }

    return jsonResult({ ...slimDispatchResult(result), videoFile });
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
      project: z.string().optional().describe("Optional project slug/path for scoped mistake-book rule injection"),
      inject_mistakes: z.boolean().optional().default(true),
      mistake_tags: z.array(z.string()).optional().default([]),
      inject_highlights: z.boolean().optional().default(true),
      max_highlight_recipes: z.number().int().min(1).max(10).optional().default(3),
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
    project,
    inject_mistakes,
    mistake_tags,
    inject_highlights,
    max_highlight_recipes,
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
      project: project ? resolveProjectDir(project) : null,
      injectMistakes: inject_mistakes,
      mistakeTags: mistake_tags,
      injectHighlights: inject_highlights,
      maxHighlightRecipes: max_highlight_recipes,
      newChat: new_chat,
      useSystemPrefix: use_system_prefix,
      visible,
      timeoutMs: timeout_ms,
    });
    return jsonResult(slimDispatchResult(res));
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
      episode: z.number().int().min(1).optional().default(1),
      clip_paths: z.array(z.string()).optional(),
      output_path: z.string().optional(),
      aspect_ratio: AspectEnum.optional(),
      fps: z.number().int().min(12).max(60).optional(),
      match_source_fps: z.boolean().optional().default(true).describe("Preserve source clip native FPS (e.g. 24fps) to avoid frame duplication judder"),
      normalize_audio: z.boolean().optional().default(true),
      crf: z.number().int().min(12).max(28).optional().default(18),
      transition: z.enum(["none", "hard_cut", "fade", "dissolve", "wipeleft", "wiperight", "smoothleft", "smoothright", "j_cut"]).optional().default("none"),
      transition_sec: z.number().min(0.1).max(2.0).optional().default(0.4),
      j_cut_lead_sec: z.number().min(0.1).max(1.5).optional().default(0.5),
      look_grade: z.enum(["none", "dreamy_warm_bloom", "indie_natural"]).optional().default("none"),
      bgm_path: z.string().optional().describe("Optional background music audio file (.mp3/.wav/.m4a)"),
      bgm_mood: z.string().optional().describe("Optional BGM mood tag resolved from ~/.muse-studio/bgm/catalog.json when bgm_path is omitted"),
      bgm_volume: z.number().min(0.02).max(1.0).optional().describe("Optional BGM volume override (omitted uses catalog track default_volume or 0.18)"),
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
      export_vertical_spinoff: z
        .boolean()
        .optional()
        .default(false)
        .describe("Also derive a 9:16 (1080x1920) vertical spinoff with blurred background, uncropped centered 16:9 frame, optional title banner, and vertical captions"),
      vertical_bg_style: z.enum(["blur", "black"]).optional().default("blur"),
      vertical_title: z.string().optional().default(""),
      vertical_subtitle: z.string().optional().default(""),
      vertical_output_path: z.string().optional(),
    },
  },
  async ({
    project,
    episode,
    clip_paths,
    output_path,
    aspect_ratio,
    fps,
    match_source_fps,
    normalize_audio,
    crf,
    transition,
    transition_sec,
    j_cut_lead_sec,
    look_grade,
    bgm_path,
    bgm_mood,
    bgm_volume,
    bgm_ducking,
    burn_subtitles,
    srt_path,
    subtitle_cues,
    export_vertical_spinoff,
    vertical_bg_style,
    vertical_title,
    vertical_subtitle,
    vertical_output_path,
  }) => {
    const res = await renderProject({
      project,
      episode,
      clipPaths: clip_paths,
      outputPath: output_path,
      aspectRatio: aspect_ratio,
      fps,
      matchSourceFps: match_source_fps,
      normalizeAudio: normalize_audio,
      crf,
      transition,
      transitionSec: transition_sec,
      jCutLeadSec: j_cut_lead_sec,
      lookGrade: look_grade,
      bgmPath: bgm_path,
      bgmMood: bgm_mood,
      bgmVolume: bgm_volume,
      bgmDucking: bgm_ducking,
      burnSubtitles: burn_subtitles,
      srtPath: srt_path,
      subtitleCues: subtitle_cues,
      exportVerticalSpinoff: export_vertical_spinoff,
      verticalBgStyle: vertical_bg_style,
      verticalTitle: vertical_title,
      verticalSubtitle: vertical_subtitle,
      verticalOutputPath: vertical_output_path,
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
      episode: z.number().int().min(1).optional().default(1),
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
    episode,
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
        episode,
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

// 16. Specialized tool: Episode Cover / Poster Generator (routes by role "character_modeling", default muse2)
server.registerTool(
  "muse1_cover",
  {
    title: "Generate Episode Cover / Thumbnail (Image Role)",
    description:
      "Dispatch a high-CTR cover/thumbnail generation task to the configured character_modeling slot (default: muse2) using Muse Image 2 typography + character references, saving into assets/final/.",
    inputSchema: {
      project: z.string().min(1),
      episode: z.number().int().min(1).optional().default(1),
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
  async ({ project, episode, cover_id, headline_text, visual_prompt, aspect_ratio, reference_images, slot, visible, timeout_ms }) => {
    const targetSlot = slot || pickBestSlotForRole("character_modeling", "muse2");
    const epPaths = ensureEpisodeDirs(project, episode);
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
      outputDir: epPaths.finalDir,
      filePrefix: safeCover,
      expectMedia: "image",
      project: epPaths.projectDir,
      newChat: true,
      timeoutMs: timeout_ms,
      visible,
    });
    const coverFile = result.savedFiles.find((f) => f.kind === "image") || null;
    if (coverFile) {
      await upsertSeriesEpisodeHandoff(epPaths.projectDir, {
        episode_number: epPaths.episodeNumber,
        cover_path: coverFile.path,
      }).catch(() => {});
    }
    return jsonResult({ ...slimDispatchResult(result), coverFile });
  }
);

// 17. Record a visual/audio defect into Muse's persistent Mistake Book
server.registerTool(
  "studio_record_mistake",
  {
    title: "Record Visual Defect into Muse Mistake Book",
    description:
      "Save a detected video/image visual defect and its actionable Muse rule into the persistent Muse Mistake Book (global or project-scoped). Future prompts sent to Muse automatically inject relevant rules so Muse does not repeat the mistake.",
    inputSchema: {
      id: z.string().optional(),
      scope: z.enum(["global", "project"]).optional().default("global"),
      project: z.string().optional().describe("Required when scope is project"),
      media_kind: z.enum(["video", "image", "all"]).optional().default("video"),
      category: z
        .enum([
          "physics_lighting",
          "anatomy_hands",
          "prop_continuity",
          "action_staging",
          "audio_lipsync",
          "identity_wardrobe",
          "general",
        ])
        .optional()
        .default("physics_lighting"),
      severity: z.enum(["critical", "high", "medium"]).optional().default("high"),
      tags: z.array(z.string()).optional().default([]),
      defect_observed: z.string().min(1).describe("Concrete defect observed during visual QC"),
      root_cause: z.string().optional().default(""),
      muse_rule: z.string().min(1).describe("Concise, strict English guardrail rule injected directly into Muse prompts and memory"),
      positive_replacement: z.string().optional().default(""),
      source_shot: z.string().optional().default(""),
    },
  },
  async ({
    id,
    scope,
    project,
    media_kind,
    category,
    severity,
    tags,
    defect_observed,
    root_cause,
    muse_rule,
    positive_replacement,
    source_shot,
  }) => {
    const res = recordMistake({
      id,
      scope,
      project,
      mediaKind: media_kind,
      category,
      severity,
      tags,
      defectObserved: defect_observed,
      rootCause: root_cause,
      museRule: muse_rule,
      positiveReplacement: positive_replacement,
      sourceShot: source_shot,
    });
    return jsonResult(res);
  }
);

// 18. List Muse Mistake Book entries & preview injected guardrail block
server.registerTool(
  "studio_list_mistakes",
  {
    title: "List Muse Mistake Book Rules",
    description:
      "Inspect all active global and optional project-scoped rules stored for Muse, plus optionally preview the exact guardrail block injected for a sample prompt.",
    inputSchema: {
      project: z.string().optional(),
      media_kind: z.enum(["video", "image", "all", "any"]).optional(),
      preview_prompt: z.string().optional().describe("Optional prompt text to preview which rules will be injected to Muse"),
    },
  },
  async ({ project, media_kind, preview_prompt }) => {
    const entries = listMistakes({ project: project || null, includeGlobal: true, mediaKind: media_kind || null });
    const preview = preview_prompt
      ? buildMuseMistakeBlock({ prompt: preview_prompt, mediaKind: media_kind || "video", project: project || null })
      : null;
    return jsonResult({ count: entries.length, entries, preview });
  }
);

// 19. Sync unsynced mistake-book rules directly into a Muse slot's persistent account memory
server.registerTool(
  "studio_sync_mistakes_to_muse",
  {
    title: "Sync Mistake Book to Muse Account Memory",
    description:
      "Send unsynced visual quality & physics guardrails directly to a Muse account slot as a text-only memory update (no image/video generated, strictly serial) so Muse remembers them across chats.",
    inputSchema: {
      slot: SlotIdSchema,
      project: z.string().optional(),
      force_all: z.boolean().optional().default(false),
      visible: z.boolean().optional().default(false),
      timeout_ms: z.number().int().positive().optional().default(120000),
    },
  },
  async ({ slot, project, force_all, visible, timeout_ms }) => {
    const res = await syncMistakesToMuseSlot({
      slotId: slot,
      project: project || null,
      forceAll: force_all,
      visible,
      timeoutMs: timeout_ms,
    });
    return jsonResult(res);
  }
);

// 20. Automated End-to-End Serial Episode Runner (Zero LLM calls between shots)
server.registerTool(
  "studio_run_episode",
  {
    title: "Run Whole Episode Pipeline Serially (Zero LLM Loop)",
    description:
      "Execute an entire episode's pending/failed shots locally and strictly serially in ONE call: auto-injects Muse Mistake Book rules, observes anti-rate-limit cooldowns, auto-resolves permission prompts, retries upstream serviceBusy with serial fallback, chains previous shot last frames, runs zero-token FFmpeg health checks & speech-window estimation, renders native-FPS BT.709 MP4 with synced subtitles, extracts the episode ending frame for Episode N+1 continuity, and returns ONE compact episode overview QC contact sheet.",
    inputSchema: {
      project: z.string().min(1),
      episode: z.number().int().min(1).optional().default(1),
      only_shot_ids: z.array(z.string()).optional().describe("Optional subset of shot_ids to shoot or reshoot"),
      force_reshoot: z.boolean().optional().default(false),
      primary_slot: SlotIdSchema.optional(),
      fallback_slot: z
        .union([z.literal(""), SlotIdSchema])
        .optional()
        .describe("Standby slot for serial fallback after busy retries (pass empty string to disable)"),
      max_busy_retries: z.number().int().min(0).max(5).optional().default(2),
      auto_chain_last_frame: z.boolean().optional().default(true),
      auto_render: z.boolean().optional().default(true),
      transition: z.enum(["none", "hard_cut", "fade", "dissolve", "wipeleft", "wiperight", "smoothleft", "smoothright", "j_cut"]).optional().default("none"),
      transition_sec: z.number().min(0.1).max(2.0).optional().default(0.4),
      j_cut_lead_sec: z.number().min(0.1).max(1.5).optional().default(0.5),
      look_grade: z.enum(["none", "dreamy_warm_bloom", "indie_natural"]).optional().default("none"),
      bgm_path: z.string().optional(),
      bgm_mood: z.string().optional(),
      bgm_volume: z.number().min(0.02).max(1.0).optional(),
      bgm_ducking: z.boolean().optional().default(true),
      preferred_provider: z.string().optional(),
      allow_cross_provider_failover: z.boolean().optional().default(false),
      auto_fix_no_music: z.boolean().optional().default(true),
      burn_subtitles: z.boolean().optional().default(true),
      output_path: z.string().optional(),
      export_vertical_spinoff: z
        .boolean()
        .optional()
        .default(false)
        .describe("When shooting 16:9 widescreen, also derive a 9:16 vertical spinoff with blurred background & vertical subtitles at zero Muse quota cost"),
      vertical_bg_style: z.enum(["blur", "black"]).optional().default("blur"),
      vertical_title: z.string().optional().default(""),
      vertical_subtitle: z.string().optional().default(""),
      frames_per_clip: z.number().int().min(1).max(6).optional().default(3),
      tile_width: z.number().int().min(160).max(480).optional().default(260),
      visible: z.boolean().optional().default(false),
    },
  },
  async ({
    project,
    episode,
    only_shot_ids,
    force_reshoot,
    primary_slot,
    fallback_slot,
    max_busy_retries,
    auto_chain_last_frame,
    auto_render,
    transition,
    transition_sec,
    j_cut_lead_sec,
    look_grade,
    bgm_path,
    bgm_mood,
    bgm_volume,
    bgm_ducking,
    preferred_provider,
    allow_cross_provider_failover,
    auto_fix_no_music,
    burn_subtitles,
    output_path,
    export_vertical_spinoff,
    vertical_bg_style,
    vertical_title,
    vertical_subtitle,
    frames_per_clip,
    tile_width,
    visible,
  }) => {
    const res = await runEpisodePipeline({
      project,
      episode,
      onlyShotIds: only_shot_ids,
      forceReshoot: force_reshoot,
      primarySlot: primary_slot,
      fallbackSlot: fallback_slot,
      maxBusyRetries: max_busy_retries,
      autoChainLastFrame: auto_chain_last_frame,
      autoRender: auto_render,
      transition,
      transitionSec: transition_sec,
      jCutLeadSec: j_cut_lead_sec,
      lookGrade: look_grade,
      bgmPath: bgm_path,
      bgmMood: bgm_mood,
      bgmVolume: bgm_volume,
      bgmDucking: bgm_ducking,
      preferredProvider: preferred_provider,
      allowCrossProviderFailover: allow_cross_provider_failover,
      autoFixNoMusicForBgm: auto_fix_no_music,
      burnSubtitles: burn_subtitles,
      renderOutputPath: output_path,
      exportVerticalSpinoff: export_vertical_spinoff,
      verticalBgStyle: vertical_bg_style,
      verticalTitle: vertical_title,
      verticalSubtitle: vertical_subtitle,
      framesPerClip: frames_per_clip,
      tileWidth: tile_width,
      visible,
    });
    return jsonResult(res);
  }
);

// 21. Cross-Session Series Resume Packet (1 call to continue Episode N+1 in a fresh chat)
server.registerTool(
  "studio_resume_series",
  {
    title: "Resume Series in Fresh Session (Cross-Episode Handoff)",
    description:
      "Load a compact continuity packet when starting Episode N in a new clean chat: returns locked character-bible references, previous episode ending summary, cliffhanger, character states, ending_frame_path for seamless visual continuation, active Muse Mistake Book summary, and nextEpisodeNumber.",
    inputSchema: {
      project: z.string().min(1),
    },
  },
  async ({ project }) => {
    const packet = buildSeriesResumePacket(project);
    const mistakes = listMistakes({ project: packet.projectDir, includeGlobal: true, activeOnly: true });
    const highlights = listHighlights({ project: packet.projectDir, includeGlobal: true, activeOnly: true });
    const refBenchmark = getReferenceBenchmark(packet.projectDir);
    return jsonResult({
      ...packet,
      activeMistakeBook: {
        count: mistakes.length,
        rules: mistakes.map((m) => ({
          id: m.id,
          category: m.category,
          severity: m.severity,
          positive_replacement: m.positive_replacement,
        })),
      },
      activeHighlightBook: {
        count: highlights.length,
        recipes: highlights.slice(0, 10).map((h) => ({
          id: h.id,
          title: h.title,
          category: h.category,
          score: h.score,
          craft_pattern: h.craft_pattern,
        })),
      },
      referenceBenchmark: refBenchmark?.benchmark || null,
    });
  }
);

// 22. Save Episode Plot & Continuity Handoff for Next Session
server.registerTool(
  "studio_save_episode_handoff",
  {
    title: "Save Episode Continuity Handoff (Series Memory)",
    description:
      "Persist an episode's plot summary, cliffhanger, character states, ending_frame_path, cover_path, and completion status into series-memory.json so a fresh session can seamlessly continue Episode N+1.",
    inputSchema: {
      project: z.string().min(1),
      episode: z.number().int().min(1),
      title: z.string().optional(),
      ending_summary: z.string().optional(),
      cliffhanger: z.string().optional(),
      character_states: z.record(z.string()).optional(),
      ending_frame_path: z.string().optional(),
      final_video_path: z.string().optional(),
      cover_path: z.string().optional(),
      status: z.enum(["in_progress", "review", "completed", "approved"]).optional(),
    },
  },
  async ({
    project,
    episode,
    title,
    ending_summary,
    cliffhanger,
    character_states,
    ending_frame_path,
    final_video_path,
    cover_path,
    status,
  }) => {
    const res = await upsertSeriesEpisodeHandoff(project, {
      episode_number: episode,
      title,
      ending_summary,
      cliffhanger,
      character_states,
      ending_frame_path,
      final_video_path,
      cover_path,
      status,
    });
    return jsonResult({
      memoryPath: res.memoryPath,
      episode: res.episode,
    });
  }
);

// 23. Surgical Video Slice & Zero-Token Technical Health Check (Tier-3 Focused QC)
server.registerTool(
  "studio_slice_clip",
  {
    title: "Slice Clip Segment & Run Technical Health Check",
    description:
      "Run zero-token FFmpeg technical health check (black frames, silence, volume, duration) and optionally extract a short 3-5s MP4 slice for low-cost focused visual inspection of a suspected defect.",
    inputSchema: {
      video_path: z.string().min(1),
      start_sec: z.number().min(0).optional(),
      duration_sec: z.number().min(0.5).max(15).optional().default(4),
      output_path: z.string().optional(),
      health_only: z.boolean().optional().default(false),
    },
  },
  async ({ video_path, start_sec, duration_sec, output_path, health_only }) => {
    const health = await inspectClipTechnicalHealth(video_path);
    const slice =
      !health_only && start_sec !== undefined
        ? await extractVideoSlice(video_path, { startSec: start_sec, durationSec: duration_sec, outputPath: output_path })
        : null;
    return jsonResult({ health, slice });
  }
);

// 24. Derive a 9:16 vertical spinoff from any 16:9 widescreen video (zero Muse quota)
server.registerTool(
  "studio_export_vertical",
  {
    title: "Derive 9:16 Vertical Spinoff from 16:9 Video",
    description:
      "Convert any 16:9 widescreen MP4 into a 1080x1920 vertical social-feed spinoff locally via FFmpeg at zero Muse quota cost: keeps full uncropped 16:9 video centered, fills top/bottom with live Gaussian blur (or cinema black), optional top title/subtitle banner, and optional synced CJK captions below the frame.",
    inputSchema: {
      video_path: z.string().min(1),
      output_path: z.string().optional(),
      bg_style: z.enum(["blur", "black"]).optional().default("blur"),
      blur_sigma: z.number().min(4).max(60).optional().default(28),
      title: z.string().optional().default(""),
      subtitle: z.string().optional().default(""),
      srt_path: z.string().optional(),
      project: z.string().optional().describe("Optional project slug to pull timed subtitles from shot-manifest.json"),
      episode: z.number().int().min(1).optional().default(1),
      transition_sec: z.number().min(0).max(2).optional().default(0),
      crf: z.number().int().min(12).max(28).optional().default(18),
    },
  },
  async ({
    video_path,
    output_path,
    bg_style,
    blur_sigma,
    title,
    subtitle,
    srt_path,
    project,
    episode,
    transition_sec,
    crf,
  }) => {
    let cues = null;
    if (!srt_path && project) {
      cues = await buildSubtitlesFromManifest(project, {
        episode,
        transitionSec: transition_sec,
        maxCharsPerLine: 15,
      });
    }
    const res = await exportVerticalSpinoff({
      videoPath: video_path,
      outputPath: output_path,
      bgStyle: bg_style,
      blurSigma: blur_sigma,
      title,
      subtitle,
      cues,
      srtPath: srt_path || null,
      crf,
    });
    return jsonResult(res);
  }
);

// 25. Upscale 720p video to 1080p/2K/4K via Colab Real-ESRGAN GPU or local FFmpeg fallback
server.registerTool(
  "studio_upscale_video",
  {
    title: "Upscale Video to 1080p/2K/4K (Colab Real-ESRGAN / Local)",
    description:
      "Upscale 720p Muse Video 2 clips or full episodes to 1080p/2K/4K while preserving original audio untouched. Supports `preset: 'live'` (realesr-general-x4v3 for live-action/UGC/short drama) and `preset: 'anime'` (realesr-animevideov3 for comic-drama/anime) on Google Colab T4 GPU (auto-stops VM in finally), plus offline `backend: 'local'` FFmpeg Lanczos+CAS sharpening fallback.",
    inputSchema: {
      video_path: z.string().min(1),
      output_path: z.string().optional(),
      preset: z.enum(["live", "anime"]).optional().default("live"),
      scale: z.union([z.literal(2), z.literal(4)]).optional().default(2),
      target_height: z.number().int().min(720).max(2160).optional(),
      denoise_strength: z.number().min(0).max(1).optional(),
      tile: z.number().int().min(0).max(1024).optional().default(400),
      gpu: z.enum(["T4", "L4", "A100", "H100"]).optional().default("T4"),
      backend: z.enum(["colab", "local"]).optional().default("colab"),
      auth_mode: z.enum(["oauth2", "adc"]).optional().default("oauth2"),
      crf: z.number().int().min(12).max(28).optional().default(18),
    },
  },
  async ({
    video_path,
    output_path,
    preset,
    scale,
    target_height,
    denoise_strength,
    tile,
    gpu,
    backend,
    auth_mode,
    crf,
  }) => {
    const res = await upscaleVideo({
      videoPath: video_path,
      outputPath: output_path || null,
      preset,
      scale,
      targetHeight: target_height || null,
      denoiseStrength: denoise_strength,
      tile,
      gpu,
      backend,
      authMode: auth_mode,
      crf,
    });
    return jsonResult(res);
  }
);

// 26. Generate 48kHz Voiceover & Dialects via VoxCPM2 (Local MPS or Colab T4) + Optional Remux
server.registerTool(
  "studio_voiceover",
  {
    title: "Generate 48kHz Voiceover & SRT Timestamps (VoxCPM2)",
    description:
      "Synthesize expressive 48kHz speech in 30 languages + 9 Chinese dialects (voice design or controllable voice cloning) with OpenBMB VoxCPM2 and export synced .timestamps.json + .srt subtitles. Runs locally on Apple Silicon MPS (`backend: 'local'`) or on remote Colab T4 GPU (`backend: 'colab'`). Optionally remuxes the 48kHz voiceover directly onto a video with zero video re-encoding.",
    inputSchema: {
      text: z.string().min(1),
      output_path: z.string().optional(),
      mode: z.enum(["auto", "design", "clone"]).optional().default("auto"),
      control: z.string().optional().default("").describe("Voice design / style instruction (e.g. '年轻女性，四川话，语速轻快，带笑意')"),
      reference_audio: z.string().optional().describe("10-12s clean reference WAV for voice cloning"),
      prompt_audio: z.string().optional().describe("Optional continuation prompt WAV (requires prompt_text)"),
      prompt_text: z.string().optional().default(""),
      cfg_value: z.number().min(0.1).max(10).optional().default(2.0),
      inference_timesteps: z.number().int().min(1).max(50).optional().default(10),
      seed: z.number().int().optional(),
      timestamps: z.boolean().optional().default(true),
      timestamp_level: z.enum(["segment", "word", "char"]).optional().default("word"),
      timestamp_language: z.string().optional().default("zh"),
      backend: z.enum(["local", "colab"]).optional().default("local"),
      device: z.enum(["auto", "mps", "cpu", "cuda"]).optional().default("auto"),
      gpu: z.enum(["T4", "L4", "A100"]).optional().default("T4"),
      auth_mode: z.enum(["oauth2", "adc"]).optional().default("oauth2"),
      remux_to_video_path: z.string().optional(),
      remux_output_path: z.string().optional(),
      mix_original_audio: z.boolean().optional().default(false),
      original_audio_volume: z.number().min(0).max(2).optional().default(0.25),
    },
  },
  async ({
    text,
    output_path,
    mode,
    control,
    reference_audio,
    prompt_audio,
    prompt_text,
    cfg_value,
    inference_timesteps,
    seed,
    timestamps,
    timestamp_level,
    timestamp_language,
    backend,
    device,
    gpu,
    auth_mode,
    remux_to_video_path,
    remux_output_path,
    mix_original_audio,
    original_audio_volume,
  }) => {
    const res = await generateVoiceover({
      text,
      outputPath: output_path || null,
      mode,
      control,
      referenceAudio: reference_audio || null,
      promptAudio: prompt_audio || null,
      promptText: prompt_text || "",
      cfgValue: cfg_value,
      inferenceTimesteps: inference_timesteps,
      seed: seed ?? null,
      timestamps,
      timestampLevel: timestamp_level,
      timestampLanguage: timestamp_language,
      backend,
      device,
      gpu,
      authMode: auth_mode,
      remuxToVideoPath: remux_to_video_path || null,
      remuxOutputPath: remux_output_path || null,
      mixOriginalAudio: mix_original_audio,
      originalAudioVolume: original_audio_volume,
    });
    return jsonResult(res);
  }
);

// 27. Lossless Audio Remux / Ambience Mixing onto Video (`-c:v copy`)
server.registerTool(
  "studio_remux_audio",
  {
    title: "Remux High-Fidelity Audio onto Video (Zero Video Re-encode)",
    description:
      "Replace or mix a high-fidelity WAV/MP3 voiceover or original soundtrack onto an MP4 video using `-c:v copy` (zero visual generation loss, 48kHz AAC 256kbps + optional -14 LUFS loudness normalization).",
    inputSchema: {
      video_path: z.string().min(1),
      audio_path: z.string().min(1),
      output_path: z.string().optional(),
      mix_original: z.boolean().optional().default(false),
      original_volume: z.number().min(0).max(2).optional().default(0.25),
      voice_volume: z.number().min(0.1).max(3).optional().default(1.0),
      normalize_loudness: z.boolean().optional().default(true),
    },
  },
  async ({
    video_path,
    audio_path,
    output_path,
    mix_original,
    original_volume,
    voice_volume,
    normalize_loudness,
  }) => {
    const res = await remuxAudioToVideo({
      videoPath: video_path,
      audioPath: audio_path,
      outputPath: output_path || null,
      mixOriginal: mix_original,
      originalVolume: original_volume,
      voiceVolume: voice_volume,
      normalizeLoudness: normalize_loudness,
    });
    return jsonResult(res);
  }
);

// 28. Pre-Shoot Zero-Token Director Storyboard Linter
server.registerTool(
  "studio_lint_storyboard",
  {
    title: "Lint Episode Storyboard Against Cinema Grammar",
    description:
      "Audit an episode's shot-manifest.json at zero token cost before shooting: checks shot-scale variety (no 3+ consecutive frontal shots), focal character cap (<=3), colloquial dialogue brevity & 30%+ breathing room, conflicting camera trajectories, and per-clip 'no music' guards for unified BGM.",
    inputSchema: {
      project: z.string().min(1),
      episode: z.number().int().min(1).optional().default(1),
      has_unified_bgm: z.boolean().optional().default(true),
      auto_fix_no_music: z.boolean().optional().default(false).describe("Persist missing 'no music' guards directly into shot-manifest.json"),
    },
  },
  async ({ project, episode, has_unified_bgm, auto_fix_no_music }) => {
    const report = lintStoryboardManifest(project, {
      episode,
      hasUnifiedBgm: has_unified_bgm,
      autoFix: auto_fix_no_music,
    });
    if (auto_fix_no_music && report.patchedShots.length > 0) {
      await upsertShots(project, { episode, shots: report.patchedShots });
    }
    return jsonResult(report);
  }
);

// 29. Local Mood-Tagged BGM Library Manager
server.registerTool(
  "studio_list_bgm",
  {
    title: "List or Register Mood-Tagged BGM Tracks",
    description:
      "Inspect local BGM tracks under ~/.muse-studio/bgm/catalog.json by mood (nostalgic_warm_piano, cny_festive_strings, epic_anime_battle, suspense_indie_ambient, comedy_light_pluck) or register a new local audio track into the library.",
    inputSchema: {
      action: z.enum(["list", "register"]).optional().default("list"),
      mood: z.string().optional(),
      id: z.string().optional(),
      file_path: z.string().optional(),
      title: z.string().optional(),
      tags: z.array(z.string()).optional(),
      bpm: z.number().positive().optional(),
      climax_sec: z.number().min(0).optional(),
      default_volume: z.number().min(0.02).max(1.0).optional().default(0.18),
      copy_into_library: z.boolean().optional().default(true),
    },
  },
  async ({ action, mood, id, file_path, title, tags, bpm, climax_sec, default_volume, copy_into_library }) => {
    if (action === "register") {
      if (!file_path) throw new Error("file_path is required when action='register'");
      const res = await registerBgmTrack({
        id,
        filePath: file_path,
        mood: mood || "nostalgic_warm_piano",
        title,
        tags,
        bpm,
        climaxSec: climax_sec,
        defaultVolume: default_volume,
        copyIntoLibrary: copy_into_library,
      });
      return jsonResult(res);
    }
    return jsonResult(listBgmTracks({ mood: mood || null }));
  }
);

// 30. Character-Locked Expressive Dubbing + Auto-Synced Subtitle Writeback (VoxCPM2)
server.registerTool(
  "studio_dub_shot",
  {
    title: "Dub Shot Dialogue with Character Voice Profile & Sync Subtitles",
    description:
      "Re-voice a shot's key dialogue via VoxCPM2 using the character's voice_profile from character-bible.json (or explicit reference audio/control), mix over attenuated scene ambience at start_sec with zero video re-encoding, and write exact synced dialogue_cues back to shot-manifest.json.",
    inputSchema: {
      project: z.string().min(1),
      episode: z.number().int().min(1).optional().default(1),
      shot_id: z.string().min(1),
      character_id: z.string().optional(),
      text: z.string().optional(),
      control: z.string().optional(),
      reference_audio: z.string().optional(),
      prompt_audio: z.string().optional(),
      prompt_text: z.string().optional(),
      start_sec: z.number().min(0).optional().default(0),
      mix_original_audio: z.boolean().optional().default(true),
      original_audio_volume: z.number().min(0).max(2).optional().default(0.22),
      backend: z.enum(["local", "colab"]).optional().default("local"),
      device: z.enum(["auto", "mps", "cpu", "cuda"]).optional().default("auto"),
      gpu: z.enum(["T4", "L4", "A100"]).optional().default("T4"),
      seed: z.number().int().optional(),
      update_manifest: z.boolean().optional().default(true),
    },
  },
  async ({
    project,
    episode,
    shot_id,
    character_id,
    text,
    control,
    reference_audio,
    prompt_audio,
    prompt_text,
    start_sec,
    mix_original_audio,
    original_audio_volume,
    backend,
    device,
    gpu,
    seed,
    update_manifest,
  }) => {
    const res = await dubShotDialogue({
      project,
      episode,
      shotId: shot_id,
      characterId: character_id || null,
      text: text || null,
      control,
      referenceAudio: reference_audio || null,
      promptAudio: prompt_audio || null,
      promptText: prompt_text,
      startSec: start_sec,
      mixOriginalAudio: mix_original_audio,
      originalAudioVolume: original_audio_volume,
      backend,
      device,
      gpu,
      seed,
      updateManifest: update_manifest,
    });
    return jsonResult(res);
  }
);

// 31. Inspect Multi-Engine Providers & Capabilities
server.registerTool(
  "studio_list_providers",
  {
    title: "List Configured Video/Image Engine Providers & Capabilities",
    description:
      "Inspect all configured slots across muse-web, seedance-api, kling-api, and custom HTTP video gateways, including capability tags, priority order, and live readiness (profile initialized or API key env var set).",
    inputSchema: {},
  },
  async () => {
    return jsonResult(listConfiguredProviders());
  }
);

// 32. Record a high-scoring cinematic craft technique into the Highlight Book (金镜集)
server.registerTool(
  "studio_record_highlight",
  {
    title: "Record Proven Craft Technique into Muse Highlight Book (金镜集)",
    description:
      "Save a high-scoring, proven video/image visual craft recipe (camera arc, transition, parallax, staging, lighting, or hook) into the persistent Highlight Book (金镜集). Future prompts automatically inject matching high-scoring recipes alongside Mistake Book guardrails.",
    inputSchema: {
      id: z.string().optional(),
      scope: z.enum(["global", "project"]).optional().default("global"),
      project: z.string().optional().describe("Required when scope is project"),
      media_kind: z.enum(["video", "image", "all"]).optional().default("video"),
      category: z
        .enum([
          "camera_transition",
          "pacing_suspense",
          "performance_choreography",
          "art_lighting",
          "character_consistency",
          "framing_composition",
          "audio_sync",
          "creative_hook",
        ])
        .optional()
        .default("camera_transition"),
      score: z.number().min(0).max(10).optional().default(9.0),
      tags: z.array(z.string()).optional().default([]),
      title: z.string().optional().default(""),
      highlight_observed: z.string().min(1).describe("What looked genuinely outstanding in the inspected video/image"),
      why_it_worked: z.string().optional().default("").describe("Director rationale for why this elevated craft quality"),
      craft_pattern: z.string().min(1).describe("Concise reusable English prompt pattern injected into future matching shots"),
      applicable_scenes: z.string().optional().default(""),
      source_shot: z.string().optional().default(""),
    },
  },
  async ({
    id,
    scope,
    project,
    media_kind,
    category,
    score,
    tags,
    title,
    highlight_observed,
    why_it_worked,
    craft_pattern,
    applicable_scenes,
    source_shot,
  }) => {
    return jsonResult(
      recordHighlight({
        id,
        scope,
        project,
        mediaKind: media_kind,
        category,
        score,
        tags,
        title,
        highlightObserved: highlight_observed,
        whyItWorked: why_it_worked,
        craftPattern: craft_pattern,
        applicableScenes: applicable_scenes,
        sourceShot: source_shot,
      })
    );
  }
);

// 33. List Highlight Book (金镜集) recipes & preview injected block
server.registerTool(
  "studio_list_highlights",
  {
    title: "List Muse Highlight Book Recipes (金镜集)",
    description:
      "Inspect all active global and optional project-scoped high-scoring craft recipes stored in the Highlight Book (金镜集), plus optionally preview the exact positive craft block injected for a sample prompt.",
    inputSchema: {
      project: z.string().optional(),
      media_kind: z.enum(["video", "image", "all", "any"]).optional(),
      preview_prompt: z.string().optional().describe("Optional prompt text to preview which golden recipes will be injected"),
    },
  },
  async ({ project, media_kind, preview_prompt }) => {
    const entries = listHighlights({ project: project || null, includeGlobal: true, mediaKind: media_kind || null });
    const preview = preview_prompt
      ? buildMuseHighlightBlock({ prompt: preview_prompt, mediaKind: media_kind || "video", project: project || null })
      : null;
    return jsonResult({ count: entries.length, entries, preview, rubric: VIDEO_REVIEW_RUBRIC });
  }
);

// 34. Save a user-shared reference video benchmark for mandatory post-generation gap comparison
server.registerTool(
  "studio_save_reference_benchmark",
  {
    title: "Save Reference Video Benchmark Dossier",
    description:
      "Persist a user-shared reference video URL/local file and its forensic breakdown (duration, visual style, reveal timing, key techniques, shot timeline) into reference-benchmark.json so every generated video is systematically compared against it.",
    inputSchema: {
      project: z.string().min(1),
      source_url: z.string().optional().default(""),
      local_path: z.string().optional().default(""),
      platform: z.string().optional().default(""),
      title: z.string().optional().default(""),
      author: z.string().optional().default(""),
      duration_sec: z.number().positive().optional(),
      aspect_ratio: z.string().optional().default(""),
      visual_style: z.string().optional().default(""),
      bgm_vibe: z.string().optional().default(""),
      reveal_timing: z.record(z.union([z.number(), z.string()])).optional().default({}),
      key_techniques: z.array(z.string()).optional().default([]),
      shot_timeline: z.array(z.record(z.any())).optional().default([]),
      notes: z.string().optional().default(""),
    },
  },
  async ({
    project,
    source_url,
    local_path,
    platform,
    title,
    author,
    duration_sec,
    aspect_ratio,
    visual_style,
    bgm_vibe,
    reveal_timing,
    key_techniques,
    shot_timeline,
    notes,
  }) => {
    return jsonResult(
      saveReferenceBenchmark({
        project,
        sourceUrl: source_url,
        localPath: local_path,
        platform,
        title,
        author,
        durationSec: duration_sec,
        aspectRatio: aspect_ratio,
        visualStyle: visual_style,
        bgmVibe: bgm_vibe,
        revealTiming: reveal_timing,
        keyTechniques: key_techniques,
        shotTimeline: shot_timeline,
        notes,
      })
    );
  }
);

// 35. 8-Dimension Professional Video Review + Auto-Routing to Highlight Book (金镜集) & Mistake Book (错题集) + Reference Gap Analysis
server.registerTool(
  "studio_review_video",
  {
    title: "Score Video on 8 Professional Dimensions & Auto-Route to Highlight/Mistake Books",
    description:
      "Evaluate any generated shot or final master video across 8 professional film/animation dimensions (cinematography_transitions, pacing_suspense, performance_choreography, art_style_consistency, identity_anatomy_physics, framing_composition, audio_visual_sync, originality_hook), automatically route high-scoring craft into the Highlight Book (金镜集) and defects into the Mistake Book (错题集), run mandatory gap comparison whenever a reference video URL was saved for the project, and emit a structured Markdown review scorecard.",
    inputSchema: {
      project: z.string().min(1),
      target_id: z.string().min(1).describe("Shot ID or final render slug (e.g. shot_01_v3 or obsidian_master_v3)"),
      target_type: z.enum(["shot", "final_master", "edit"]).optional().default("final_master"),
      video_path: z.string().optional().default(""),
      scores: z
        .record(
          z.union([
            z.number().min(0).max(10),
            z.object({
              score: z.number().min(0).max(10),
              comment: z.string().optional().default(""),
            }),
          ])
        )
        .describe(
          "Scores (1-10) keyed by rubric dimensions: cinematography_transitions, pacing_suspense, performance_choreography, art_style_consistency, identity_anatomy_physics, framing_composition, audio_visual_sync, originality_hook"
        ),
      highlights: z
        .array(
          z.object({
            id: z.string().optional(),
            scope: z.enum(["global", "project"]).optional(),
            category: z
              .enum([
                "camera_transition",
                "pacing_suspense",
                "performance_choreography",
                "art_lighting",
                "character_consistency",
                "framing_composition",
                "audio_sync",
                "creative_hook",
              ])
              .optional(),
            score: z.number().min(0).max(10).optional(),
            tags: z.array(z.string()).optional(),
            title: z.string().optional(),
            highlight_observed: z.string().min(1),
            why_it_worked: z.string().optional(),
            craft_pattern: z.string().min(1),
            applicable_scenes: z.string().optional(),
          })
        )
        .optional()
        .default([]),
      defects: z
        .array(
          z.object({
            id: z.string().optional(),
            scope: z.enum(["global", "project"]).optional(),
            category: z
              .enum([
                "physics_lighting",
                "anatomy_hands",
                "prop_continuity",
                "action_staging",
                "audio_lipsync",
                "identity_wardrobe",
                "general",
              ])
              .optional(),
            severity: z.enum(["critical", "high", "medium"]).optional(),
            tags: z.array(z.string()).optional(),
            defect_observed: z.string().min(1),
            root_cause: z.string().optional(),
            muse_rule: z.string().min(1),
            positive_replacement: z.string().optional(),
          })
        )
        .optional()
        .default([]),
      reference_comparison: z
        .object({
          summary: z.string().optional().default(""),
          matched_or_surpassed: z.array(z.string()).optional().default([]),
          gaps_vs_reference: z
            .array(
              z.object({
                dimension: z.string().optional().default("general"),
                reference_behavior: z.string().min(1),
                our_behavior: z.string().min(1),
                gap_severity: z.enum(["critical", "high", "medium", "low"]).optional().default("medium"),
                fix_action: z.string().min(1),
              })
            )
            .optional()
            .default([]),
        })
        .optional(),
      verdict: z.string().optional().default(""),
      auto_route_highlights: z.boolean().optional().default(true),
      auto_route_mistakes: z.boolean().optional().default(true),
      default_highlight_scope: z.enum(["global", "project"]).optional().default("global"),
      default_mistake_scope: z.enum(["global", "project"]).optional().default("global"),
    },
  },
  async ({
    project,
    target_id,
    target_type,
    video_path,
    scores,
    highlights,
    defects,
    reference_comparison,
    verdict,
    auto_route_highlights,
    auto_route_mistakes,
    default_highlight_scope,
    default_mistake_scope,
  }) => {
    return jsonResult(
      reviewVideoAndRoute({
        project,
        targetId: target_id,
        targetType: target_type,
        videoPath: video_path,
        scores,
        highlights,
        defects,
        referenceComparison: reference_comparison || null,
        verdict,
        autoRouteHighlights: auto_route_highlights,
        autoRouteMistakes: auto_route_mistakes,
        defaultHighlightScope: default_highlight_scope,
        defaultMistakeScope: default_mistake_scope,
      })
    );
  }
);

// 36. List Project Video Review Scorecards & Reference Benchmark
server.registerTool(
  "studio_list_reviews",
  {
    title: "List Project Video Scorecards & Benchmark Comparisons",
    description:
      "Retrieve all historical 8-dimension video scorecards, Highlight/Mistake routing counts, Markdown report paths, and any attached reference video benchmark for a project.",
    inputSchema: {
      project: z.string().min(1),
    },
  },
  async ({ project }) => {
    return jsonResult({
      ...listProjectReviews(project),
      rubric: VIDEO_REVIEW_RUBRIC,
    });
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
