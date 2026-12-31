# Muse Studio — Multi-Account Meta Muse Orchestrator & MCP Server

本地自主搭建的多账号 Meta Muse 编排引擎与 MCP Server（不限账号数量），面向 Antigravity 总导演调度模式：

| 槽位 | 账号邮箱 | 默认职能 | 持久化 Profile 路径 |
| :--- | :--- | :--- | :--- |
| `muse1` | `account1@example.com`（见本地 `config/accounts.json`） | 主分镜视频产线（主力高配额号，Muse Video 2，严格单线程串行） | `~/.muse-studio/profiles/muse1` |
| `muse2` | `account2@example.com`（见本地 `config/accounts.json`） | 角色建模 / 三视图 / 首帧定妆 / 单集封面（纯 Muse Image 2，不抢视频队列） | `~/.muse-studio/profiles/muse2` |
| `muse3` | `account3@example.com`（见本地 `config/accounts.json`） | 局部改片 / 尾帧续写 / 主号冷却时的串行备援（Muse Video 2，严禁并发） | `~/.muse-studio/profiles/muse3` |

### 防限流串行调度锁（默认开启）
为避免 Meta Muse 视频算力队列并发限流，底层驱动默认启用**跨进程全局串行锁 + 冷却间隔**（配置位于 `config/accounts.json` 的 `concurrency` 段）：
* `global_serial: true`：全工作室同一时刻最多运行 1 个 Muse 任务，多个请求自动排队顺序执行，绝不并发。
* `video_serial: true`：即使关闭全局串行，所有视频生成与修片任务仍强制单队列串行。
* `min_task_gap_ms: 5000` / `min_video_gap_ms: 20000`：任务最小间隔 5 秒，视频镜头最小间隔 20 秒。
* `busy_cooldown_ms: 60000`：任意槽位收到 Meta“服务/模型繁忙”提示后，自动记录 60 秒冷却退避期，防止连续撞墙。

```bash
# 查看当前串行队列状态与冷却倒计时
node src/cli.mjs status
# 调整冷却间隔（毫秒）
node src/cli.mjs concurrency --global-serial true --video-gap 20000 --busy-cooldown 60000
```

## 一、首次一次性登录（只需做一次）

保持代理工具处于**美国节点**，在项目根目录运行：

```bash
node src/cli.mjs login muse1
node src/cli.mjs login muse2
node src/cli.mjs login muse3
# 或一次依次登录全部已配置槽位：
# node src/cli.mjs login all
```

每个命令会拉起独立隔离的本机 Chrome 窗口打开 `https://muse.ai/`，登录对应账号并看到 Muse 聊天输入框后窗口自动关闭保存状态。之后所有任务均由 Antigravity 通过 MCP 后台静默调度，不再需要手动切换多个浏览器。

## 二、检查全部账号在线状态

```bash
node src/cli.mjs check all
```

## 三、动态增删任意数量账号 / 修改职能或代理

底层不限账号数量，可按需扩展到 `muse4`、`muse5`……并支持为多个账号分配同一 `role` 自动负载均衡：

```bash
# 命令行新增 / 登录 / 移除账号槽位
node src/cli.mjs add-slot muse4 account4@example.com video_generation "视频副产线"
node src/cli.mjs login muse4
node src/cli.mjs remove-slot muse4
```

也可以直接编辑本地 `config/accounts.json`（或在对话中调用 `studio_add_slot` / `studio_configure_slot` / `studio_remove_slot`），支持为每个槽位配置独立的 `role`、`system_prefix` 与 `proxy`（如 `http://127.0.0.1:7897`）。若 Meta 修改网页按钮结构，只需更新 `config/selectors.json`。

## 四、一键整集流水线、跨会话分集联动、Muse 错题集与本地后期

