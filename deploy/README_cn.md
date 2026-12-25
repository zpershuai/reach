# Reach 部署与发布

[English](README.md) | 简体中文

[首次安装](../docs/deploy/README_cn.md) · [组件发布](../docs/dev/releases.md) · [运维](../docs/deploy/operations_cn.md)

| 来源 | 目标 | 发布条件 |
| --- | --- | --- |
| `develop` 指定提交 | 预发，`REACH_ENV=pre` | 构建候选版本，部署到独立实例，执行合成验收 |
| `develop → main` PR | 正式发布的源码 | 审查改动，预发验收与 PR 检查通过后合并 |
| `main` 上的组件标签 | 生产，`REACH_ENV=online` | 候选扫描、人工逐项审批、下载复验后分批升级 |

GitHub Actions 的入口保留在 [.github/workflows](../.github/workflows/)。推送分支和合并只触发验证。服务器部署由运维人员在私有环境执行。以下命令均从仓库根目录运行。

## 1. 隔离环境

每套环境分别配置域名、反向代理端口、Compose 项目、镜像标签、数据目录、更新队列、设备注册、令牌和签名密钥。把私有配置、备份和验收记录放在仓库外或仅限本人访问的 `.reach/`。不要将私有目录挂载给 CI。

[compose.yaml](compose.yaml) 保留已有安装的默认值。在独立目录准备预发配置，显式更换镜像标签、监听端口和所有挂载路径。仅修改项目名仍会共用默认端口和镜像。分别在各自的 `gateway.env` 设置 `REACH_PUBLIC_ORIGIN` 和 `REACH_ENV`。生产默认读取 `REACH_DATA_DIR/reach.db`，预发读取 `REACH_DATA_DIR/pre/reach.db`。不要把生产卷挂载到预发。

## 2. 验收 develop

按[工具链](../scripts/toolchain.json)安装依赖，确认工作树干净并记录提交。使用独立构建目录。

```bash
git rev-parse HEAD
npm ci --ignore-scripts
npm --prefix packages/reach-rpc ci --ignore-scripts
npm run verify
bash scripts/verify-packaging.sh
```

Linux x64 打包验证需要 Docker、musl-tools 和 Rust musl 目标。它会运行 [Vault 打包工作流](workflows/package-vault.sh)。按需在受信任的同一提交单独构建私有设备包。

```bash
mkdir -p .reach
bash deploy/workflows/package-vault.sh .reach/device-bundle
(cd .reach/device-bundle && sha256sum -c SHA256SUMS)
```

保留外层校验和，传输后再次校验，解压到空目录并校验内部清单。此包包含 Vault、合成客户端、浏览器宿主和移除工具，独立于标准 Engine。浏览器默认指向示例站点。按[凭据协议](../docs/reference/protocol.md)在私有构建时固定目标，重新生成扩展并核对授权指纹。不要直接启用真实凭据。

使用[组件构建命令](../docs/dev/releases.md)构建预发专用镜像和 Engine。核对摘要后在预发项目内替换服务，保留数据和密钥。更新合成客户端的注册摘要与授权。执行以下检查。

```bash
bash deploy/workflows/smoke.sh https://pre.example.com
```

用预发 MCP 身份检查设备、工作区、只读访问与跨环境拒绝。用合成值验证取消、拒绝、一次审批、重复和并发调用。核对生产状态未变。提交变化后重新验证。

## 3. 合并与发布

确认 [Verify Reach](../.github/workflows/verify.yml) 的 Linux、macOS 和打包检查通过。必要时用 [Release Reach component](../.github/workflows/release.yml) 手动构建验证候选，使用与组件版本匹配的唯一 `-ci.N` 测试后缀。手动运行不会发布。

合并后核对主分支提交和版本，仅为变更的组件创建新标签 `gateway-vX.Y.Z`、`engine-vX.Y.Z`。不要移动已有标签。逐个核对提交、扫描结果、候选摘要和资产，由维护者在 `public-release` 审批。按[发布指南](../docs/dev/releases.md)独立下载复验，核对包与镜像来源。

## 4. 升级和回滚

先在与生产隔离的环境用新 Gateway 和旧 Engine 验证兼容性。保留旧镜像、配置和密钥。暂停写入后，用候选 Gateway 的构建产物对生产数据库做最终快照和迁移演练。变量指向数据库文件、新建的私有备份目录以及候选版本的 dist 目录。

```bash
node deploy/workflows/check-migration.mjs "$SOURCE_DB" "$NEW_BACKUP_DIR" "$GATEWAY_DIST"
```

脚本通过 SQLite 在线备份接口包含 WAL 中已提交的数据，只在临时副本上执行迁移、完整性和外键检查。失败时停止发布。确认能从快照恢复后，先升级 Gateway，保持凭据授权为空。

```bash
bash deploy/workflows/smoke.sh https://gateway.example.com
```

用已授权的旧设备验证原有 MCP 读操作，检查错误和重启次数。再升级一台受控设备并单独授权，验收后逐步扩大范围。

若健康检查、鉴权、隔离或读操作失败，停止扩容、撤销新增授权并停止写入。保留故障数据。恢复原镜像、配置、密钥及对应快照，使用空数据目录恢复数据库文件，保留原属主和权限，避免混入新版本的 WAL/SHM。v7 的 Gateway 无法打开 v8 数据库。恢复快照会丢失快照后的写入，恢复对外服务前核对差异并重跑验收。
