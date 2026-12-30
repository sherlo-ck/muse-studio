#!/usr/bin/env node
import { addSlotConfig, listSlotIds, removeSlotConfig } from "./config.mjs";
import { extractLastFrame, renderProject } from "./ffmpeg-render.mjs";
import { checkSlotSession, dispatchToSlot, getAllSlotsStatus, loginSlotInteractive } from "./muse-driver.mjs";
import { initProject, listProjects } from "./project.mjs";
import { buildSubtitlesFromManifest, burnSubtitlesToVideo, inspectClipContactSheet, parseSrtFile } from "./subtitle-engine.mjs";

const [, , cmd, ...args] = process.argv;

function printHelp() {
  console.log(`Muse Studio CLI - Multi-Account Meta Muse Orchestrator (Unlimited Slots)

Usage:
  node src/cli.mjs status
  node src/cli.mjs add-slot <slotId> <email> [role] [label] [--proxy url]
  node src/cli.mjs remove-slot <slotId>
  node src/cli.mjs login <slotId|all>
  node src/cli.mjs check <slotId|all> [--visible]
  node src/cli.mjs init <project-name> [9:16|16:9]
  node src/cli.mjs dispatch <slotId> "<prompt>" [--attach path1,path2] [--out dir] [--visible]
  node src/cli.mjs extract-frame <video.mp4> [out.png]
  node src/cli.mjs inspect <video.mp4> [qc_sheet.png]
  node src/cli.mjs subtitle <project-name> <video.mp4> [out.mp4] [--srt file.srt]
  node src/cli.mjs render <project-name> [output.mp4] [--transition fade] [--bgm music.mp3] [--subtitles]
`);
}

function parseFlag(list, name) {
  const idx = list.indexOf(name);
  if (idx === -1) return null;
  return list[idx + 1] || null;
}

async function main() {
  if (!cmd || cmd === "-h" || cmd === "--help") {
    printHelp();
    return;
  }

  if (cmd === "status") {
    console.log(JSON.stringify({ slots: getAllSlotsStatus(), projects: listProjects() }, null, 2));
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
    const srtFile = parseFlag(args, "--srt");
    if (!project || !video) throw new Error("Usage: subtitle <project-name> <video.mp4> [out.mp4] [--srt file.srt]");
    const cues = srtFile ? parseSrtFile(srtFile) : await buildSubtitlesFromManifest(project);
    console.log(JSON.stringify(await burnSubtitlesToVideo({ videoPath: video, cues, outputPath: out }), null, 2));
    return;
  }

  if (cmd === "render") {
    const project = args[0];
    const outputPath = args[1] && !args[1].startsWith("--") ? args[1] : undefined;
    const transition = parseFlag(args, "--transition") || "none";
    const bgmPath = parseFlag(args, "--bgm") || undefined;
    const burnSubtitles = args.includes("--subtitles");
    if (!project) throw new Error("Specify project name");
    console.log(JSON.stringify(await renderProject({ project, outputPath, transition, bgmPath, burnSubtitles }), null, 2));
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(`[muse-studio] Error: ${err.message}`);
  process.exit(1);
});
