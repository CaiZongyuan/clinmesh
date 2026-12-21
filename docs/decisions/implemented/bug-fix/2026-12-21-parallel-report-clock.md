# Agent Note: 自动交接报告快进按开立时刻并行等待

Status: implemented

## Problem

自动交接模式下，`case-simulation` 注入诊断模块的 `SimulationReportClock.complete` 原本按“当前虚拟时间 + 回报时长”推进虚拟时钟，并将项目名义时长写入 `coronary_time_advance`。同一次开单的多项检查检验依次完成报告时，回报时长被串行累加。一次演练中同时开出心电图（15 分钟）与 4 项检验（各 180 分钟）后，时钟被推进 12 小时 15 分，从上海时间当天中午跨至次日零点以后，导致按当前业务日筛选的挂号“今日挂号记录”和分诊“已分诊”列表看不到本次演练记录。

## Decision

- `SimulationReportClock.complete` 新增必填参数 `authoredOn`，检验、功能检查、影像、病理四个报告完成调用点统一从已读取的 `ServiceRequest.authoredOn` 传入申请开立时刻。
- `case-simulation` 按 `targetMs = Date.parse(authoredOn) + minutes * 60_000` 计算该项目的应回报时刻，仅在 `authoredOn` 满足带偏移 ISO-8601 格式、`minutes` 为有限正数、属于自动交接且 `targetMs` 严格晚于当前虚拟时间时推进时钟；推进期间若墙钟推进已跨过目标时刻导致 `CLOCK_BACKWARD_ADVANCE` 或 `advanced.changed` 为 `false`，则不推进、不写快进记录，保持时钟单调不回退。
- 实际推进时写入 `coronary_time_advance.minutes` 的值为实际推进毫秒数向上取整的分钟数（`Math.ceil((Date.parse(advanced.virtualTime) - currentMs) / 60_000)`），与 `clock-calibration.ts` 保持同一取整口径，满足表约束 `minutes > 0` 与 `history` 的正整数 schema，避免亚分钟推进被四舍五入为 `0`。

## Alternatives considered

- **按“挂号/分诊列表取消业务日筛选”规避跨日**：挂号台与分诊台按当前上海业务日筛选本身符合医院业务语义，真正跨日的项目（如 3 天切片会诊）仍应归属前一日；掩盖筛选会误伤真实跨日语义，也无法消除时间线上的虚高等待时长。
- **按“当前虚拟时间 + 差值”或合并批次估算**：需要额外维护批处理开单状态机或改变单报告事务边界；以每份申请固有的 `ServiceRequest.authoredOn` 作为起点无需新增持久化字段，天然兼容逐项签发与批量签发，且报告到达顺序不影响最终停留时刻。
- **使用 `Math.round` 或 `Math.floor` 记录实际推进分钟数**：错峰开单（例如两项 180 分钟检验间隔数十秒开出）或墙钟略微前进时，实际推进量可能不足 30 秒，四舍五入或向下取整会产生 `0`，违反数据库 `CHECK (minutes > 0)` 与医生端 `timeAdvances` 的正整数合同。
- **仅在检验调用点传入 `authoredOn`**：检查、影像、病理与检验共用同一 `SimulationReportClock` 接口与推进语义，四处统一传入并设为必填可在编译期防止后续调用点回归为串行累加。

## Consequences

- 同一次开单的多项检查检验并行等待，虚拟时钟停在最晚一项的 `authoredOn + 回报时长`，不再被串行累加至次日；挂号台今日记录与分诊台已分诊队列在同一业务日内正常可见。
- 晚到但目标时刻不晚于当前虚拟时间的报告不推进时钟、不写快进记录；逐岗手动、报告更正与重复提交仍不快进。
- 真实墙钟持续走时下，若同一批申请先后相隔数秒开立，后完成项目的目标时刻可能仅比前一项晚数秒，仍会推进数秒并记为 `1` 分钟；总推进时长与最晚开立时刻加最长回报时长一致。
- 与既有沙盒时钟校准语义兼容，参见 [沙盒时钟和黄金案例活动轮次恢复](2026-12-19-sandbox-clock-and-run-recovery.md)。
