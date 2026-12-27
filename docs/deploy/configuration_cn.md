# 配置、域名与凭证

[English](configuration.md) | 简体中文

## 部署参数与前置条件

| 项目 | 本套示例 | 要求 |
| --- | --- | --- |
| Gateway URL | `https://reach.example.com` | 使用独立域名根路径，不附加 `/reach` 等路径 |
| VPS SSH | `deploy@gateway.example.com` | 有发布目录写权限及 Docker、Caddy 管理权限 |
| 发布目录 | `/srv/reach` | Compose 项目目录固定，避免重复启动同名服务 |
| Engine ID | `engine-a` | Gateway 和 Engine 配置必须一致 |
| 工作区 | `default:$HOME/.reach/workspace` | 在配置文件中写实际绝对路径，不保留字面量 `$HOME` |
| 开发工具 | Node.js 24、npm、稳定版 Rust、Python 3 | 本仓库已在 Node 24、macOS/Linux 的 CI 路径验证；Mac 后台安装需要登录的 GUI 用户 |
| VPS 工具 | Docker Engine、Compose 插件、Caddy | 在目标服务器预先安装这些工具 |

在本机检查 `node --version`、`npm --version`、`cargo --version`、`python3 --version`；VPS 检查 `docker version`、`docker compose version`、`caddy version`。Engine 二进制需在目标平台构建，不可把 Mac 二进制复制给 Linux。

域名的 A 记录应指向 VPS；若配置 AAAA，也必须指向能提供同一服务的地址。80/443 入站需要可达，供 Caddy 提供 HTTPS 与完成证书验证。现有主机沿用现有 Caddy，不另起一个占用 80/443 的代理。

## 凭证分工

| 凭证 | 保存位置 | 用途 |
| --- | --- | --- |
| Owner Controller token | Gateway env、可信管理工具私有配置 | 所有 Engine/workspace 的数据面权限 |
| Delegated token | 日常 MCP 私有设置 | 明确 Engine/workspace/read/write/execute 策略和到期时间 |
| OAuth token | 已批准应用私有设置 | 当前策略；旧 legacy-global 应用须复核 |
| Engine token | Gateway env、Mac Engine env | Engine 心跳认证，绑定配置的 Engine ID |
| session token | Gateway 心跳响应，Engine 短期持有 | 建立一次 WSS 会话；30 秒有效且只可消费一次 |
| grant ID | Gateway 内存，客户端短期持有 | 文件 grant 按工作区、路径、方法授权写入；进程 grant 按 sessionId 与 execute（workspace/script/launchId）或 control（processId）授权；两类 grant 的有效期均为 5 分钟。每台 Engine 的每类有效 grant 上限为 4,096 个，超限后申请该类 grant 返回 HTTP 429 |

两份长期 token 必须不同，至少 32 字符。推荐各生成 32 随机字节的十六进制字符串，即 64 字符。Engine token 只接受 ASCII 字母、数字和 `-_.`，十六进制值符合要求。生产环境采用 TLS 校验证书，不关闭证书检查。

Gateway 的 Controller token 持有人能够发起配置工作区内的读写操作并申请 grant，因此工作区范围也是部署权限的一部分。日常 MCP 配置使用 scoped delegated 或 OAuth token；Owner token 仅用于可信管理。Engine 只使用 Engine token。字段、单管理员边界、创建/轮换/撤销、legacy 复核和升级回滚见 [客户端权限](client-access_cn.md)。

## 首次生成私有配置

下面是一次性配置生成示例，需要时从仓库根目录运行。已有 `.reach/` 配置应继续使用；脚本发现同名文件会退出，避免意外轮换当前凭证。它只生成本地配置，不上传、不安装、不启动服务。

