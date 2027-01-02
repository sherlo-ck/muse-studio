#!/usr/bin/env node
import { dubShotDialogue, listBgmTracks, registerBgmTrack } from "./audio-director.mjs";
import { addSlotConfig, listSlotIds, removeSlotConfig, updateConcurrencyConfig } from "./config.mjs";
import { lintStoryboardManifest } from "./director-linter.mjs";
import { exportVerticalSpinoff, extractLastFrame, renderProject } from "./ffmpeg-render.mjs";
import { listConfiguredProviders } from "./providers/router.mjs";
import { upscaleVideo } from "./upscale-colab.mjs";
import { generateVoiceover, remuxAudioToVideo } from "./voiceover.mjs";
import {
  checkSlotSession,
  dispatchToSlot,
  getAllSlotsStatus,
  getDispatchRuntimeStatus,
  loginSlotInteractive,
  syncMistakesToMuseSlot,
} from "./muse-driver.mjs";
import { listMistakes } from "./mistake-book.mjs";
import { VIDEO_REVIEW_RUBRIC, listHighlights, listProjectReviews } from "./craft-review.mjs";
import { initProject, listProjects, upsertShots } from "./project.mjs";
import { buildSubtitlesFromManifest, burnSubtitlesToVideo, inspectClipContactSheet, parseSrtFile } from "./subtitle-engine.mjs";

const [, , cmd, ...args] = process.argv;

function printHelp() {
  console.log(`Muse Studio CLI - Multi-Account Meta Muse Orchestrator (Unlimited Slots)

Usage:
  node src/cli.mjs status
  node src/cli.mjs concurrency [--global-serial true|false] [--video-serial true|false] [--task-gap ms] [--video-gap ms] [--busy-cooldown ms]
  node src/cli.mjs mistakes list [project]
  node src/cli.mjs mistakes sync <slotId|all> [project] [--force] [--visible]
  node src/cli.mjs highlights list [project]
  node src/cli.mjs reviews list <project>
  node src/cli.mjs rubric
  node src/cli.mjs add-slot <slotId> <email> [role] [label] [--proxy url]
  node src/cli.mjs remove-slot <slotId>
  node src/cli.mjs login <slotId|all>
  node src/cli.mjs check <slotId|all> [--visible]
  node src/cli.mjs init <project-name> [9:16|16:9]
  node src/cli.mjs dispatch <slotId> "<prompt>" [--attach path1,path2] [--out dir] [--visible]
  node src/cli.mjs extract-frame <video.mp4> [out.png]
  node src/cli.mjs inspect <video.mp4> [qc_sheet.png]
  node src/cli.mjs subtitle <project-name> <video.mp4> [out.mp4] [--episode 1] [--srt file.srt]
  node src/cli.mjs lint <project-name> [--episode 1] [--with-bgm] [--fix]
  node src/cli.mjs bgm list [mood] | bgm register <file.mp3> --mood <mood> [--id name] [--title title]
  node src/cli.mjs providers
  node src/cli.mjs dub <project-name> <shot-id> [--char id] [--text "台词"] [--control "..."] [--start 0] [--backend local|colab]
  node src/cli.mjs render <project-name> [output.mp4] [--episode 1] [--transition hard_cut|j_cut|fade] [--look dreamy_warm_bloom|indie_natural] [--bgm music.mp3|--bgm-mood nostalgic_warm_piano] [--subtitles] [--vertical]
  node src/cli.mjs vertical <video.mp4> [out.mp4] [--bg blur|black] [--title "剧名"] [--subtitle "第一集"] [--srt file.srt]
  node src/cli.mjs upscale <video.mp4> [out.mp4] [--preset live|anime] [--scale 2|4] [--height 1080|2160] [--backend colab|local] [--gpu T4]
  node src/cli.mjs voiceover --text "台词" [out.wav] [--control "年轻女声，四川话"] [--ref voice.wav] [--backend local|colab] [--remux video.mp4]
  node src/cli.mjs remux-audio <video.mp4> <audio.wav> [out.mp4] [--mix] [--orig-vol 0.25]
`);
}

