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

将 `CaiZongyuan/medical-spatial` 以 **L4 可选侧车插件（`medical-spatial`）** 集成至 ClinMesh，采用 **无头 Core 侧车 + 同源白名单代理 + ClinMesh 原生三维前端（零 Studio `iframe`）** 架构，涵盖服务端第 9 个可选插件（`apps/server/src/modules/medical-spatial/`）与前端第 5 个可物理删除的懒加载插件（`apps/web/src/plugins/medical-spatial/`），所有 6 套预设默认关闭：

1. **后端无头 Core 受管侧车与同源白名单反向代理（`apps/server/src/modules/medical-spatial/`）**：
   - 仅依赖 `identity`（并经 `tryResolve(DIAGNOSTICS_PORT)` 可选挂载临床影像桥接），对外提供 `/api/medical-spatial/v1/{status,sessions,leases/:leaseId/renew,leases/:leaseId/release,studies/:studyId/sessions}` 以及同源白名单 Core 代理 `/api/medical-spatial/v1/leases/:leaseId/core/*`。
   - 所有端点强制校验 Better Auth 会话、`X-ClinMesh-Practitioner-Role` 请求头、受信任 `Origin`（`assertTrustedMutation`）与 `actorKind === 'human'`；`medical-spatial.study-session.create` 登记在 `hisOperationCatalog` 并列入 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS`，彻底阻断智能体授权与像素访问。
   - 遵循 `DeploymentPolicyGuard`：`plugin-write-business-db: false` 时拒绝可写科研会话（`403 DEPLOYMENT_POLICY_DISABLED`）并在代理层动态拦截已签发租约的写操作而保留只读查看；`local-file-export: false` 时不仅透出 `exportAllowed: false`，代理层还直接拦截 `/v1/projects/:id/export` 与 `/v1/operations/{project.export,export.*}` 返回 `403`（只读租约同样禁止导出）。
   - 代理层采用 `ReadableStream` 流式透传请求体并施加可配置字节上限（默认 512 MiB，超限返回 `413 PAYLOAD_TOO_LARGE`），透传 `Idempotency-Key`、`Content-Length`、`Last-Event-ID` 等头部并对 SSE 路径禁用重试与响应缓冲（`X-Accel-Buffering: no`）；操作白名单收敛为显式允许集合，封禁 `workspace.{backup,restore,inspectBackup}`、`exec.*`、`probe.*` 及未集成的外部智能体派发操作。
   - 内置自包含的无头 Node IPC 子进程管理器直接拉起外部 Core 入口（`apps/server/dist/service-manager.js` 的 `ensureWorkspaceService`）与 Python 3.12 Spatial Worker（强制注入 `PYTHONUTF8=1` 与 `PYTHONIOENCODING=utf-8` 避免 Windows 编码异常，并以有界脱敏环形缓冲区捕获 `stderr` 诊断写入健康状态），**零依赖 `@medical-spatial/host` 或 `apps/studio/dist` 静态产物**。侧车仅监听 `127.0.0.1:<ephemeralPort>`，原始回环 `origin` 与 `sessionToken` 永久保留在 ClinMesh 服务端内存，绝不下发到浏览器；代理层以路径白名单严格封禁 `/v1/shutdown`、`/v1/auth/*` 等管理端点，并按需校验 `actorId`、`workspaceId`、`epoch` 与 `practitionerRoleId`；支持 `forceReconnect: true` 清理同用户旧租约并安全重启无其他用户的侧车实例。
   - 明确降级语义：外部运行时未配置（`RUNTIME_NOT_CONFIGURED`）、Core 产物缺失（`SERVER_ENTRY_MISSING`）或 Python 3.12 Spatial Worker 缺失（`PYTHON_WORKER_MISSING`）均不崩溃也不影响核心 HIS 与 2D 阅片。
2. **Zone 2 双库物理隔离与零像素内置助手关闭**：
   - Medical Spatial 工作空间与 `core.sqlite` 严格隔离于 `.data/medical-spatial/{research,clinical-studies,clinical-advisory}/`，从不写入 ClinMesh Operational SQLite，不新增业务表迁移。
   - 所有研究与临床会话固定下发 `assistantEnabled: false` 且前端彻底不集成 Studio 第三方助手侧栏、重复品牌设置与专科肝残余等非通用模块；三维画布与工作台容器标注 `data-agent-hidden="true"` 且所有写控件声明 `agentResponsibility`，禁止 UI 智能体桥接访问像素或代点操作。
3. **ClinMesh 原生轻量化三维前端与全套科研能力（`apps/web/src/plugins/medical-spatial/`）**：
   - 经 `shell/plugin-registry.tsx` 的 `import.meta.glob` 懒加载注册 4 个插槽：`MedicalSpatialWorkbenchSlot`（独立一级空间 `/imaging`）、`MedicalSpatialClinicalViewerSlot`（临床胸部 CT）、`MedicalSpatialViewerPreferencesSettingsSlot`（`/settings` 阅片偏好）与 `MedicalSpatialEngineSettingsSlot`（`/settings/modules` 引擎与 AI 模型配置），核心主入口与 `apps/patient-h5` 零静态导入，且**零新增 Cornerstone3D / Three.js / VTK.js 第三方 npm 依赖**；`verify-package-boundaries.ts` 与 `staff-entry-budget.ts` 联合守卫隔离与 `< 2,000,000` bytes 首屏体积预算。
   - 原生渲染管线基于纯 HTML5 2D `<canvas>` 三平面 MPR（HTTP 206 Range 首帧渐进加载 + 4 并发 × 32 切片中心向外后台水合 + 小端 `TypedArray` 零冗余拷贝解码 + `requestAnimationFrame` 重绘合并、离屏底图分层缓存与交互覆盖分离、基于 `voxelToWorld` 方向余弦的非轴位／斜位 MRI 解剖轴映射与非 HU 自动窗宽窗位、有界 256 MiB LRU 3D 掩膜缓存与单层增量刷新、窗宽窗位 presets 与右键拖动调窗、十字线联动、缩放平移、3D 测距尺）与纯 WebGL2 `MSBG v1` 二进制三维表面渲染器（逐对象显隐/透明度/旋转缩放、视点相关高光、GPU 缓冲回收、上下文丢失恢复与稳定全局相机包围盒）。
   - 独立顶层空间 `/imaging`（左侧导航轨「三维影像工作台」，`Alt+5`）随 `medical-spatial` 插件独立显隐，与 `lakehouse` 的 `/research` 空间完全解耦；启动后工作台状态徽章、连接指示、技术详情弹出层、Worker 恢复与重新连接／关闭按钮经 `WorkspaceHeaderPatient` / `WorkspaceHeaderActions` 直接挂载到应用壳层唯一 48px 顶栏，主体全幅铺满且零双重横栏；完整提供项目管理与 Hub（新建/列表/二进制 `.msproj.tar` 流式归档导入导出）、DICOM / NIfTI / DICOM-SEG 浏览器上传导入与单工件标准格式导出（`export.volumeNifti` / `export.nifti` / `export.seg` / `export.mesh` 及 STL / OBJ）、空白分割创建、草稿并发串行编辑队列（笔刷/多边形/剪刀剔除与保留框内/撤销/重做/紧凑检查点/语义重命名/历史版本恢复 `history.restore`）、确定性 P1 三维后处理算子（`segmentation.morphology` / `segmentation.filterIslands` / `segmentation.interpolate` / `segmentation.regionGrow` / `segmentation.components`）、多模态刚体／仿射配准与 FLIRT 矩阵导入／网格重采样（`spatial.compareGrids` / `spatial.register` / `spatial.importFlirtRegistration` / `spatial.resample`）、VTK 3D 重建（含已有 `mesh` 自动水合）、权威体积计算（`spatial.volume`）、精确三角面距（`spatial.distance`）与血管流域分区（`vascular.territory`）、AI 自动分割向导（含 `http` 模型端点配置）、SSE 实时事件流（`GET /v1/events` + `Last-Event-ID` 与降级轮询）、LPS 空间批注与回复（`comment.reply`）、修订审核队列（多段 `history.diff` 绿／红体素覆盖层，自审切换须显式确认）、已保存场景（`scene.save` / `scene.list` / `scene.inspect`）以及科研运行血缘零副作用重放（`run.list` / `run.replay`）。
   - 三维影像工作台（`/imaging`）采用**同会话作用域保活隐藏**：在同一用户、同一 Workspace/Epoch、同一执业岗位下切往临床工作台、聊天、智能体或临床科研时，仅隐藏容器而不卸载原生工作台（同时通过 `headerActive` 停用顶栏 Portal 避免向其他空间泄露控件），保留当前切片位置、内存体数据与未保存草稿并维持心跳续期；进入系统设置、显式点击「关闭工作台」、切换岗位、重置世代、停用插件、关闭标签页或退出登录时立刻销毁并释放租约（临床胸部 CT 只读 MPR 仍严格随切病例/关窗立即销毁，不做保活）。
4. **临床放射只读三维 MPR、Zone 2 AI 3D 辅助建议与科研一键直达（`POST /api/medical-spatial/v1/studies/:studyId/{sessions,ai-advisory,research-handoff}`）**：
   - 复用 `diagnostics` 的 `resolveVerifiedCtDicomSource` 完整权限与完整性链路：强制校验岗位、`ACCESS_JUDGMENT_PORT`、Workspace/Epoch、报告已发布、`chest-ct-plain` 模态以及 `.data/imaging-assets/sources/<assetId>/<seriesIndex>/*.dcm` 字节长度与 SHA-256（按 `(ino, size, mtimeNs, ctimeNs)` 文件指纹缓存已核验结果，任意文件变动立即重新逐字节核对），返回不透明元数据（绝不向前端或错误报文暴露 `assetId` 或本机路径）。
   - 因 Medical Spatial Core 只读模式禁止首次初始化且清空 `allowedImportRoots`，服务端在每次鉴权与完整性核验通过后，按已核验内容摘要 `assetOutputHash` 派生无患者/病例私有元数据的只读体数据缓存目录 `.data/medical-spatial/clinical-studies/<hash>/`：首访时通过服务端内部无头可写租约经本机回环 HTTP `/v1/uploads` 与 `study.import` 导入并持久化不透明 `bridge-meta.json`，随后立即 `release`、`close` 可写实例并清理临时 `staging/` 上传副本；对外签发严格 `readOnly: true`（只读实例以 `persistentWorker: false` 运行且默认空闲保活 60 秒，Core 独立对写操作返回 HTTP `403`）、按调用方 `actorId + workspaceId + epoch + practitionerRoleId + studyId` 独立追踪隔离的浏览器只读租约，使重置 Epoch 或新病例命中同内容哈希时直接秒开而无重复导入与落盘膨胀。
   - **临床 AI 3D 辅助重建建议层（`GET/POST /api/medical-spatial/v1/studies/:studyId/ai-advisory`）**：在临床三维 MPR `2×2` 右下角第 4 格（与 `3D` 视图）中，医生可在不离开报告页的前提下按需触发或读取已缓存的 AI 3D 重建建议（`medical-spatial.study-ai-advisory.run` 同样登记于 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS` 且受 `plugin-write-business-db` 部署策略守卫）。服务端在独立目录 `.data/medical-spatial/clinical-advisory/<hash>/`（按 `assetOutputHash + modelId` 派生，优先复用已解码临床体数据免重传 DICOM，绝不中断前台三平面只读 MPR）中以临时服务端可写租约执行本机 AI 自动分割与平滑 VTK 3D 表面重建，完成后立刻关闭可写 Core 并清理 `staging/`，仅向浏览器签发严格 `readOnly: true`（`exportAllowed: false`、`assistantEnabled: false`）的只读租约用于拉取 `MSBG v1` 三维网格与三平面半透明轮廓叠加。前端显著标示「AI 辅助 3D 重建建议 · 仅供参考（未入病历）」，对 ClinMesh 临床病历 SQLite 始终保持 0 写入，不自动修改诊断或报告。
   - 临床报告阅片器（`apps/web/src/plugins/imaging-viewer/imaging-viewer.tsx`）仅在 `medical-spatial` 启用、检查为 `chest-ct-plain` 且侧车＋Python Worker 就绪时，显示「2D 常规阅片 / 三维 MPR（只读）」切换，保留既有 `frame-stack` 与 `tiled-pyramid` 零改动；当部署策略同时允许写入（`writeAllowed === true`）时，在阅片栏额外提供 **「AI / 3D 重建」** 一键桥接按钮（及第 4 格内的「工作台精修」），调用登记于 `HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS` 的 `medical-spatial.study-research-handoff.create`（`POST /api/medical-spatial/v1/studies/:studyId/research-handoff`），经完整临床权限与 `plugin-write-business-db` 策略核验后，将该套胸部 CT 幂等桥接至当前工作区/Epoch 隔离的 `.data/medical-spatial/research/<workspaceId>/<epoch>/` 项目（不写 ClinMesh 业务 SQLite），并通过受 `sessionScopeKey` 隔离的一次性启动目标自动跳转 `/imaging`、启动科研工作台并直达打开体数据与右侧「分割」面板；切岗、重置或退登时自动清空未消费目标。三维只读视图仍通过单调代际号、请求 `AbortController` 与过期租约即时释放隔离切病例／切岗／重置世代／退出时的迟到响应，并仅在原生 `<canvas>` 首帧轴位体数据实际渲染后单次触发既有 `onFrameShown` 放行已阅确认。

## Alternatives considered

1. **通过 `iframe` + `postMessage` 复用上游 `apps/studio` 静态前端**：
   - 会引入难以消除的双重顶栏/导航视觉割裂、跨源回环端口连接与 CSP/Cookie 复杂度、额外 `apps/studio/dist` 与 `@medical-spatial/host` 构建耦合，且与上游 Studio 专有模块演进强绑定。改为仅消费无头 Core HTTP API 并由 ClinMesh 原生实现统一设计系统前端，既消除全部 `iframe` 与跨源令牌暴露，又完全掌控 UI 体验与交互演进。
2. **在 `apps/web` 引入 Cornerstone3D / Three.js / VTK.js 前端重型渲染库**：
   - 会显著增大前端依赖体积与构建维护成本，威胁 `staff-entry-budget` 与轻量 2D 边界；基于 Core 提供的规整 LPS 体数据、HTTP 206 Range 切片与 `MSBG v1` 三角网格二进制格式，自研纯 2D `<canvas>` MPR 与纯 WebGL2 表面渲染器即可零新增前端依赖并保持毫秒级首帧。
3. **将 `CaiZongyuan/medical-spatial` 源码拷贝进 ClinMesh 仓库或让 Core 直接读取 `.data/imaging-assets/sources/` 本地目录**：
   - 前者违反仓库单一边界并导致双份源码漂移；后者向侧车暴露宿主机资产目录结构与 `assetId`。保持外部构建目录配置与服务端核验 SHA-256 后的回环 `/v1/uploads` 字节流注入，彻底阻断目录遍历与路径泄露。

## Consequences

- ClinMesh 核心服务端模块数增至 24 个（其中 9 个可物理删除的 `optional` 插件），前端懒加载插件增至 5 个；默认预设全关闭，零新增必选外部依赖与零前端重型 3D npm 依赖，`pnpm dev` 与 `pnpm check` 在无外部 Medical Spatial 与无 Python 环境下 100% 正常通过，且 `/consultation` 与 `/care-operations` 冷启动首屏 JS 体积保持在 2,500,000 bytes 预算内。
- 运维或研究者仅需构建外部 `CaiZongyuan/medical-spatial` 的 Core 服务端与 `engine/spatial/.venv`（无需构建 Studio 前端）并配置 `CLINMESH_MEDICAL_SPATIAL_ROOT`，在设置页启用 `medical-spatial` 后，即可在独立一级空间 `/imaging` 使用完整原生三维影像工作台、在 `/settings` 与 `/settings/modules` 管理阅片偏好与 AI 分割引擎，并在门诊／住院胸部 CT 报告页按需切换原生只读三维 MPR。