```bash
python3 - <<'PY'
import json
import secrets
import shlex
from pathlib import Path

gateway_url = 'https://reach.example.com'
engine_id = 'engine-a'
workspace = str(Path.home() / '.reach/workspace')
directory = Path('.reach')
names = ['deployment.json', 'gateway.env', 'engine.env', 'devices.json', 'engines.json']
if any((directory / name).exists() for name in names):
    raise SystemExit('已有部署配置：请复用或先单独备份，未生成新凭证。')
directory.mkdir(mode=0o700, exist_ok=True)
directory.chmod(0o700)
controller = secrets.token_hex(32)
engine = secrets.token_hex(32)
deployment = dict(gatewayUrl=gateway_url, engineId=engine_id,
                  controllerToken=controller, engineToken=engine,
                  workspaceRoot=workspace)
gateway_env = dict(REACH_CONTROLLER_TOKEN=controller,
                   REACH_PUBLIC_ORIGIN=gateway_url,
                   REACH_ENGINE_TOKEN=engine, REACH_ENGINE_ID=engine_id,
                   REACH_HEARTBEAT_INTERVAL_SECS='15',
                   REACH_ENGINES_FILE='/run/reach/engines.json')
engine_env = dict(REACH_GATEWAY_URL=gateway_url,
                  REACH_ENGINE_TOKEN=engine, REACH_ENGINE_ID=engine_id,
                  REACH_WORKSPACE_ROOTS='default:' + workspace)
contents = {
    'engines.json': '[]\n',
    'deployment.json': json.dumps(deployment, indent=2) + '\n',
    'gateway.env': ''.join(f'{key}={value}\n' for key, value in gateway_env.items()),
    'engine.env': ''.join(f'{key}={shlex.quote(value)}\n' for key, value in engine_env.items()),
    'devices.json': json.dumps([dict(id=engine_id, engineId=engine_id, gatewayUrl=gateway_url,
                                    controllerToken=controller)], indent=2) + '\n',
}
for name, content in contents.items():
    target = directory / name
    with target.open('x') as output:
        target.chmod(0o600)
        output.write(content)
print('已生成 .reach/ 下五份私有配置，凭证未打印。')
PY
```

`.reach/deployment.json` 是验证脚本使用的私有配置，包含 URL、Engine ID、两份 token 和实际工作区绝对路径。它应留在验证机器上，不放入 Docker 镜像、文档或客户端共享配置。

`.reach/`、`deploy/*.env` 与实际设备注册表 `deploy/engines.json` 已加入 Git 忽略；Docker 构建上下文也排除这些私有配置。另行保存配置时仍需自行检查权限和提交范围。备份应包含私有配置和工作区，并存放在仅自己可访问的位置。

## Gateway 环境变量

