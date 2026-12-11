# Agent Note: 专病包算子沙箱（QuickJS-WASM）与宿主运行时

Status: proposed

## Problem

在 Preview W5-1a 冻结专病包制品格式 v2 与平台算子契约后，专病包清单已能声明 `operators/*.js` 算子模块、输入事实类别、最大输入条数、参数声明与六种平台结果类型，但平台尚无任何安全执行器与宿主运行时：`quickjs-wasi@3.6.2` 仅作为可选代码执行插件的传递依赖存在，服务端既不能在无能力沙箱中运行包算子，也没有在宿主侧完成可评分事实过滤、人口学主体派生、调用参数校验、输出 schema 校验、`id@version` 实现锁定与故障降级隔离。同时，现有私有算子注入端口（`PRIVATE_CLINICAL_OPERATORS_PORT`）仍是进程内任意函数，不能充当专病包插件算子的执行通道。本提案延续[专病包制品格式 v2、安全归档读取与单一加载器](2026-12-09-disease-pack-v2-artifact-and-single-loader.md)，在 W5-2a1 落定 QuickJS-WASM 算子沙箱、宿主运行时与生产打包门禁，待 W5 插件线收口后于 W5-15 统一归档为 `implemented`。

## Proposal

1. 依赖锁定与生产构建外置：在 `apps/server/package.json` 直接声明 `quickjs-wasi: 3.6.2`，与可选代码执行插件锁定版本保持一致，确保 `pnpm-lock.yaml` 仅有一份安装。`apps/server/vite.config.ts` 将 `quickjs-wasi` 外置，新增 `operator-sandbox` 独立生产入口，并在打包结束时将 `quickjs.wasm` 复制到 `apps/server/dist/quickjs.wasm`。`scripts/verify/verify-production-artifacts.ts` 强制要求 `dist/operator-sandbox.js` 与 `dist/quickjs.wasm` 均存在（不回退源码执行器），核验 `quickjs.wasm` 魔数头与 `dist/*.js` 未内联 `quickjs-wasi` 内部实现，在无源码树祖先的隔离临时目录中仅从构建入口与独立生产依赖副本加载沙箱执行夹具算子并用严格 `platformOperatorQuantityResultSchema` 验收输出，同时校验官方包算子版本锁。
2. QuickJS-WASM 无能力沙箱执行器（`apps/server/src/modules/clinical-evidence/infra/operator-sandbox.ts`）：基于 `quickjs-wasi@3.6.2` 本机实测参数落定执行模型。输入在序列化交给客体前先经 `platformOperatorInputSchema` 严格校验（拒收 `subject` 额外身份键与不可评分事实）。编译与执行分离——算子源码在独立只用于编译的实例中编译为字节码（`EvalFlags.TYPE_GLOBAL | EvalFlags.STRICT`，`CompileFlags.STRIP_SOURCE`），按 `(packId, packVersion, contentHash, operatorId@operatorVersion)` 缓存（上限 512 条）；执行实例仅开启 `REGEXP | JSON | MAP_SET | TYPED_ARRAYS | BIG_INT`，裁掉 `DATE`、`EVAL`、`PROXY`、`PROMISE`、`WEAK_REF`、`PERFORMANCE`、`DOM_EXCEPTION` 与 `ATOB_BTOA`，因此执行实例无法直接解析源码，只能载入字节码。针对实测中裁剪后仍残留的 `Math.random`、`eval`、`Function` 与 `queueMicrotask` 全局对象，在载入算子前先执行预编译加固字节码删除上述全局，并在 WASI 层将 `clock_time_get` 固定为 0、`random_get` 清零、`fd_write` 返回 `ERRNO_NOSYS`，且不注入任何宿主函数。每次调用新建执行实例、调用后立即销毁（本机实测新建与销毁约 1 ms，10 条事实约 1.2–1.5 ms / 1 次中断回调，2000 条事实约 820–912 KiB、约 20–38 ms / 1–10 次中断回调）。算子遵循单文件全局脚本约定，在全局定义 `evaluate(inputJson)`，宿主传入与取回单个 JSON 字符串并在取串前校验 `isString` 防止触发客体 `toString()` 副作用。资源限额设为内存 16 MiB、栈 256 KiB、输入 JSON 上限 1 MiB、确定性指令预算 100 次中断回调（约 100 万条字节码指令，可确定性截断死循环与灾难性正则）并以只累计包源码冷编译与零回调客体执行的 50 ms 本线程 CPU 预算限制计算量（宿主实例装载、加固与销毁不计入 CPU），另以 1000 ms 墙钟看门狗覆盖实例准备、仅在中断回调中处理异常拖长（输出不设独立字节上限，由 16 MiB 内存预算与严格结果 schema 共同约束）；当前预算范围以[包内容 CPU 计量边界](../../implemented/architecture/2026-12-11-operator-content-cpu-budget.md)为准，时钟与故障语义见[线程 CPU 预算与独立墙钟看门狗](../../implemented/architecture/2026-12-11-operator-cpu-budget-and-wall-watchdog.md)，不建工作线程池。
3. 宿主运行时（`clinical-evidence` 提供 `executePackOperator` 端口，规则拆分至 `domain/operator-runtime-rules.ts`）：输入侧新增可选 `subject`（判断时点整岁年龄 `ageYears` 与性别 `male | female | unknown`，由宿主基于患者资料计算，严禁透传姓名、编号或出生日期等其他身份信息）；从临床事实总账取截至 `asOf` 的患者事实，存在态采用白名单仅保留 `present` 与 `absent`（`not-asked` 与后续引入的 `unknown` 自动排除），仅保留 `eligibleForScoringAndRedLine === true`（未采信外院资料排除），记录状态排除 `entered-in-error`（保持 `final`、`amended` 及 W4-2 新增 `corrected` 可评分），仅保留声明的 `inputCategories`，超限时按 `effectiveAt` 降序（缺生效时间的排在后，绝不返回 `NaN`）再按 `factId` 字典序确定性截取；调用参数以声明默认值为基础逐项校验类型与范围，未声明参数键与越界阈值以 `OPERATOR_PARAM_INVALID`（400）拒绝且不归咎于算子；输出按声明 `outputKind` 经 `parsePlatformOperatorResult` 严格校验，允许算子自行返回 `unavailable`（`insufficient-input`）而不触发降级。
4. 实现锁定与进程内故障降级：仅使用经真实制品文件字节摘要校验通过的算子建立进程内 `(packId, operatorId@operatorVersion)` 锁（无制品字节的内存包不得以声明哈希预占锁），执行前复核算子文件 SHA-256 与清单一致，同包不同版本出现冲突哈希时拒绝该包版本的算子；同时为官方包在 `data/manifests/disease-pack-operators.lock.json` 维护仓内只追加版本锁（不依赖 `.git` 元数据），`pnpm disease-pack:check` 与 CI 生产产物门禁 `pnpm verify:prod-artifacts` 均校验实现变更未升版本或未登记即失败，并提供 `--update-operator-lock` 仅追加新版本记录。确定性失败（编译错误、缺入口、超出指令预算、内存或栈超限、运行时抛错、输出不合结构、锁校验失败）使该次调用返回 `unavailable`（`operator-failed`），并立即在该包版本上禁用该算子、标记包降级（记录算子、版本、原因与时间，纯进程内状态，不入库、不进入启停命令响应与 `command_receipt`、不改 `contentHash`）；单次输入超限（`input-too-large`）仅拒绝当次调用、不禁用算子；CPU 预算超限或独立墙钟看门狗超时仅在真正连续 3 次时禁用（中间任意成功或 `input-too-large` 等非超时调用均清零计数）。降级状态仅在现有只读目录与门诊/住院专病包查询中以可选 `degradation` 字段呈现。私有算子注入端口 `PRIVATE_CLINICAL_OPERATORS_PORT` 保持原状且绝不绕过 `executePackOperator`。

