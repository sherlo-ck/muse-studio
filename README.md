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
