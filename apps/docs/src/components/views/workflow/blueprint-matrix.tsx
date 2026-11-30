import { Badge } from '@clinmesh/ui/components/badge'
import CheckCircle2Icon from 'kubai-icons-react/line/icons/circle-check'
import DatabaseIcon from 'kubai-icons-react/line/icons/database'
import FlagIcon from 'kubai-icons-react/line/icons/flag'
import MonitorIcon from 'kubai-icons-react/line/icons/monitor'
import ShieldAlertIcon from 'kubai-icons-react/line/icons/shield-alert'
import TerminalIcon from 'kubai-icons-react/line/icons/terminal'
import UserCheckIcon from 'kubai-icons-react/line/icons/user-check'
import type {
  BlueprintRoleFilterGroup,
  BlueprintStage,
} from '../../../../scripts/extractors/extract-workflow.ts'
import { getErrorBadgeVariant } from './blueprint-cards.tsx'

export function stageMatchesRoleFilter(
  stage: BlueprintStage,
  roleFilter: BlueprintRoleFilterGroup,
): boolean {
  if (roleFilter === 'all') return true
  const codes = stage.roles.map(r => r.roleCode)
  if (roleFilter === 'registrar') {
    return codes.includes('registrar') || codes.includes('administrator')
  }
  if (roleFilter === 'pharmacist') {
    return codes.includes('pharmacist') || codes.includes('lis-system')
  }
  return codes.includes(roleFilter)
}

