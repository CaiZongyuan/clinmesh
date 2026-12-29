# Agent Note: Medical Spatial L4 可选侧车插件与临床只读三维 MPR 阅片

Status: implemented

## Problem

ClinMesh 既有 2D 放射阅片器（`frame-stack` canvas）与病理切片阅片器（`tiled-pyramid` OpenSeadragon）已覆盖常规胸片、胸部 CT 平扫二维翻片与乳腺数字病理切片，但在医学三维影像科研（DICOM / NIfTI 多平面重建 MPR、交互式笔刷分割、3D 表面重建、定量体积测量）与临床胸部 CT 只读三维 MPR 阅片场景下存在明确能力缺口。

直接向 ClinMesh 核心包引入 Cornerstone3D、VTK.js、Python 3.12（SimpleITK / VTK）或拷贝外部三维引擎源码，会破坏以下既有红线：

- 破坏 ClinMesh 单进程 TypeScript 模块化单体与轻量依赖边界，使 `pnpm dev`、`pnpm check` 与无 Python 环境的 CI 强耦合外部重型计算栈；
- 污染职工端首屏 JS 预算（`staff-entry-budget`）与独立患者端 `apps/patient-h5`；
- 将三维工作空间二进制体数据、分割掩膜或外部引擎状态混入 Operational SQLite，违背两区数据合规与单写者隔离；
- 绕过 ClinMesh 既有身份鉴权、请求级执业岗位（`X-ClinMesh-Practitioner-Role`）、`ACCESS_JUDGMENT_PORT` 病例权限、零像素智能体隔离与 `onFrameShown` 报告已阅门禁。

## Decision

将 `CaiZongyuan/medical-spatial` 以 **L4 可选侧车插件（`medical-spatial`）** 集成至 ClinMesh，涵盖服务端第 9 个可选插件（`apps/server/src/modules/medical-spatial/`）与前端第 5 个可物理删除的懒加载插件（`apps/web/src/plugins/medical-spatial/`），所有 6 套预设默认关闭：

1. **后端受管回环侧车与租约控制面（`apps/server/src/modules/medical-spatial/`）**：
   - 仅依赖 `identity`（并经 `tryResolve(DIAGNOSTICS_PORT)` 可选挂载临床影像桥接），对外提供 `/api/medical-spatial/v1/{status,sessions,leases/:leaseId/renew,leases/:leaseId/release,studies/:studyId/sessions}`。
   - 所有端点强制校验 Better Auth 会话、`X-ClinMesh-Practitioner-Role` 请求头、受信任 `Origin`（`assertTrustedMutation`）与 `actorKind === 'human'`；`medical-spatial.study-session.create` 登记在 `hisOperationCatalog` 并列入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`，彻底阻断智能体授权与像素访问。
   - 遵循 `DeploymentPolicyGuard`：`plugin-write-business-db: false` 时拒绝可写科研会话（`403 DEPLOYMENT_POLICY_DISABLED`）而保留只读查看；`local-file-export: false` 时透出 `exportAllowed: false`。
   - 优先动态解析可选外部包 `@medical-spatial/host/runtime`（通过 `vite.config.ts` externalize 与本地环境声明，不向 `package.json` 声明未发布到公共 npm registry 的依赖以免阻塞 `pnpm install`）；若未在 `node_modules` 安装但通过 `CLINMESH_MEDICAL_SPATIAL_ROOT` 提供已构建外部目录，则经与 `@medical-spatial/host` 兼容的 Node IPC 协议拉起 `<root>/packages/host/dist/runtime-worker.js` 受管进程。所有侧车 URL 严格锁定 `http://127.0.0.1:<port>`，错误与状态报文统一净化宿主机路径与令牌。
   - 明确降级语义：外部运行时未配置（`RUNTIME_NOT_CONFIGURED`）、Core 产物缺失（`SERVER_ENTRY_MISSING`）、Studio 静态包缺失（`WEB_BUNDLE_MISSING`）、宿主缺失（`HOST_PACKAGE_MISSING`）或 Python 3.12 Spatial Worker 缺失（`PYTHON_WORKER_MISSING`）均不崩溃也不影响核心 HIS 与 2D 阅片。
2. **Zone 2 双库物理隔离与零像素内置助手关闭**：
   - Medical Spatial 工作空间与 `core.sqlite` 严格隔离于 `.data/medical-spatial/{research,clinical-studies}/`，从不写入 ClinMesh Operational SQLite，不新增业务表迁移。
   - 所有研究与临床会话固定下发 `assistantEnabled: false`，绝不替代 ClinMesh 内置 `pi-durable` 临床助手；前端嵌入容器标注 `data-agent-hidden="true"` 且启动／停止控件声明 `agentResponsibility`，禁止 UI 智能体桥接访问像素或代点操作。