`muse-studio` MCP 内置全套本地免费后期、省流批处理与跨集联动能力（不依赖第三方付费插件）：
* **一键整集自动制片 (`studio_run_episode`)**：只需调用 1 次 MCP 工具，本地 Node 自动串行拍完本集全部待拍镜头（自动带错题本、自动 20 秒冷却、自动解 Sentinel 权限卡、遇繁忙自动退避重试与备援切换、自动尾帧接力、0 额度本地 FFmpeg 体检与说话时间窗探测、原生 `24fps + BT.709` 压字幕合片），最后只回传 1 张整集汇总质检拼图与精简摘要，大幅降低大模型调用额度。
* **跨会话分集联动 (`studio_resume_series` / `studio_save_episode_handoff`)**：支持“1 集开 1 个干净新会话”，同一部剧共用项目目录（`episodes/ep02/` 分集隔离不覆盖前集），通过 `series-memory.json` 自动继承全剧角色参考图、上一集尾帧 PNG、结尾剧情总结、悬念钩子与角色当前状态。
* **三级省流质检 (`studio_slice_clip` / `studio_inspect_clip`)**：本地 FFmpeg 自动查黑帧/静音/时长 → 导演看 1 张低清整集汇总拼图 → 仅对可疑镜头切出 3~5 秒局部片段精查，避免反复读取整段高清视频。
* **Muse 错题集记忆引擎 (`studio_record_mistake` / `studio_list_mistakes` / `studio_sync_mistakes_to_muse`)**：把每次质检发现的穿帮沉淀为结构化英文铁律（全局 `~/.muse-studio/muse-mistake-book.json` + 项目级 `mistake-book.json`），每次派发自动检索集成进 Prompt，并支持纯文本串行同步进各 Muse 账号原生「记忆」。
* **安全区中文字幕与原生帧率合片 (`studio_subtitle` / `studio_render`)**：按核定 `dialogue_cues` 或本地人声活跃窗对齐台词，无头 Chrome 渲染透明描边 PNG 叠烧避开竖屏底部遮挡区；默认保留源片 `24fps`、标准 `BT.709`、支持 `xfade` 转场与 BGM `sidechaincompress` 人声闪避混音。
* **横屏一鱼两吃：免费派生 9:16 竖屏衍生版 (`studio_export_vertical` / `studio_run_episode` 开启 `export_vertical_spinoff: true`)**：拍 `16:9` 横屏正片时，本地 FFmpeg 0 额度同步衍生 `1080×1920` 竖屏版（中间完整无裁切高清 16:9 原画 + 上下实时高斯模糊/纯黑背景 + 顶部大字剧名标题 + 画面正下方安全区对齐中文字幕），一份素材同时适配 B站/YouTube 横屏与抖音/小红书竖屏信息流。
* **末尾多帧择优尾帧提取 (`extractLastFrame`)**：自动抽取末尾窗口 5 帧并经 FFmpeg `blurdetect` 与亮度体检，优先挑选最锐利、无运镜拖影的非黑帧作为下一镜接力锚点。
* **720P 升 1080P/4K 画质超分 (`studio_upscale_video` / `cli.mjs upscale`)**：通过 `google-colab-cli` 自动调度 Colab GPU 运行 Real-ESRGAN（真人 `live` -> `realesr-general-x4v3`、漫剧 `anime` -> `realesr-animevideov3`，完成后自动停机释放算力），离线支持本地 FFmpeg Lanczos + CAS 锐化保底。
* **VoxCPM2 48kHz 配音与无损回灌 (`studio_voiceover` / `studio_remux_audio`)**：支持 30 语种 + 9 种中文方言、音色设计、可控声音克隆与 `stable-ts` 词级字幕时间戳（本地 Apple Silicon MPS 与远端 Colab T4 双后端），并通过 `-c:v copy` 无损回灌视频音轨。
* **导演分镜语法体检 (`studio_lint_storyboard` / `cli.mjs lint`)**：拍前零 Token 检查全集 `shot-manifest.json` 的 6 条电影语法规则（连续正面机位、单镜主角超载、超长口号式台词/无留白、单镜冲突运镜、开启统一 BGM 时漏写 `no music`、连续长镜头节奏单调），给出 0–100 分电影感评分，并支持 `auto_fix: true` 一键补齐纯净环境音约束。
* **精剪引擎、J-Cut 声先画后与电影感光学调色 (`studio_render` / `studio_run_episode`)**：支持逐镜设置 `trim_in_sec`/`trim_out_sec` 掐头去尾并自动偏移字幕轴；支持逐镜 `transition_to_next: "j_cut"`（源素材有 `trim_in` 余量时执行真 NLE 前滚音轨保持口型 0 漂移，无余量时自动偏移字幕并用精确静音底床锁死成片总长）；内置 `dreamy_warm_bloom` 柔光电影雾感与 `indie_natural` 自然低饱和调色。
* **情绪化本地 BGM 曲库与按角色声线重配闭环 (`studio_list_bgm` / `studio_dub_shot` / `cli.mjs bgm|dub`)**：支持按情绪标签（如 `nostalgic_warm_piano`、`cny_festive_strings`、`epic_anime_battle` 等）管理本地 `~/.muse-studio/bgm/catalog.json` 曲库，合成时自动淡入淡出与人声侧链闪避；`character-bible.json` 支持为角色绑定 `voice_profile`，一键调用 VoxCPM2 48kHz 表达力重配单镜并把精准词级时间戳写回 `dialogue_cues`。
* **多引擎 Provider 适配与能力路由层 (`studio_list_providers` / `cli.mjs providers`)**：将视频调度从单一 Muse 网页端解耦，支持 `muse-web`、`seedance-api`（火山引擎 Ark）、`kling-api` 及本地自建 `http-video-api` 网关；API 密钥只读环境变量（零硬编码密钥），内置 HTTPS/localhost 端点安全校验，支持按镜头 `required_capabilities`（如 `2d_3d_hybrid`、`action_fight`）或 `engine_preference` 智能路由与跨引擎容灾接力。
* **爆款封面生成 (`muse1_cover`)**：自动路由至 `character_modeling` 槽位调用 Muse Image 2 结合主角参考图与大字标题排版输出各集封面。