export function BlueprintMatrixTable({
  stages,
  selectedStageId,
  roleFilter,
  focusColumnOnly,
  onSelectStage,
}: {
  readonly stages: readonly BlueprintStage[]
  readonly selectedStageId: string
  readonly roleFilter: BlueprintRoleFilterGroup
  readonly focusColumnOnly: boolean
  readonly onSelectStage: (stageId: string) => void
}): React.JSX.Element {
  const getCellClass = (stage: BlueprintStage, isHeader = false): string => {
    const isSelected = stage.id === selectedStageId
    const matchesRole = stageMatchesRoleFilter(stage, roleFilter)
    const isAfterClinicalBoundary = stage.index === 8
    return [
      'cursor-pointer overflow-hidden border-b border-r border-border p-2 align-top transition-all text-left',
      isAfterClinicalBoundary ? 'border-l-2 border-l-info/80' : '',
      isSelected
        ? isHeader
          ? 'bg-info/15 ring-2 ring-inset ring-info'
          : 'bg-info/8 ring-1 ring-inset ring-info/45'
        : isHeader
          ? 'bg-muted/40 hover:bg-muted/75'
          : 'bg-card hover:bg-muted/30',
      !matchesRole || (focusColumnOnly && !isSelected) ? 'opacity-35' : 'opacity-100',
    ].join(' ')
  }

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/35 px-3.5 py-2 text-[11px] text-muted-foreground">
        <span>点击任意阶段列头或单元格，高亮整条「前端 UI → 后端 Operation → 领域状态 → 门禁规则」垂直切面</span>
        <span className="inline-flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1 font-medium text-info">
            <CheckCircle2Icon aria-hidden="true" className="size-3.5" />
            第 7 列末端 = Encounter completed
          </span>
          <span aria-hidden="true">|</span>
          <span className="inline-flex items-center gap-1 font-medium text-success">
            <FlagIcon aria-hidden="true" className="size-3.5" />
            第 8 列末端 = Scenario Run completed
          </span>
        </span>
      </div>

      <div className="overflow-x-auto">
        <table
          aria-label="现场普通门诊 8 阶段 × 5 层服务蓝图矩阵"
          className="w-full min-w-[1140px] table-fixed border-collapse text-xs"
        >
          <thead>
            <tr>
              <th
                className="sticky left-0 z-20 w-[124px] border-r border-b border-border bg-muted/65 p-2 text-left text-[11px] font-semibold text-foreground backdrop-blur-xs"
                scope="col"
              >
                蓝图泳道 \ 阶段
              </th>
              {stages.map(stage => {
                const isSelected = stage.id === selectedStageId
                return (
                  <th
                    className={getCellClass(stage, true)}
                    key={stage.id}
                    scope="col"
                  >
                    <button
                      aria-label={`选择阶段 0${stage.index}：${stage.title}（${stage.shortSubtitle}）`}
                      aria-pressed={isSelected}
                      className="block w-full cursor-pointer text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => { onSelectStage(stage.id) }}
                      type="button"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1">
                        <span className="font-mono text-[10px] font-semibold text-muted-foreground">
                          0{stage.index}
                        </span>
                        {stage.milestone === 'encounter-completed' ? (
                          <Badge className="px-1.5 text-[10px]" variant="info">Encounter 完诊</Badge>
                        ) : stage.milestone === 'scenario-completed' ? (
                          <Badge className="px-1.5 text-[10px]" variant="success">Run 收敛</Badge>
                        ) : isSelected ? (
                          <Badge className="px-1.5 text-[10px]" variant="info">当前切面</Badge>
                        ) : null}
                      </div>
                      <div className="mt-1 text-xs font-semibold text-foreground">{stage.title}</div>
                      <div className="mt-0.5 text-[10.5px] font-normal leading-snug text-muted-foreground">
                        {stage.shortSubtitle}
                      </div>
                    </button>
                  </th>
                )
              })}
            </tr>
          </thead>

          <tbody>
            {/* Row 1: 岗位操作 */}
            <tr>
              <th
                className="sticky left-0 z-10 border-r border-b border-border bg-card p-3 text-left align-top"
                scope="row"
              >
                <div className="flex items-center gap-1.5 font-semibold text-foreground">
                  <UserCheckIcon aria-hidden="true" className="size-3.5 text-info" />
                  岗位操作
                </div>
                <div className="mt-1 text-[10px] font-normal text-muted-foreground">M5 岗位职责与执行者</div>
              </th>
              {stages.map(stage => (
                <td
                  className={getCellClass(stage)}
                  key={stage.id}
                  onClick={() => { onSelectStage(stage.id) }}
                >
                  <div className="mb-1.5 flex flex-wrap gap-1">
                    {stage.roles.map(role => (
                      <Badge key={role.id} variant="secondary">
                        {role.shortLabel}
                      </Badge>
                    ))}
                  </div>
                  <p className="text-[11px] leading-relaxed text-muted-foreground">{stage.roleSummary}</p>
                </td>
              ))}
            </tr>

            {/* Row 2: 工作台界面（MU） */}
            <tr>
              <th
                className="sticky left-0 z-10 border-r border-b border-border bg-card p-3 text-left align-top"
                scope="row"
              >
                <div className="flex items-center gap-1.5 font-semibold text-foreground">
                  <MonitorIcon aria-hidden="true" className="size-3.5 text-info" />
                  工作台界面（MU）
                </div>
                <div className="mt-1 text-[10px] font-normal text-muted-foreground">路由、控件与复用组件</div>
              </th>
              {stages.map(stage => (
                <td
                  className={getCellClass(stage)}
                  key={stage.id}
                  onClick={() => { onSelectStage(stage.id) }}
                >
                  <div className="font-mono text-[11px] font-medium text-info">{stage.uiSurfaceNote}</div>
                  <ul className="mt-1.5 space-y-1 text-[11px] text-muted-foreground">
                    {stage.uiControls.slice(0, 3).map(ctrl => (
                      <li className="truncate" key={ctrl} title={ctrl}>• {ctrl}</li>
                    ))}
                    {stage.uiControls.length > 3 ? (
                      <li className="text-[10px] text-info">+{stage.uiControls.length - 3} 项交互控件</li>
                    ) : null}
                  </ul>
                </td>
              ))}
            </tr>

            {/* Row 3: 背后 Operation */}
            <tr>
              <th
                className="sticky left-0 z-10 border-r border-b border-border bg-card p-3 text-left align-top"
                scope="row"
              >
                <div className="flex items-center gap-1.5 font-semibold text-foreground">
                  <TerminalIcon aria-hidden="true" className="size-3.5 text-info" />
                  背后 Operation
                </div>
                <div className="mt-1 text-[10px] font-normal text-muted-foreground">M2 Command / Query</div>
              </th>
              {stages.map(stage => {
                const ops = stage.actions.filter(action => action.operation !== undefined)
                return (
                  <td
                    className={getCellClass(stage)}
                    key={stage.id}
                    onClick={() => { onSelectStage(stage.id) }}
                  >
                    <div className="space-y-1">
                      {ops.slice(0, 3).map(action => {
                        const op = action.operation
                        if (op === undefined) return null
                        return (
                          <div className="rounded border border-border/80 bg-muted/35 px-1.5 py-1" key={action.id}>
                            <div className="truncate font-mono text-[10px] font-semibold text-foreground" title={op.id}>
                              {op.id}
                            </div>
                            <div className="mt-0.5 flex items-center gap-1 text-[9.5px] text-muted-foreground">
                              <span className="font-mono text-info">{op.http.method}</span>
                              <span>·</span>
                              <span>{op.requirements.expectedVersions ? 'CAS' : '只读'}</span>
                            </div>
                          </div>
                        )
                      })}
                      {ops.length > 3 ? (
                        <div className="text-[10px] font-medium text-info">
                          +{ops.length - 3} 个 Operation（点此切面查看）
                        </div>
                      ) : null}
                    </div>
                  </td>
                )
              })}
            </tr>

            {/* Row 4: 核心对象状态 */}
            <tr>
              <th
                className="sticky left-0 z-10 border-r border-b border-border bg-card p-3 text-left align-top"
                scope="row"
              >
                <div className="flex items-center gap-1.5 font-semibold text-foreground">
                  <DatabaseIcon aria-hidden="true" className="size-3.5 text-info" />
                  核心对象状态
                </div>
                <div className="mt-1 text-[10px] font-normal text-muted-foreground">M1 聚合与生命周期跃迁</div>
              </th>
              {stages.map(stage => (
                <td
                  className={getCellClass(stage)}
                  key={stage.id}
                  onClick={() => { onSelectStage(stage.id) }}
                >
                  <div className="space-y-1.5">
                    {stage.objectTransitions.map(tr => (
                      <div className="rounded bg-muted/40 px-1.5 py-1" key={`${tr.objectId}-${tr.label}`}>
                        <div className="font-mono text-[10px] font-semibold text-foreground">{tr.label}</div>
                        <div className="font-mono text-[10px] text-success">{tr.transition}</div>
                      </div>
                    ))}
                  </div>
                </td>
              ))}
            </tr>

            {/* Row 5: 拦截门禁与错误码 */}
            <tr>
              <th
                className="sticky left-0 z-10 border-r border-border bg-card p-3 text-left align-top"
                scope="row"
              >
                <div className="flex items-center gap-1.5 font-semibold text-foreground">
                  <ShieldAlertIcon aria-hidden="true" className="size-3.5 text-warning" />
                  拦截门禁与错误码
                </div>
                <div className="mt-1 text-[10px] font-normal text-muted-foreground">M3 阻断规则与受控异常</div>
              </th>
              {stages.map(stage => (
                <td
                  className={getCellClass(stage)}
                  key={stage.id}
                  onClick={() => { onSelectStage(stage.id) }}
                >
                  <div className="flex flex-col gap-1">
                    {stage.errorHighlights.slice(0, 4).map(err => (
                      <Badge
                        className="h-auto max-w-full justify-start px-1.5 py-0.5 text-left font-mono text-[10px] leading-tight whitespace-normal break-all"
                        key={err}
                        variant={getErrorBadgeVariant(err)}
                      >
                        {err}
                      </Badge>
                    ))}
                    {stage.errorHighlights.length > 4 ? (
                      <span className="text-[10px] font-medium text-info">
                        +{stage.errorHighlights.length - 4} 项错误码
                      </span>
                    ) : null}
                  </div>
                  {stage.rules.length > 0 ? (
                    <div className="mt-1.5 font-mono text-[10px] text-muted-foreground">
                      {stage.rules.length} 条 M3 门禁规则
                    </div>
                  ) : null}
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  )
}
