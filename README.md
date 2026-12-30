# Muse Studio — Multi-Account Meta Muse Orchestrator & MCP Server

本地自主搭建的多账号 Meta Muse 编排引擎与 MCP Server（不限账号数量），面向 Antigravity 总导演调度模式：

| 槽位 | 账号邮箱 | 默认职能 | 持久化 Profile 路径 |
| :--- | :--- | :--- | :--- |
| `muse1` | `account1@example.com`（见本地 `config/accounts.json`） | 角色建模 / 三视图 / 首帧定妆图（Muse Image 2） | `~/.muse-studio/profiles/muse1` |
| `muse2` | `account2@example.com`（见本地 `config/accounts.json`） | 主分镜视频产线（Muse Video 2） | `~/.muse-studio/profiles/muse2` |
| `muse3` | `account3@example.com`（见本地 `config/accounts.json`） | 局部改片 / 尾帧续写 / 质检（Muse Video 2） | `~/.muse-studio/profiles/muse3` |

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

## 四、调试模式

如需在调度时弹出真实浏览器窗口肉眼观察操作过程：
* 命令行追加 `--visible`
* 或在 MCP 调用时传 `visible: true`
* 或设置环境变量 `MUSE_VISIBLE=1`

---

## 五、免责声明（Disclaimer）

1. **非官方项目声明**：本项目为独立的开源学习、本地 MCP 协议实践与多媒体自动化编排工具，与 Meta Platforms, Inc.、Muse 及任何相关商标持有人均无隶属、授权、赞助或合作关系。
2. **合法合规使用**：本项目仅在用户本地通过标准浏览器接口编排个人已合法持有的账号会话，以及调用本地 FFmpeg 进行视频后期处理，不包含任何绕过付费机制、破解加密协议或未授权访问的内容。使用者须严格遵守目标平台的服务条款（Terms of Service）、使用规范以及所在国家/地区的法律法规。
3. **隐私与凭据安全**：所有账号配置（`config/accounts.json`）、本地浏览器 Profile（`~/.muse-studio/profiles/`）与生成素材均仅保存在使用者本机，本项目不会收集、上传或转发任何账号凭据与个人数据。请妥善保管本地文件，切勿将包含个人邮箱、代理或 Cookie 的敏感配置提交至公开代码仓库。
4. **风险自担与无担保条款**：本项目按“现状”（AS-IS）提供，不附带任何明示或默示的适用性、稳定性或持续可用性担保。因使用本项目导致的任何直接或间接后果（包括但不限于因高频并发或网络环境变动触发平台风控、账号受限、配额损耗、页面改版导致失效、数据丢失以及生成内容的版权与合规责任），均由使用者自行承担，项目作者及贡献者不承担任何法律或经济责任。

> **English Notice:** This project is an independent open-source tool for local MCP workflow orchestration and FFmpeg media assembly. It is not affiliated with, endorsed by, or sponsored by Meta Platforms, Inc. All credentials and browser profiles stay strictly on your local machine. The software is provided "AS IS", without warranty of any kind; users are solely responsible for complying with applicable terms of service and laws and bear all risks arising from its use.