| 变量 | 默认值 | 部署说明 |
| --- | --- | --- |
| `GATEWAY_HOST` | `127.0.0.1`；镜像内 `0.0.0.0` | Compose 容器使用镜像默认值，宿主只发布回环端口 |
| `GATEWAY_PORT` | `8787` | 1–65535 的整数；改动后同步端口映射与健康检查 |
| `REACH_CONTROLLER_TOKEN` | 无 | 与以下两项一起设置 |
| `REACH_ENGINE_TOKEN` | 无 | 必须不同于 Controller token |
| `REACH_ENGINE_ID` | 无 | 默认 Engine 的唯一标识，例如 `engine-a` |
| `REACH_ENGINES_FILE` | 无 | 额外 Engine 的私有注册表；Compose 示例挂载到 `/run/reach/engines.json` |
| `REACH_HEARTBEAT_INTERVAL_SECS` | `120` | 单位秒，正整数；可按需设置为 `15` |
| `REACH_HTTP_LOG` | 关闭 | `1` 启用请求路径、状态与耗时日志 |
| `REACH_ENV` | `online` | `online` 保持现有数据目录，`pre` 使用其中的 `pre/` 子目录保存 SQLite、WAL 和控制台初始化文件。管理命令须使用相同环境。为预发单独挂载数据卷，避免预发进程访问线上文件。 |
| `REACH_DATA_DIR` | 无；控制台关闭 | 可写的持久化目录，保存 `reach.db`、WAL 及管理员、设备和审计数据；目录建议权限 `0700`，数据库权限 `0600`；不可写时启动失败 |
| `REACH_PUBLIC_ORIGIN` | 回环监听的 HTTP origin | 控制台的完整外部 origin，例如 `https://gateway.example.com`，不带尾部斜线或路径；启用控制台且非回环监听时必填；同时作为 MCP OAuth 的 issuer 和资源地址（`<origin>/mcp`） |
| `REACH_ADMIN_SETUP_TOKEN` | 无管理员时自动生成到数据目录 `admin-setup-token`（0600，不输出到日志） | 可显式在私有 env 配置；自动文件安全复用，设置成功删除，已有管理员不生成；读取方式见控制台文档 |
| `REACH_TRUSTED_PROXIES` | 空 | 逗号分隔的受信代理 IP 或 CIDR，例如 `192.0.2.10,198.51.100.0/24`；仅 socket 对端受信时使用 `X-Forwarded-For` 解析限流地址；应按实际代理设置最小范围 |
| `REACH_AUDIT_RETENTION_DAYS` | `30` | 审计保留天数，整数 `1`–`365`；非法值在监听前报错；管理员也可在控制台修改 |
| `REACH_MCP_ALLOWED_ORIGINS` | 空 | HTTP MCP 允许的完整 Origin，逗号分隔；默认拒绝带 Origin 的请求，无该头的云端客户端正常使用 |
| `REACH_MCP_SESSION_IDLE_MS` | `300000` | HTTP MCP 空闲过期时间；过期关闭所持有的 Engine 会话 |
| `REACH_MCP_RESPONSE_TIMEOUT_MS` | `25000` | HTTP MCP 响应预算，覆盖请求体读取、排队和执行 |
| `REACH_MCP_MAX_SESSIONS` | `128` | HTTP MCP 会话总上限，含待清理会话。每个 Controller 或委托令牌身份最多占一半，向下取整且至少 1 个，默认 64 个。达到上限时优先回收本客户端最久未使用的空闲 OAuth 会话。新客户端也可使用其他客户端多出的空闲 OAuth 会话名额。正在处理请求、接收通知或等待桌面审批的会话受保护。无可用名额时初始化返回 HTTP 503 |
| `REACH_MCP_MAX_QUEUE` | `16` | 每个 HTTP MCP 会话正在读取请求体、排队和运行的请求总上限，满时返回 429 |

三项认证配置只设置其中一项会启动失败；非回环监听必须启用认证。Docker 内监听所有容器接口不等于公开 VPS 端口，公开范围由 Compose 的 `127.0.0.1:28787:8787` 决定。

HTTP MCP 与 REST Controller 共用 `REACH_CONTROLLER_TOKEN`，不使用独立 MCP token。上述 HTTP 时间与数量必须为正的安全整数；它们与 stdio Connector 的 readiness/request 参数分别生效。