const BOOL_FLAGS = new Set([
  "--visible",
  "--force",
  "--subtitles",
  "--vertical",
  "--mix",
  "--no-timestamps",
  "--with-bgm",
  "--no-bgm",
  "--fix",
  "--auto-fix",
]);

function findFirstPositional(list) {
  for (let i = 0; i < list.length; i += 1) {
    const token = list[i];
    if (token.startsWith("--")) {
      if (!BOOL_FLAGS.has(token)) {
        const next = list[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          i += 1; // skip value of value-taking flag
        }
      }
      continue;
    }
    return token;
  }
  return null;
}

function parseFlag(list, name) {
  const idx = list.indexOf(name);
  if (idx === -1) return null;
  const val = list[idx + 1];
  if (val === undefined || val.startsWith("--")) return null;
  return val;
}

function parseFiniteNum(raw, fallback) {
  if (raw === null || raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

async function main() {
  if (!cmd || cmd === "-h" || cmd === "--help") {
    printHelp();
    return;
  }

  if (cmd === "status") {
    console.log(
      JSON.stringify(
        {
          dispatch: getDispatchRuntimeStatus(),
          slots: getAllSlotsStatus(),
          projects: listProjects(),
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === "concurrency") {
    const patch = {};
    const gs = parseFlag(args, "--global-serial");
    const vs = parseFlag(args, "--video-serial");
    const tg = parseFlag(args, "--task-gap");
    const vg = parseFlag(args, "--video-gap");
    const bc = parseFlag(args, "--busy-cooldown");
    if (gs !== null) patch.global_serial = gs === "true" || gs === "1";
    if (vs !== null) patch.video_serial = vs === "true" || vs === "1";
    if (tg !== null) patch.min_task_gap_ms = Number(tg);
    if (vg !== null) patch.min_video_gap_ms = Number(vg);
    if (bc !== null) patch.busy_cooldown_ms = Number(bc);
    const updated = Object.keys(patch).length > 0 ? updateConcurrencyConfig(patch) : getDispatchRuntimeStatus().concurrency;
    console.log(JSON.stringify({ concurrency: updated, dispatch: getDispatchRuntimeStatus() }, null, 2));
    return;
  }

  if (cmd === "mistakes") {
    const sub = args[0] || "list";
    if (sub === "list") {
      const project = args[1] && !args[1].startsWith("--") ? args[1] : null;
      const entries = listMistakes({ project, includeGlobal: true });
      console.log(JSON.stringify({ count: entries.length, entries }, null, 2));
      return;
    }
    if (sub === "sync") {
      const target = args[1];
      if (!target) throw new Error("Usage: mistakes sync <slotId|all> [project] [--force] [--visible]");
      const project = args[2] && !args[2].startsWith("--") ? args[2] : null;
      const forceAll = args.includes("--force");
      const visible = args.includes("--visible");
      const slots = target === "all" ? listSlotIds() : [target];
      const results = [];
      for (const s of slots) {
        results.push(await syncMistakesToMuseSlot({ slotId: s, project, forceAll, visible }));
      }
      console.log(JSON.stringify(results, null, 2));
      return;
    }
    throw new Error(`Unknown mistakes subcommand: ${sub}`);
  }

  if (cmd === "highlights") {
    const sub = args[0] || "list";
    if (sub === "list") {
      const project = args[1] && !args[1].startsWith("--") ? args[1] : null;
      const entries = listHighlights({ project, includeGlobal: true });
      console.log(JSON.stringify({ count: entries.length, entries }, null, 2));
      return;
    }
    throw new Error(`Unknown highlights subcommand: ${sub}`);
  }

  if (cmd === "reviews") {
    const sub = args[0] || "list";
    if (sub === "list") {
      const project = args[1];
      if (!project) throw new Error("Usage: reviews list <project>");
      console.log(JSON.stringify(listProjectReviews(project), null, 2));
      return;
    }
    throw new Error(`Unknown reviews subcommand: ${sub}`);
  }

  if (cmd === "rubric") {
    console.log(JSON.stringify({ dimensions: VIDEO_REVIEW_RUBRIC }, null, 2));
    return;
  }

  if (cmd === "add-slot") {
    const slotId = args[0];
    const email = args[1];
    const role = args[2] && !args[2].startsWith("--") ? args[2] : "general";
    const label = args[3] && !args[3].startsWith("--") ? args[3] : slotId;
    const proxy = parseFlag(args, "--proxy") || "";
    if (!slotId || !email) throw new Error("Usage: add-slot <slotId> <email> [role] [label] [--proxy url]");
    console.log(JSON.stringify(addSlotConfig(slotId, { email, role, label, proxy }), null, 2));
    return;
  }

  if (cmd === "remove-slot") {
    const slotId = args[0];
    if (!slotId) throw new Error("Usage: remove-slot <slotId>");
    console.log(JSON.stringify(removeSlotConfig(slotId), null, 2));
    return;
  }

  if (cmd === "login") {
    const target = args[0];
    if (!target) throw new Error("Specify a slotId (e.g. muse1, muse4) or all");
    const slots = target === "all" ? listSlotIds() : [target];
    for (const s of slots) {
      const res = await loginSlotInteractive(s);
      console.log(JSON.stringify(res, null, 2));
    }
    return;
  }

  if (cmd === "check") {
    const target = args[0] || "all";
    const visible = args.includes("--visible");
    const slots = target === "all" ? listSlotIds() : [target];
    const results = [];
    for (const s of slots) {
      results.push(await checkSlotSession(s, { visible }));
    }
    console.log(JSON.stringify(results, null, 2));
    return;
  }

  if (cmd === "init") {
    const name = args[0];
    const aspectRatio = args[1] || "9:16";
    if (!name) throw new Error("Specify project name");
    console.log(JSON.stringify(initProject({ name, aspectRatio }), null, 2));
    return;
  }

  if (cmd === "dispatch") {
    const slotId = args[0];
    const prompt = args[1];
    if (!slotId || !prompt) throw new Error("Usage: dispatch <slot> <prompt>");
    const attachArg = parseFlag(args, "--attach");
    const outDir = parseFlag(args, "--out");
    const visible = args.includes("--visible");
    const attachments = attachArg ? attachArg.split(",").map((s) => s.trim()).filter(Boolean) : [];
    const res = await dispatchToSlot({ slotId, prompt, attachments, outputDir: outDir, visible });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "extract-frame") {
    const video = args[0];
    const out = args[1];
    if (!video) throw new Error("Specify video path");
    console.log(JSON.stringify(await extractLastFrame(video, out), null, 2));
    return;
  }

  if (cmd === "inspect") {
    const video = args[0];
    const out = args[1];
    if (!video) throw new Error("Specify video path");
    console.log(JSON.stringify(await inspectClipContactSheet(video, out), null, 2));
    return;
  }

  if (cmd === "subtitle") {
    const project = args[0];
    const video = args[1];
    const out = args[2] && !args[2].startsWith("--") ? args[2] : undefined;
    const episode = Math.max(1, Math.floor(parseFiniteNum(parseFlag(args, "--episode"), 1)));
    const srtFile = parseFlag(args, "--srt");
    if (!project || !video) throw new Error("Usage: subtitle <project-name> <video.mp4> [out.mp4] [--episode 1] [--srt file.srt]");
    const cues = srtFile ? parseSrtFile(srtFile) : await buildSubtitlesFromManifest(project, { episode });
    console.log(JSON.stringify(await burnSubtitlesToVideo({ videoPath: video, cues, outputPath: out }), null, 2));
    return;
  }

  if (cmd === "lint") {
    const project = args[0];
    if (!project) throw new Error("Usage: lint <project-name> [--episode 1] [--with-bgm] [--fix|--auto-fix]");
    const episode = Math.max(1, Math.floor(parseFiniteNum(parseFlag(args, "--episode"), 1)));
    const autoFix = args.includes("--fix") || args.includes("--auto-fix");
    const hasUnifiedBgm = args.includes("--with-bgm") || (autoFix && !args.includes("--no-bgm"));
    const report = lintStoryboardManifest(project, { episode, hasUnifiedBgm, autoFix });
    if (autoFix && report.patchedShots.length > 0) {
      await upsertShots(project, { episode, shots: report.patchedShots });
    }
    console.log(JSON.stringify({ ...report, persistedFixes: autoFix ? report.patchedShots.length : 0 }, null, 2));
    return;
  }

  if (cmd === "bgm") {
    const sub = args[0] || "list";
    if (sub === "list") {
      console.log(JSON.stringify(listBgmTracks({ mood: args[1] || null }), null, 2));
      return;
    }
    if (sub === "register" || sub === "add") {
      const filePath = args[1];
      if (!filePath) throw new Error("Usage: bgm add|register <file.mp3> --mood <mood> [--id name] [--title title] [--vol 0.18]");
      const volRaw = parseFlag(args, "--vol");
      const bpmRaw = parseFlag(args, "--bpm");
      const climaxRaw = parseFlag(args, "--climax");
      console.log(
        JSON.stringify(
          await registerBgmTrack({
            id: parseFlag(args, "--id") || undefined,
            filePath,
            mood: parseFlag(args, "--mood") || "nostalgic_warm_piano",
            title: parseFlag(args, "--title") || "",
            bpm: bpmRaw !== null ? Number(bpmRaw) : null,
            climaxSec: climaxRaw !== null ? Number(climaxRaw) : null,
            defaultVolume: volRaw !== null ? Number(volRaw) : 0.18,
          }),
          null,
          2
        )
      );
      return;
    }
    throw new Error(`Unknown bgm subcommand: ${sub}`);
  }

  if (cmd === "providers") {
    console.log(JSON.stringify(listConfiguredProviders(), null, 2));
    return;
  }

  if (cmd === "dub") {
    const project = args[0];
    const shotId = args[1];
    if (!project || !shotId) throw new Error("Usage: dub <project-name> <shot-id> [--char|--character id] [--text ...] [--control|--emotion ...] [--start 0]");
    console.log(
      JSON.stringify(
        await dubShotDialogue({
          project,
          episode: Math.max(1, Math.floor(parseFiniteNum(parseFlag(args, "--episode"), 1))),
          shotId,
          characterId: parseFlag(args, "--char") || parseFlag(args, "--character") || null,
          text: parseFlag(args, "--text") || null,
          control: parseFlag(args, "--control") || parseFlag(args, "--emotion") || null,
          referenceAudio: parseFlag(args, "--ref") || null,
          startSec: Math.max(0, parseFiniteNum(parseFlag(args, "--start"), 0)),
          backend: parseFlag(args, "--backend") || "local",
        }),
        null,
        2
      )
    );
    return;
  }

  if (cmd === "render") {
    const project = args[0];
    const outputPath = args[1] && !args[1].startsWith("--") ? args[1] : undefined;
    const episode = Math.max(1, Math.floor(parseFiniteNum(parseFlag(args, "--episode"), 1)));
    const transition = parseFlag(args, "--transition") || "none";
    const jCutLeadRaw = parseFlag(args, "--jcut");
    const lookGrade = parseFlag(args, "--look") || "none";
    const bgmPath = parseFlag(args, "--bgm") || undefined;
    const bgmMood = parseFlag(args, "--bgm-mood") || undefined;
    const burnSubtitles = args.includes("--subtitles");
    const exportVertical = args.includes("--vertical");
    const verticalBgStyle = parseFlag(args, "--bg") || "blur";
    const verticalTitle = parseFlag(args, "--title") || "";
    const verticalSubtitle = parseFlag(args, "--subtitle") || "";
    if (!project) throw new Error("Specify project name");
    console.log(
      JSON.stringify(
        await renderProject({
          project,
          episode,
          outputPath,
          transition,
          jCutLeadSec: parseFiniteNum(jCutLeadRaw, 0.5),
          lookGrade,
          bgmPath,
          bgmMood,
          burnSubtitles,
          exportVerticalSpinoff: exportVertical,
          verticalBgStyle,
          verticalTitle,
          verticalSubtitle,
        }),
        null,
        2
      )
    );
    return;
  }

  if (cmd === "vertical") {
    const video = args[0];
    const out = args[1] && !args[1].startsWith("--") ? args[1] : undefined;
    const bgStyle = parseFlag(args, "--bg") || "blur";
    const title = parseFlag(args, "--title") || "";
    const subtitle = parseFlag(args, "--subtitle") || "";
    const srtPath = parseFlag(args, "--srt") || null;
    if (!video) throw new Error("Usage: vertical <video.mp4> [out.mp4] [--bg blur|black] [--title ...] [--srt file.srt]");
    console.log(
      JSON.stringify(
        await exportVerticalSpinoff({ videoPath: video, outputPath: out, bgStyle, title, subtitle, srtPath }),
        null,
        2
      )
    );
    return;
  }

  if (cmd === "upscale") {
    const video = args[0];
    const out = args[1] && !args[1].startsWith("--") ? args[1] : null;
    const preset = parseFlag(args, "--preset") || "live";
    const scale = Number(parseFlag(args, "--scale") || 2);
    const heightRaw = parseFlag(args, "--height");
    const targetHeight = heightRaw ? Number(heightRaw) : null;
    const backend = parseFlag(args, "--backend") || "colab";
    const gpu = parseFlag(args, "--gpu") || "T4";
    const authMode = parseFlag(args, "--auth") || "oauth2";
    if (!video) throw new Error("Usage: upscale <video.mp4> [out.mp4] [--preset live|anime] [--scale 2|4] [--height 1080|2160] [--backend colab|local]");
    console.log(
      JSON.stringify(
        await upscaleVideo({ videoPath: video, outputPath: out, preset, scale, targetHeight, backend, gpu, authMode }),
        null,
        2
      )
    );
    return;
  }

  if (cmd === "voiceover") {
    const text = parseFlag(args, "--text");
    const positionalOut = findFirstPositional(args);
    const out = parseFlag(args, "--out") || positionalOut || null;
    const control = parseFlag(args, "--control") || "";
    const referenceAudio = parseFlag(args, "--ref") || null;
    const promptAudio = parseFlag(args, "--prompt-audio") || null;
    const promptText = parseFlag(args, "--prompt-text") || "";
    const backend = parseFlag(args, "--backend") || "local";
    const gpu = parseFlag(args, "--gpu") || "T4";
    const remuxToVideoPath = parseFlag(args, "--remux") || null;
    const mixOriginalAudio = args.includes("--mix");
    const timestamps = !args.includes("--no-timestamps");
    if (!text) throw new Error('Usage: voiceover --text "台词" [out.wav] [--control "..."] [--ref voice.wav] [--backend local|colab] [--remux video.mp4]');
    console.log(
      JSON.stringify(
        await generateVoiceover({
          text,
          outputPath: out,
          control,
          referenceAudio,
          promptAudio,
          promptText,
          backend,
          gpu,
          timestamps,
          remuxToVideoPath,
          mixOriginalAudio,
        }),
        null,
        2
      )
    );
    return;
  }

  if (cmd === "remux-audio") {
    const video = args[0];
    const audio = args[1];
    const out = args[2] && !args[2].startsWith("--") ? args[2] : null;
    const mixOriginal = args.includes("--mix");
    const origVolRaw = parseFlag(args, "--orig-vol");
    if (!video || !audio) throw new Error("Usage: remux-audio <video.mp4> <audio.wav> [out.mp4] [--mix] [--orig-vol 0.25]");
    console.log(
      JSON.stringify(
        await remuxAudioToVideo({
          videoPath: video,
          audioPath: audio,
          outputPath: out,
          mixOriginal,
          originalVolume: origVolRaw !== null ? Number(origVolRaw) : 0.25,
        }),
        null,
        2
      )
    );
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(`[muse-studio] Error: ${err.message}`);
  process.exit(1);
});