## Alternatives considered

- **为每次算子调用启用 Node.js `worker_threads` 线程池**：虽然可避免主事件循环阻塞，但引入线程间序列化拷贝、池调度复杂度与额外常驻内存；基于 `quickjs-wasi@3.6.2` 本机实测，常规 10 条事实调用仅约 1.2–1.5 ms，2000 条满载事实约 20–38 ms，且 50 ms 本线程 CPU 预算限制计算消耗，1000 ms 看门狗在中断回调中处理异常拖长，故采用单线程同步实例执行。该合作式看门狗不能抢占无回调的宿主原生挂起，不把 CPU 预算等同于墙钟阻塞上限。
- **跨调用复用同一个 QuickJS 实例并仅清理已知全局变量**：客体代码可污染 `Object.prototype`、`Array.prototype` 或闭包状态，难以证明跨患者调用完全无残留；实测新建并销毁一次 QuickJS-WASM 实例仅约 1 ms，故采用每次调用全新实例、用完即毁的硬隔离策略。
- **在宿主层仅靠 `wallClockTimeoutMs` 做超时控制，不设确定性中断计数**：单纯依赖墙钟会因宿主机 CPU 抖动导致同一输入在不同时间出现不同结果；以中断回调计数（100 ticks）作为主预算保留确定性，并以 50 ms 本线程 CPU 限额覆盖冷编译、装载及零回调执行；独立 1000 ms 墙钟看门狗不用于常规计算判定，耗时故障采用连续 3 次才降级的策略。
- **将算子锁文件放入各专病包目录内部**：会破坏 v2 制品目录布局与归档白名单校验（`ROOT_METADATA_FILENAMES` 仅允许 `manifest.json`、`checksums.json`、`signature.json`）；统一归入 `data/manifests/disease-pack-operators.lock.json` 与仓内其余锁文件保持一致，并可在无 `.git` 元数据的源码副本与 CI 门禁中直接校验。