## Engine 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `REACH_GATEWAY_URL` | `http://127.0.0.1:8787` | 公网使用 HTTPS；与命令行 URL 二选一 |
| `REACH_ENGINE_TOKEN` | 无 | HTTPS 必填 |
| `REACH_ENGINE_ID` | `reach-engine` | 需与 Gateway 的 ID 一致 |
| `REACH_WORKSPACES_FILE` | 未设置 | 本机工作区 JSON 路径；与两个工作区环境变量互斥，详见 [动态工作区](engine_cn.md#动态工作区文件engine-030-起) |
| `REACH_WORKSPACE_ROOTS` | `default:~/.reach/workspace` 对应的实际路径 | `name:absolute-path`，多个根用逗号分隔 |
| `REACH_CONNECTION_TIMEOUT_SECS` | `15` | 建立连接的时限 |
| `REACH_RPC_DEADLINE_SECS` | `30` | RPC 执行上限 |
| `REACH_LEASE_SECS` | `300` | Engine 租约上限 |
| `REACH_IDLE_SECS` | `300` | 无活动会话上限 |
| `REACH_ROTATION_SECS` | `28800` | 连续连接最多 8 小时 |

超时变量单位为秒，必须为正整数。Gateway 仍有自己的上限，调大 Engine 值不会自动调大 Gateway。`engine.env` 会被 Bash `source`，值含空格时需要 shell 引号；它是受信任的本地配置文件。根目录的格式以逗号分割，避免使用包含逗号的路径。

MCP 的全部环境变量见 [mcp.md](mcp_cn.md)。

### 可选的 30 分钟桌面联调

在 Gateway 和 Linux Vault 上都设置 `REACH_DESKTOP_TEST_ENGINE=desktop-lab`，将示例值换成测试设备 ID。在该 Engine 设置 `REACH_LEASE_SECS=1800`、`REACH_IDLE_SECS=1800` 和 `REACH_PROCESS_MAX_RUNTIME_MS=1800000`。会话和进程上限对整台测试设备生效。使用 `--features desktop-test-window` 编译桌面消费者，核对并登记新的程序文件指纹，启动监视时传入 `timeoutMs=1800000`。

只有 `desktop/unlock` 的一次性授权会获得延长的使用期限。审批和使用共用原申请的截止时间，且不能超过 Engine 租约。核对审批页显示的期限，查询状态不会延长授权。联调结束后，一起恢复原配置、桌面程序和已登记的指纹。

## 域名与认证边界

Gateway 通过 HTTPS 域名提供控制接口，Engine 通过同一 origin 建立 HTTPS/WSS 连接；不需要每台 Engine 单独配置域名。

源码使用独立 bearer token 与 Gateway 内存 grant，没有 Ed25519 签名授权或 Agent assertion 验证流程。与其他协议实现迁移时，应分别确认认证、客户端和配置格式的兼容性；更换代理目标不会自动迁移凭证或会话。

## 可选更新环境变量

以下配置供 Engine 和 Gateway 共用。全部省略时继续使用现有安装方式，不访问 GitHub；仅 enable 值为 `1` 或 `true` 时验证其余更新配置。启用后的无效配置在首次心跳或监听前退出。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `REACH_UPDATE_ENABLED` | 关闭 | `1` / `true` 启用；其他值保持关闭 |
| `REACH_UPDATE_REPO` | 无 | 启用必填，格式 `owner/repo`，官方新版本使用 `zpershuai/reach` |
| `REACH_UPDATE_INTERVAL_SECS` | `3600` | 整数秒，最小 `60`；Gateway 需在 Node timer 范围内 |
| `REACH_UPDATE_GITHUB_TOKEN` | 无 | 可选 GitHub token，保存在私有 env |
| `REACH_UPDATE_GITHUB_TOKEN_FILE` | 无 | 与直接 token 二选一，读取私有文件并去除首尾空白 |
| `REACH_UPDATE_BACKEND` | `host` | `host` 或 `compose`；host Engine 替换自身二进制；Gateway 两种值都通过宿主机 helper 应用 |
| `REACH_UPDATE_REQUEST_DIR` | 无 | Compose Engine 和所有启用更新的 Gateway 必填；进程可写且 helper 可读的共享目录 |

Gateway 容器示例配置（写入本地、忽略的 `gateway.env`）：

```dotenv
REACH_UPDATE_ENABLED=true
REACH_UPDATE_REPO=zpershuai/reach
REACH_UPDATE_BACKEND=compose
REACH_UPDATE_REQUEST_DIR=/run/reach/update
```

Compose 已将 `deploy/update/` 挂载到该路径；先按 [运维](operations_cn.md) 创建目录并安装宿主机 helper。GitHub token 文件若在容器使用，需要单独以只读文件挂载，并令文件权限允许容器用户读取。宿主机 helper 的 token 也需独立配置；容器中的文件路径不能直接供宿主机读取。不要将 token、repo 私有 owner 或安装目录提交到仓库。

Host Engine 需先通过新版安装器安装带健康回收的启动脚本，再设置 enable 和 repo；安装目录必须允许服务用户写入和原子替换。不要手工设置 guard 的内部环境字段来跳过启动器。Compose Engine 设置 backend 和独立 request dir，其宿主机 helper 另外使用 `REACH_UPDATE_COMPOSE_FILE` 指定现有 Compose 文件、`REACH_UPDATE_ENGINE_SERVICE`（默认 `engine`）指定服务名、`REACH_UPDATE_ENGINE_BINARY_PATH`（默认 `/usr/local/bin/engine`）指定容器内二进制路径。环境文件、工作区挂载和 Node runtime 沿用现有配置。

## 工作区配置来源

Engine 按以下顺序选择工作区：显式 `REACH_WORKSPACES_FILE` → 任一 `REACH_WORKSPACE_ROOTS` / `REACH_PROCESS_WORKSPACES` 环境变量 → 已存在的 `~/.reach/workspaces.json` → 内置 `default`。显式文件与任一工作区环境变量同时设置是启动错误，包含值为空的环境变量。环境模式沿用现有行为且不会重载；文件模式不会自动创建缺失的根目录。

文件形如 `{"workspaces":{"docs":{"path":"/home/example/documents","process":false}}}`。只允许 `workspaces` 和每项的 `path`、可选 `process`，至少一个非空名称及已存在的绝对目录，拒绝未知键。Gateway 设置和凭证继续放在服务的私有环境文件中，不能放入工作区 JSON。

文件模式每 2 秒轮询并确认内容变化，Unix `SIGHUP` 请求下次循环立即重载。整个文件验证成功后在请求之间原子应用；无效、不可读、删除的文件保留最后有效配置，输出不含文件内容的 `WORKSPACE_RELOAD_FAILED` 诊断。建议写临时文件后重命名。移除/更换根目录会失效对应游标并停止对应进程，关闭执行也会停止进程。会话内刷新 ready 后可重新调用 `list_workspaces`。先升级 Gateway 到 0.7.2；再升级 Engine 到 0.3.2 以启用工作区文件热重载。旧 Gateway 无法在更换根目录时撤销旧 grant，应改用新名称。完整格式及行为见 [Engine](engine_cn.md)。

## 桌面审批入口

在 Gateway 上设置 `REACH_DESKTOP_APPROVAL`，其值为 OAuth 主体和模式组成的 JSON 二元组数组。留空时请取消设置该变量，保持原有私密链接。格式错误或主体重复会阻止启动。以下为专属单用户客户端的 shell 示例。

```sh
export REACH_DESKTOP_APPROVAL='[["oauth:example-client","required"]]'
```

将主体替换为客户端页面中的稳定 ID，实际配置应私密保存。审批入口策略适用于已明确分配的 `desktop/unlock`。

使用 `required` 时，**该主体的整个 HTTP MCP 连接**（包括其他工具）只支持 `initialize` 握手协议的最新版 `2025-11-25`。提出旧版本的客户端必须切换到此版本，否则需断开连接。建议使用专属主体，避免影响其他客户端。`legacy` 和 `prefer` 仍可协商旧版。

| 模式 | 十一月版 HTTP 声明 URL 能力 | 不支持的客户端或直接控制接口 |
| --- | --- | --- |
| legacy（默认） | 私密链接 | 私密链接 |
| prefer | URL 提示 | 私密链接 |
| required | URL 提示 | 准备前拒绝 |

先[验证客户端](mcp_cn.md#无凭据测试-url-导航)，升级桌面宿主，确认新 OAuth 授权与指定审批人为同一管理员。导航选择共用响应时限（默认 25 秒），网页审批和实际使用仍有独立期限。严格模式回滚时先删除桌面分配，清理待审批请求，验证访问已被拒绝，再调整配置。保留升级后的数据库。若要降级程序，请使用升级前的兼容备份。
