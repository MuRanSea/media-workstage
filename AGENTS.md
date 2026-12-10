# Agent Instructions

## Agent skills

### Issue tracker

Issues and wayfinder maps are tracked locally as Markdown files under `.scratch/`. See `docs/agents/issue-tracker.md`.

### Triage labels

Standard 5-role triage vocabulary. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`CONTEXT.md` at root, ADRs under `docs/adr/`). See `docs/agents/domain.md`.

## Windows 桌面验收

影响运行行为的改动，按以下步骤验收：

1. 从仓库根目录的 x64 MSVC 开发环境运行 `.\build.ps1 -Desktop`，同时更新桌面程序和同目录的 `media-workstage-server.exe`。
2. 启动 `src-tauri\target\release\Media Workstage.exe`，在桌面窗口验证本次改动。需要写入测试数据时，将测试进程的 `MEDIA_WORKSTAGE_PROFILE_DIR` 指向新的临时绝对路径，避免改动用户工程或模型配置。

根目录的 `media-workstage.exe` 是浏览器版；运行它、通过单测或生成安装包都不能代替桌面验收。若无法实测，说明阻塞原因。