3. **前端懒加载嵌入与 `medical-spatial.studio.embed` v1.0 协议（`apps/web/src/plugins/medical-spatial/`）**：
   - 经 `shell/plugin-registry.tsx` 的 `import.meta.glob` 懒加载注册 `MedicalSpatialWorkbenchSlot` 与 `MedicalSpatialClinicalViewerSlot`，主入口与 `apps/patient-h5` 零静态导入；`verify-package-boundaries.ts` 与 `staff-entry-budget.ts` 联合守卫隔离边界。
   - `/research` 空间在启用 `lakehouse` 或 `medical-spatial` 任一插件时可见；同时启用时提供「患者队列与湖仓 / 三维影像空间工作台」切换。面向医生的工作台顶栏仅呈现名称、模式、简洁连接状态与按需展开的技术详情弹窗（异常或降级时再展示明确提示）。
   - 科研三维工作台（`/research`）采用**同会话作用域保活隐藏**：在同一用户、同一 Workspace/Epoch、同一执业岗位下切往临床工作台、聊天、智能体或在科研两页签间切换时，仅隐藏容器而不销毁 iframe，保留当前切片位置与未保存编辑并维持心跳续期；进入系统设置、显式点击「关闭工作台」、切换岗位、重置世代、停用插件、关闭标签页或退出登录时立刻销毁并释放租约（临床胸部 CT 只读 MPR 仍严格随切病例/关窗立即销毁，不做保活）。
   - 嵌入 `iframe` URL 仅携带 `embed=1&parentOrigin=...&workspaceId=...`（只读时附 `readOnly=1`），**严禁把 `sessionToken` 拼入 URL 查询串或 hash**；仅在收到匹配 `event.source`、精确回环 `event.origin`、`protocol === 'medical-spatial.studio.embed'`、`protocolVersion === '1.0'` 且单次挂载 `sessionId` 的 `ready` 消息后，通过 `postMessage` 指定目标 `origin`（禁用 `*`）发送 `open` 载荷。租约按 `renewIntervalMs` 续期，在卸载、`pagehide` 及 `registerSignOutCleanup(..., { priority: 'before' })` 退出清理时释放。
4. **临床放射只读三维 MPR 桥接（`POST /api/medical-spatial/v1/studies/:studyId/sessions`）**：
   - 复用 `diagnostics` 的 `resolveVerifiedCtDicomSource` 完整权限与完整性链路：强制校验岗位、`ACCESS_JUDGMENT_PORT`、Workspace/Epoch、报告已发布、`chest-ct-plain` 模态以及 `.data/imaging-assets/sources/<assetId>/<seriesIndex>/*.dcm` 字节长度与 SHA-256，返回不透明元数据（绝不向前端或错误报文暴露 `assetId` 或本机路径）。
   - 因 Medical Spatial Core 只读模式禁止首次初始化且清空 `allowedImportRoots`，服务端按 `workspaceId + epoch + studyId + assetOutputHash` 派生独立工作空间，首访时通过服务端内部无头可写租约经本机回环 HTTP `/v1/uploads` 与 `study.import` 将已核验 `.dcm` 字节流导入并持久化不透明 `bridge-meta.json`，随后立即 `release` 并 `close` 该可写实例，再对外签发严格 `readOnly: true` 的浏览器只读租约（Core 独立对任何写操作返回 HTTP `403`）；同版本后续打开直接命中缓存免重复解码。
   - 临床报告阅片器（`apps/web/src/plugins/imaging-viewer/imaging-viewer.tsx`）仅在 `medical-spatial` 启用、检查为 `chest-ct-plain` 且侧车＋Python Worker 就绪时，显示「2D 常规阅片 / 三维 MPR（只读）」切换，保留既有 `frame-stack` 与 `tiled-pyramid` 零改动；三维视图通过单调代际号、请求 `AbortController` 与过期租约即时释放隔离切病例／切岗／重置世代／退出时的迟到响应，并仅在首帧合法 `frameShown` 后单次触发既有 `onFrameShown` 放行已阅确认。

## Alternatives considered

1. **在 `apps/web` 直接集成 Cornerstone3D / VTK.js 与浏览器端 DICOM/MPR 管线**：
   - 会显著增大前端依赖体积与构建维护成本，破坏 `staff-entry-budget` 与既有 `frame-stack` 轻量 2D 边界，且无法在浏览器内复用 SimpleITK / VTK 高质量体重建与科研分割管线。
2. **将 `CaiZongyuan/medical-spatial` 源码拷贝进 ClinMesh 仓库或设为 `package.json` 硬依赖**：
   - 违反仓库单一边界并导致双份源码漂移；此外 `@medical-spatial/host` 尚未发布到公共 npm registry，将其写入 `peerDependencies` 会导致 pnpm 11 的自动依赖检查在离线／公共镜像下直接以 `ERR_PNPM_FETCH_404` 失败。改为外部构建目录配置 + 可选动态解析与受管 IPC 回退，既保持零源码拷贝又能真机联调。
3. **让 Medical Spatial Core 直接挂载 ClinMesh `.data/imaging-assets/sources/` 目录做本地路径导入**：
   - 会向侧车暴露宿主机资产目录结构与 `assetId`，违背零路径泄露与最小权限原则；改由服务端核验 SHA-256 后经回环 `/v1/uploads` 字节流注入，彻底阻断目录遍历与 `assetId` 泄露。

## Consequences

- ClinMesh 核心服务端模块数增至 24 个（其中 9 个可物理删除的 `optional` 插件），前端懒加载插件增至 5 个；默认预设全关闭，零新增必选外部依赖，`pnpm dev` 与 `pnpm check` 在无外部 Medical Spatial 与无 Python 环境下 100% 正常通过。
- 运维或研究者按需配置 `CLINMESH_MEDICAL_SPATIAL_ROOT`（指向外部构建好的 `medical-spatial` 仓库与 `engine/spatial/.venv`）并在设置页启用 `medical-spatial` 后，即可在 `/research` 使用完整三维影像工作台并在门诊／住院胸部 CT 报告页按需切换只读三维 MPR。
- 当 `@medical-spatial/host` 未来正式发布至 npm registry 后，部署方可直接安装该可选包由 `import('@medical-spatial/host/runtime')` 接管，无需修改上层协议或临床页面。