```bash
# 1. 拍前分镜语法体检：检查连续正面机位/主角超载/台词留白/冲突运镜，并自动补齐 no music 约束写回 manifest
node src/cli.mjs lint my-drama --auto-fix

# 2. 登记本地情绪 BGM：把音频入库到 ~/.muse-studio/bgm/ 并打上情绪标签，供合片自动择曲
node src/cli.mjs bgm add ./warm_piano.mp3 --mood nostalgic_warm_piano --id warm_01

# 3. 单镜角色声线重配：按 character-bible.json 声线档案用 VoxCPM2 重配台词，无损混音并回写精准字幕时间戳
node src/cli.mjs dub my-drama shot_03 --character hero_01 --emotion "委屈但强装开心"

# 4. 查看多引擎槽位：列出所有已配置引擎（muse-web/seedance-api/kling-api 等）、能力标签、优先级与就绪状态
node src/cli.mjs providers

# 5. 查看错题本规则：列出全局与项目级已沉淀的防穿帮/防漂移英文铁律
node src/cli.mjs mistakes list

# 6. 同步错题本到 Muse 记忆：纯文本串行把新增防穿帮规则写入各 Muse 账号原生记忆
node src/cli.mjs mistakes sync all

# 7. 单片视觉质检拼图：探测视频分辨率/帧率/音轨并生成 3x2 抽帧联系表 PNG 供快速肉眼排错
node src/cli.mjs inspect ./clip.mp4

# 8. 一键精剪合片：开启梦幻暖光调色 + 按情绪匹配 BGM（含淡入淡出与人声闪避）+ 0.5s J-Cut + 烧录中文字幕
node src/cli.mjs render my-drama --look dreamy_warm_bloom --bgm-mood nostalgic_warm_piano --jcut 0.5 --subtitles

# 9. 云端免费 GPU 超分：通过 Colab T4 跑 Real-ESRGAN 将 720p 成片 2 倍超分（真人用 live，漫剧用 anime），完后自动停机
node src/cli.mjs upscale ./ep01_full.mp4 --preset live --scale 2 --backend colab

# 10. 独立生成 48kHz 方言/情感配音：本地 Apple Silicon MPS 合成 WAV 并同步导出词级 .srt 字幕
node src/cli.mjs voiceover --text "这是一段四川话旁白" --control "年轻男声，四川话，语速轻快" --backend local
```

## 五、调试模式

如需在调度时弹出真实浏览器窗口肉眼观察操作过程：
* 命令行追加 `--visible`
* 或在 MCP 调用时传 `visible: true`
* 或设置环境变量 `MUSE_VISIBLE=1`

---

## 六、免责声明（Disclaimer）

1. **非官方项目声明**：本项目为独立的开源学习、本地 MCP 协议实践与多媒体自动化编排工具，与 Meta Platforms, Inc.、Muse 及任何相关商标持有人均无隶属、授权、赞助或合作关系。
2. **合法合规使用**：本项目仅在用户本地通过标准浏览器接口编排个人已合法持有的账号会话，以及调用本地 FFmpeg 进行视频后期处理，不包含任何绕过付费机制、破解加密协议或未授权访问的内容。使用者须严格遵守目标平台的服务条款（Terms of Service）、使用规范以及所在国家/地区的法律法规。
3. **隐私与凭据安全**：所有账号配置（`config/accounts.json`）、本地浏览器 Profile（`~/.muse-studio/profiles/`）与生成素材均仅保存在使用者本机，本项目不会收集、上传或转发任何账号凭据与个人数据。请妥善保管本地文件，切勿将包含个人邮箱、代理或 Cookie 的敏感配置提交至公开代码仓库。
4. **风险自担与无担保条款**：本项目按“现状”（AS-IS）提供，不附带任何明示或默示的适用性、稳定性或持续可用性担保。因使用本项目导致的任何直接或间接后果（包括但不限于因高频并发或网络环境变动触发平台风控、账号受限、配额损耗、页面改版导致失效、数据丢失以及生成内容的版权与合规责任），均由使用者自行承担，项目作者及贡献者不承担任何法律或经济责任。

> **English Notice:** This project is an independent open-source tool for local MCP workflow orchestration and FFmpeg media assembly. It is not affiliated with, endorsed by, or sponsored by Meta Platforms, Inc. All credentials and browser profiles stay strictly on your local machine. The software is provided "AS IS", without warranty of any kind; users are solely responsible for complying with applicable terms of service and laws and bear all risks arising from its use.
