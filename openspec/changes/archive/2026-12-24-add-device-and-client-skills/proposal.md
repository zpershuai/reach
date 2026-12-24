# Proposal

## Why

同一网关下的设备有各自的操作流程，不同 MCP 客户端也只应看到分配给自己的流程。现有插件内置的指导文件无法反映某台设备实际安装的技能或当前客户端的权限，控制台的 Skills 页面仍为预留入口。

## What Changes

- 每台 Engine 可独立启用本地 `SKILL.md` 目录和 Gateway 托管目录。两种来源可以共存，同名技能按设备和来源区分。
- 管理员可在 Gateway 创建、导入、编辑和发布版本，按设备安装、更新、回退或卸载。Engine 主动拉取并确认结果，本地文件始终由设备维护。
- 将客户端授权与设备安装分开。每个受限客户端只可发现、读取目标设备上已生效且明确分配给该身份的技能。安装、更新、授权都不授予额外的文件或进程权限。
- HTTP MCP 与 stdio 通过通用工具列举摘要、按需读取说明和参考文件。首版支持按说明调用已有工具，专用脚本运行器留待后续设计。
- 将 Skills、Devices、Clients 和 Activity 串联，展示来源、版本、同步状态和实际授权，提供中英文界面和仅含元数据的审计。

## Capabilities

### New Capabilities

- `engine-skills` — 设备本地发现、双来源隔离、受限读取及版本一致性。
- `skill-distribution` — Gateway 版本库、逐设备期望状态、Engine 主动同步与确认。

### Modified Capabilities

- `client-access-policy` — 按认证身份、设备、来源和技能授权，并在每个入口执行相同的检查。
- `reach-rpc-contract` — 增加只读技能方法、能力声明和跨语言契约。
- `grok-bot-mcp-connector` — 通过 HTTP 和两种 stdio 模式提供渐进式技能发现。
- `gateway-console` — 启用预留页面和拓扑分类，管理分发和客户端授权。
- `gateway-activity-audit` — 审计技能访问、管理动作并支持技能类别筛选。

## Impact

涉及 Rust Engine、TypeScript Gateway 与 Connector、React 控制台、SQLite 增量迁移、共享 fixtures 和中英文部署及协议文档。新增独立的设备出站同步接口，沿用已有会话执行只读 RPC。现有安装默认不扫描、不下发，保留现有认证、心跳、文件与进程调用行为。
