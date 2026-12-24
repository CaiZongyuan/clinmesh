# Agent Note: 专病包算子沙箱（QuickJS-WASM）与宿主运行时

Status: implemented

## Problem

v2 专病包制品格式支持声明 `operators/*.js` 纯计算算子，但此前平台缺少无能力执行沙箱与宿主运行时：`quickjs-wasi@3.6.2` 仅作为可选插件传递依赖存在，服务端无法在隔离环境中运行包算子，也未在宿主侧统一完成可评分事实过滤、最小人口学主体派生、参数校验、输出 schema 校验、`id@version` 锁校验与进程内故障降级；现有 `PRIVATE_CLINICAL_OPERATORS_PORT` 属进程内任意函数注入，不能充当包算子执行通道。本决策延续[专病包制品格式 v2、安全归档读取与单一加载器](2026-12-09-disease-pack-v2-artifact-and-single-loader.md)。

## Decision

1. **依赖锁定与生产构建外置**：`apps/server/package.json` 直接锁定 `quickjs-wasi: 3.6.2`；`apps/server/vite.config.ts` 外置 `quickjs-wasi`、输出独立 `dist/operator-sandbox.js` 入口并将 `quickjs.wasm` 复制到 `apps/server/dist/quickjs.wasm`，由 `scripts/verify/verify-production-artifacts.ts` 在隔离临时目录验收魔数头、未内联实现、独立执行与官方包算子版本锁。
2. **QuickJS-WASM 无能力单次隔离沙箱**：`apps/server/src/modules/clinical-evidence/infra/operator-sandbox.ts` 先以 `platformOperatorInputSchema` 严格校验输入，再将源码在只编译实例中编译为字节码并按 `(packId, packVersion, contentHash, operatorId@operatorVersion)` 缓存（上限 512 条）；每次调用新建并立即销毁执行实例，裁剪 `DATE`、`EVAL`、`PROXY`、`PROMISE`、`WEAK_REF`、`PERFORMANCE`、`DOM_EXCEPTION`、`ATOB_BTOA` 及残留 `Math.random`/`eval`/`Function`/`queueMicrotask`，WASI 层禁时钟/随机数/写流且不注入宿主函数。资源限额为内存 16 MiB、栈 256 KiB、输入 JSON 上限 1 MiB、100 次中断回调确定性预算、50 ms 本线程 CPU 预算与 1000 ms 独立墙钟看门狗（预算与时钟细则见[包内容 CPU 计量边界](2026-12-11-operator-content-cpu-budget.md)、[线程 CPU 预算与独立墙钟看门狗](2026-12-11-operator-cpu-budget-and-wall-watchdog.md)与[同步 QuickJS 实例化](../bug-fix/2026-12-11-operator-continuous-wall-clock-budget.md)）。
3. **宿主运行时与确定性事实过滤**：`clinical-evidence` 通过 `executePackOperator` 端口执行算子（规则归 `domain/operator-runtime-rules.ts`），仅向 `subject` 透传整岁年龄 `ageYears` 与性别 `sex`；事实总账按 `asOf` 过滤，存在态仅保留 `present` / `absent`、`eligibleForScoringAndRedLine === true` 且排除 `entered-in-error`，超限时按 `effectiveAt` 降序再按 `factId` 字典序确定性截取；参数按声明默认值校验（越界返回 `400 OPERATOR_PARAM_INVALID` 且不降级算子）；输出经 `parsePlatformOperatorResult` 校验。
4. **实现版本锁与进程内故障降级**：仅使用经制品字节摘要核验的算子建立进程内 `(packId, operatorId@operatorVersion)` 锁，官方包另由 `data/manifests/disease-pack-operators.lock.json` 在 `pnpm disease-pack:check` 与 `pnpm verify:prod-artifacts` 中只追加校验。确定性失败返回 `unavailable`（`operator-failed`）并立即禁用该包版本该算子；单次 `input-too-large` 不禁用；CPU 预算或墙钟看门狗连续超时 3 次才禁用并在任意非超时调用后清零。降级状态仅存于进程内只读 `degradation` 字段，不入库、不进入命令回执、不改 `contentHash`。

## Alternatives considered

- **使用 Node.js `worker_threads` 线程池执行每次调用**：引入序列化拷贝、调度复杂度与常驻内存；实测单次全新 QuickJS-WASM 实例新建销毁约 1 ms、常规调用 1.2–1.5 ms，配合 100 ticks 确定性预算、50 ms CPU 预算与 1000 ms 看门狗已满足同步执行边界，因此不建线程池。
- **跨调用复用 QuickJS 实例仅清理已知全局**：客体仍可污染 `Object.prototype`、`Array.prototype` 或闭包状态，无法证明跨患者零残留，故采用每次调用全新实例、用完即毁。
- **仅靠墙钟超时不设确定性中断预算**：受宿主机 CPU 抖动影响会破坏同输入确定性，故以中断回调计数为主预算，耗时故障连续 3 次才触发降级。
- **将算子锁文件放入各专病包目录内部**：破坏 v2 制品顶层元数据白名单，故统一收归 `data/manifests/disease-pack-operators.lock.json`。

## Consequences

- 恶意或异常包算子仅返回 `unavailable`（`operator-failed`）并局部降级，不影响主进程与同包其他健康算子；平台受信公式复用同一宿主入口见[平台算子库、统一宿主入口与人工定锚优先](2026-12-10-platform-operators-and-finding-anchor-priority.md)。
- 合作式中断看门狗不能抢占无回调的宿主原生挂起；后续新增复杂算子时须持续观测中断 tick 预算消耗。