## Acceptance criteria

1. 恶意与异常夹具算子（死循环、内存炸弹、超长字符串、栈溢出、灾难性正则、读取时钟与随机数、尝试 `eval` / `Function` 动态求值、跨调用残留全局、输出不合结构、抛错）全部仅返回 `unavailable`（`operator-failed`），进程与同包其他健康算子不受影响，故障包版本被标记降级并在只读运行时与目录查询中呈现。
2. 算子无法访问时钟、随机数、动态求值与任何宿主能力；两次调用之间全局状态不残留；同一输入重复调用输出完全一致；CPU 预算或独立墙钟看门狗的连续超时 3 次才禁用并在成功调用后重置计数。
3. 宿主输入仅含声明类别内的可评分事实（排除 `not-asked`、`unknown`、`entered-in-error` 与未采信外院资料，保持 `corrected` 可评分），超限时按 `effectiveAt` 降序与 `factId` 升序确定性截取；`subject` 仅暴露 `ageYears` 与 `sex`；未声明参数键与越界参数被拒且不降级算子。
4. 实现文件哈希不符或同进程内同一 `id@version` 出现不同哈希时该包版本算子被拒并标记降级；`pnpm disease-pack:check` 在官方包算子实现变更未升版本时失败。
5. `pnpm-lock.yaml` 中 `quickjs-wasi@3.6.2` 仅有一份；服务端生产构建外置 `quickjs-wasi` 并携带 `dist/quickjs.wasm`，`pnpm verify:prod-artifacts` 在无源码树隔离目录中加载生产沙箱并执行夹具算子通过。

## Risks

- 中断回调计数预算（默认 100 ticks，约 100 万条字节码指令）基于 `quickjs-wasi@3.6.2` 实测设定；后续 W5-2b/W5-11b 落地真实复杂算子（如多结节两两匹配）时需持续观测实际 tick 消耗，必要时再作为显式架构调整评估预算值。
- 本阶段仅落定进程内锁与官方包仓库 CI 锁，跨已安装第三方包版本的持久化锁校验与按版本缓存淘汰生命周期将在 W5-3 与 W5-6 随版本登记表补齐；医院对安全阈值参数的收紧层将在 W5-5 接入。
- 本票未修改 `scorableFactSchema` 的 `recordStatus` 枚举，但在宿主过滤逻辑中采用排除 `entered-in-error` 的写法，以保证与并行切片 W4-2（加入 `corrected`）换基合并时无缝兼容。
