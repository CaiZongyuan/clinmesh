import type {
  UnconfiguredExamPolicy,
  VirtualPatientCaseTruth,
  VirtualPatientFollowUpMilestone,
  VirtualPatientStagedTruth,
  VirtualPatientTruthStage,
} from '@clinmesh/contracts/virtual-patient'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@clinmesh/ui/components/select'
import { Switch } from '@clinmesh/ui/components/switch'
import { ClockIcon, LockIcon, PlusIcon, SaveIcon, Trash2Icon } from 'lucide-react'
import { useState } from 'react'

function stageLabel(stage: string, zh: boolean): string {
  if (!zh) return stage
  if (stage === 'initial') return '初诊阶段 (initial)'
  if (stage === 'inpatient') return '住院阶段 (inpatient)'
  if (stage === 'repeat') return '复查阶段 (repeat)'
  if (stage === 'follow-up') return '随访阶段 (follow-up)'
  return stage
}

function isTruthStage(value: string): value is VirtualPatientTruthStage {
  return value === 'initial' || value === 'inpatient' || value === 'repeat' || value === 'follow-up'
}

function isExamPolicy(value: string): value is UnconfiguredExamPolicy {
  return value === 'fail-closed' || value === 'adult-reference-baseline'
}

export function VirtualPatientTruthEditor({
  caseTruth,
  dirty,
  followUpMilestones,
  hasTruthAccess,
  isAdmin,
  onCaseTruthChange,
  onFollowUpChange,
  onPolicyChange,
  onSave,
  onTruthOpenChange,
  saving,
  truthOpen,
  unconfiguredExamPolicy,
  zh,
}: {
  readonly caseTruth: VirtualPatientCaseTruth | undefined
  readonly dirty: boolean
  readonly followUpMilestones: readonly VirtualPatientFollowUpMilestone[]
  readonly hasTruthAccess: boolean
  readonly isAdmin: boolean
  readonly saving: boolean
  readonly truthOpen: boolean
  readonly unconfiguredExamPolicy: UnconfiguredExamPolicy
  readonly zh: boolean
  readonly onTruthOpenChange: (open: boolean) => void
  readonly onPolicyChange: (next: UnconfiguredExamPolicy) => void
  readonly onCaseTruthChange: (next: VirtualPatientCaseTruth) => void
  readonly onFollowUpChange: (next: VirtualPatientFollowUpMilestone[]) => void
  readonly onSave: () => void
}): React.JSX.Element {
  const [selectedStageIndex, setSelectedStageIndex] = useState(0)
  const [newDiagCode, setNewDiagCode] = useState('')
  const [newDiagDisplay, setNewDiagDisplay] = useState('')
  const [newLabCode, setNewLabCode] = useState('')
  const [newLabDisplay, setNewLabDisplay] = useState('')
  const [newLabValue, setNewLabValue] = useState('')
  const [newLabUnit, setNewLabUnit] = useState('')
  const [newExamCode, setNewExamCode] = useState('ecg-12-lead')
  const [newExamSummary, setNewExamSummary] = useState('')
  const [newExamConclusion, setNewExamConclusion] = useState('')
  const [newExamAbnormal, setNewExamAbnormal] = useState(true)
  const [newActionText, setNewActionText] = useState('')
  const [newMsHours, setNewMsHours] = useState('24')
  const [newMsStage, setNewMsStage] = useState<VirtualPatientTruthStage>('repeat')
  const [newMsSummary, setNewMsSummary] = useState('')

  const updateStage = (
    stageIdx: number,
    updater: (stage: VirtualPatientStagedTruth) => VirtualPatientStagedTruth,
  ) => {
    if (caseTruth === undefined) return
    onCaseTruthChange({
      stages: caseTruth.stages.map((stage, idx) => (idx === stageIdx ? updater(stage) : stage)),
    })
  }

  const activeIdx = caseTruth !== undefined && selectedStageIndex < caseTruth.stages.length
    ? selectedStageIndex
    : 0

  return (
    <div className="grid gap-4" data-agent-hidden="">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card p-3">
        <div className="flex items-center gap-2 text-sm font-medium">
          <LockIcon className="size-4 text-muted-foreground" />
          {zh ? '未预置检查执行策略' : 'Unconfigured Exam Policy'}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={unconfiguredExamPolicy === 'fail-closed' ? 'warning' : 'info'}>
            {unconfiguredExamPolicy === 'fail-closed'
              ? (zh ? '默认阻断 INVESTIGATION_UNSUPPORTED · 零临场编造' : 'Fail-closed INVESTIGATION_UNSUPPORTED · Zero LLM fabrication')
              : (zh ? '成人参考基线 (adult-reference-baseline)' : 'Adult Reference Baseline')}
          </Badge>
          {isAdmin && hasTruthAccess ? (
            <Select
              onValueChange={(value) => {
                if (value !== null && isExamPolicy(value)) onPolicyChange(value)
              }}
              value={unconfiguredExamPolicy}
            >
              <SelectTrigger aria-label={zh ? '切换未预置检查策略' : 'Switch unconfigured exam policy'} className="w-56" size="sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="fail-closed">{zh ? 'fail-closed（阻断未预置检查）' : 'fail-closed'}</SelectItem>
                <SelectItem value="adult-reference-baseline">{zh ? 'adult-reference-baseline（成人基线）' : 'adult-reference-baseline'}</SelectItem>
              </SelectContent>
            </Select>
          ) : null}
        </div>
      </div>

      {!isAdmin || !hasTruthAccess || caseTruth === undefined ? (
        <Alert>
          <LockIcon />
          <AlertTitle>{zh ? '私有 Case Truth 已锁定' : 'Private Case Truth Locked'}</AlertTitle>
          <AlertDescription className="text-xs">
            {zh
              ? '仅系统管理员可见；服务端已为当前非管理员会话硬剥离全部 Case Truth 内容。'
              : 'Administrator only. Case Truth has been stripped server-side for non-administrator roles.'}
          </AlertDescription>
        </Alert>
      ) : (
        <details
          className="rounded-lg border bg-card p-4"
          data-agent-hidden=""
          onToggle={(event) => {
            if (event.target === event.currentTarget) {
              onTruthOpenChange(event.currentTarget.open)
            }
          }}
          open={truthOpen}
        >
          <summary className="cursor-pointer text-sm font-semibold">
            {zh ? '展开管理员私有 Case Truth（点击解锁核对）' : 'Expand Administrator Private Case Truth'}
          </summary>

          {truthOpen ? (
            <div className="mt-4 grid gap-4">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/20 px-3 py-2">
                <span className="text-xs text-muted-foreground">
                  {dirty
                    ? (zh ? '私有 Case Truth 或策略存在未保存修改' : 'Unsaved Case Truth changes')
                    : (zh ? '可维护各阶段隐藏诊断、确认检验、ECG/TTE 辅助检查真值、期望动作与随访里程碑。' : 'Edit staged hidden diagnoses, confirmed labs, exam findings, actions, and follow-ups.')}
                </span>
                <Button
                  disabled={saving || !dirty}
                  onClick={onSave}
                  size="sm"
                  type="button"
                >
                  <SaveIcon data-icon="inline-start" />
                  {saving ? (zh ? '保存中...' : 'Saving...') : (zh ? '保存私有 Case Truth' : 'Save Case Truth')}
                </Button>
              </div>

              {caseTruth.stages.map((stage, stageIdx) => (
                <section className="grid gap-3 rounded-md border bg-muted/20 p-3" key={`${stage.stage}-${stageIdx}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h5 className="text-sm font-semibold">{stageLabel(stage.stage, zh)}</h5>
                    <div className="flex items-center gap-2">
                      <Badge variant="outline">
                        {stage.hiddenDiagnoses.length} {zh ? '项隐藏诊断' : 'hidden diagnoses'}
                      </Badge>
                      {caseTruth.stages.length > 1 ? (
                        <Button
                          onClick={() => setSelectedStageIndex(stageIdx)}
                          size="xs"
                          type="button"
                          variant={activeIdx === stageIdx ? 'secondary' : 'ghost'}
                        >
                          {zh ? '编辑此阶段' : 'Edit stage'}
                        </Button>
                      ) : null}
                    </div>
                  </div>

                  {/* Hidden Diagnoses */}
                  <div className="grid gap-1.5">
                    <p className="text-xs font-medium text-muted-foreground">{zh ? '隐藏诊断真值' : 'Hidden Diagnoses'}</p>
                    <ul className="grid gap-1 text-sm">
                      {stage.hiddenDiagnoses.map((diag, idx) => (
                        <li className="flex items-center justify-between gap-2" key={`${stage.stage}-${diag.code}-${idx}`}>
                          <span>
                            <strong>{diag.localizedDisplay ?? diag.display}</strong>
                            <span className="ml-2 font-mono text-xs text-muted-foreground">{diag.code}</span>
                          </span>
                          <Button
                            aria-label={`${zh ? '移除隐藏诊断' : 'Remove hidden diagnosis'} ${diag.code}`}
                            onClick={() => updateStage(stageIdx, current => ({
                              ...current,
                              hiddenDiagnoses: current.hiddenDiagnoses.filter((_, i) => i !== idx),
                            }))}
                            size="icon-sm"
                            type="button"
                            variant="ghost"
                          >
                            <Trash2Icon className="size-3.5" />
                          </Button>
                        </li>
                      ))}
                    </ul>
                    {stageIdx === activeIdx ? (
                      <div className="grid gap-2 sm:grid-cols-[120px_minmax(0,1fr)_auto]">
                        <Input
                          aria-label={zh ? '新增隐藏诊断编码' : 'New hidden diagnosis code'}
                          onChange={event => setNewDiagCode(event.target.value)}
                          placeholder="ICD-10"
                          value={newDiagCode}
                        />
                        <Input
                          aria-label={zh ? '新增隐藏诊断名称' : 'New hidden diagnosis display'}
                          onChange={event => setNewDiagDisplay(event.target.value)}
                          placeholder={zh ? '隐藏诊断中文/英文名称' : 'Hidden diagnosis label'}
                          value={newDiagDisplay}
                        />
                        <Button
                          disabled={newDiagCode.trim().length === 0 || newDiagDisplay.trim().length === 0}
                          onClick={() => {
                            const code = newDiagCode.trim()
                            const display = newDiagDisplay.trim()
                            updateStage(stageIdx, current => ({
                              ...current,
                              hiddenDiagnoses: [
                                ...current.hiddenDiagnoses,
                                { code, system: 'http://hl7.org/fhir/sid/icd-10', display, localizedDisplay: display },
                              ],
                            }))
                            setNewDiagCode('')
                            setNewDiagDisplay('')
                          }}
                          size="sm"
                          type="button"
                          variant="outline"
                        >
                          <PlusIcon data-icon="inline-start" />
                          {zh ? '添加隐藏诊断' : 'Add'}
                        </Button>
                      </div>
                    ) : null}
                  </div>

                  {/* Confirmed Labs */}
                  <div className="grid gap-1.5 border-t pt-2">
                    <p className="text-xs font-medium text-muted-foreground">{zh ? '预置确认检验真值' : 'Confirmed Labs'}</p>
                    <ul className="flex flex-wrap gap-2 text-xs">
                      {stage.confirmedLabs.map((lab, idx) => (
                        <li className="flex items-center gap-1 rounded border bg-card px-2 py-1 font-mono" key={`${stage.stage}-${lab.id}-${idx}`}>
                          <span>{lab.localizedDisplay ?? lab.display}: {lab.value} {lab.unit}</span>
                          <Button
                            aria-label={`${zh ? '移除确认检验' : 'Remove confirmed lab'} ${lab.code}`}
                            onClick={() => updateStage(stageIdx, current => ({
                              ...current,
                              confirmedLabs: current.confirmedLabs.filter((_, i) => i !== idx),
                            }))}
                            size="icon-sm"
                            type="button"
                            variant="ghost"
                          >
                            <Trash2Icon className="size-3" />
                          </Button>
                        </li>
                      ))}
                    </ul>
                    {stageIdx === activeIdx ? (
                      <div className="grid gap-2 sm:grid-cols-[100px_minmax(0,1fr)_80px_80px_auto]">
                        <Input
                          aria-label={zh ? '确认检验编码' : 'Confirmed lab code'}
                          onChange={event => setNewLabCode(event.target.value)}
                          placeholder="LOINC"
                          value={newLabCode}
                        />
                        <Input
                          aria-label={zh ? '确认检验名称' : 'Confirmed lab display'}
                          onChange={event => setNewLabDisplay(event.target.value)}
                          placeholder={zh ? '检验名称' : 'Lab display'}
                          value={newLabDisplay}
                        />
                        <Input
                          aria-label={zh ? '确认检验值' : 'Confirmed lab value'}
                          onChange={event => setNewLabValue(event.target.value)}
                          placeholder={zh ? '数值' : 'Value'}
                          value={newLabValue}
                        />
                        <Input
                          aria-label={zh ? '确认检验单位' : 'Confirmed lab unit'}
                          onChange={event => setNewLabUnit(event.target.value)}
                          placeholder="unit"
                          value={newLabUnit}
                        />
                        <Button
                          disabled={
                            newLabCode.trim().length === 0
                            || newLabDisplay.trim().length === 0
                            || newLabValue.trim().length === 0
                            || newLabUnit.trim().length === 0
                          }
                          onClick={() => {
                            const numeric = Number(newLabValue.trim())
                            const value: number | string = Number.isFinite(numeric) ? numeric : newLabValue.trim()
                            updateStage(stageIdx, current => ({
                              ...current,
                              confirmedLabs: [
                                ...current.confirmedLabs,
                                {
                                  id: `truth-lab-${Date.now().toString(36)}`,
                                  code: newLabCode.trim(),
                                  system: 'http://loinc.org',
                                  display: newLabDisplay.trim(),
                                  localizedDisplay: newLabDisplay.trim(),
                                  value,
                                  unit: newLabUnit.trim(),
                                  stage: current.stage,
                                  visibleInHistory: false,
                                  derivation: 'simulated',
                                },
                              ],
                            }))
                            setNewLabCode('')
                            setNewLabDisplay('')
                            setNewLabValue('')
                            setNewLabUnit('')
                          }}
                          size="sm"
                          type="button"
                          variant="outline"
                        >
                          <PlusIcon data-icon="inline-start" />
                          {zh ? '添加真值检验' : 'Add Lab'}
                        </Button>
                      </div>
                    ) : null}
                  </div>

                  {/* Exam Findings */}
                  <div className="grid gap-1.5 border-t pt-2">
                    <p className="text-xs font-medium text-muted-foreground">{zh ? '辅助检查真值结论（ECG / TTE）' : 'Exam Findings'}</p>
                    <ul className="grid gap-1 text-xs">
                      {stage.examFindings.map((exam, idx) => (
                        <li className="flex items-center justify-between gap-2" key={`${stage.stage}-${exam.examCode}-${idx}`}>
                          <span>
                            <strong>{exam.summary}</strong>（{exam.examCode}）：{exam.conclusion}
                          </span>
                          <Button
                            aria-label={`${zh ? '移除辅助检查' : 'Remove exam finding'} ${exam.examCode}`}
                            onClick={() => updateStage(stageIdx, current => ({
                              ...current,
                              examFindings: current.examFindings.filter((_, i) => i !== idx),
                            }))}
                            size="icon-sm"
                            type="button"
                            variant="ghost"
                          >
                            <Trash2Icon className="size-3.5" />
                          </Button>
                        </li>
                      ))}
                    </ul>
                    {stageIdx === activeIdx ? (
                      <div className="grid gap-2 sm:grid-cols-2">
                        <Input
                          aria-label={zh ? '辅助检查编码' : 'Exam finding code'}
                          onChange={event => setNewExamCode(event.target.value)}
                          placeholder="ecg-12-lead / tte-echo"
                          value={newExamCode}
                        />
                        <Input
                          aria-label={zh ? '辅助检查项目名' : 'Exam finding summary'}
                          onChange={event => setNewExamSummary(event.target.value)}
                          placeholder={zh ? '检查名称（如 经胸超声心动图）' : 'Exam title'}
                          value={newExamSummary}
                        />
                        <Input
                          aria-label={zh ? '辅助检查真值结论' : 'Exam finding conclusion'}
                          onChange={event => setNewExamConclusion(event.target.value)}
                          placeholder={zh ? '检查结论（如 LVEF 45%，前壁节段运动减低）' : 'Exam conclusion'}
                          value={newExamConclusion}
                        />
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 text-xs">
                            <Switch
                              aria-label={zh ? '标记异常检查' : 'Mark exam abnormal'}
                              checked={newExamAbnormal}
                              onCheckedChange={setNewExamAbnormal}
                            />
                            <span>{zh ? '阳性异常' : 'Abnormal'}</span>
                          </div>
                          <Button
                            disabled={
                              newExamCode.trim().length === 0
                              || newExamSummary.trim().length === 0
                              || newExamConclusion.trim().length === 0
                            }
                            onClick={() => {
                              updateStage(stageIdx, current => ({
                                ...current,
                                examFindings: [
                                  ...current.examFindings,
                                  {
                                    examCode: newExamCode.trim(),
                                    summary: newExamSummary.trim(),
                                    conclusion: newExamConclusion.trim(),
                                    abnormal: newExamAbnormal,
                                  },
                                ],
                              }))
                              setNewExamSummary('')
                              setNewExamConclusion('')
                            }}
                            size="sm"
                            type="button"
                            variant="outline"
                          >
                            <PlusIcon data-icon="inline-start" />
                            {zh ? '添加检查真值' : 'Add Exam'}
                          </Button>
                        </div>
                      </div>
                    ) : null}
                  </div>

                  {/* Expected Clinical Actions */}
                  <div className="grid gap-1.5 border-t pt-2">
                    <p className="text-xs font-medium text-muted-foreground">{zh ? '期望临床诊疗动作' : 'Expected Clinical Actions'}</p>
                    <ul className="grid gap-1 text-xs">
                      {stage.expectedClinicalActions.map((action, idx) => (
                        <li className="flex items-center justify-between gap-2" key={`${action}-${idx}`}>
                          <span>• {action}</span>
                          <Button
                            aria-label={`${zh ? '移除期望动作' : 'Remove action'} ${idx + 1}`}
                            onClick={() => updateStage(stageIdx, current => ({
                              ...current,
                              expectedClinicalActions: current.expectedClinicalActions.filter((_, i) => i !== idx),
                            }))}
                            size="icon-sm"
                            type="button"
                            variant="ghost"
                          >
                            <Trash2Icon className="size-3.5" />
                          </Button>
                        </li>
                      ))}
                    </ul>
                    {stageIdx === activeIdx ? (
                      <div className="flex gap-2">
                        <Input
                          aria-label={zh ? '新增期望诊疗动作' : 'New expected clinical action'}
                          onChange={event => setNewActionText(event.target.value)}
                          placeholder={zh ? '输入期望医生完成的关键诊疗步骤' : 'Expected action'}
                          value={newActionText}
                        />
                        <Button
                          disabled={newActionText.trim().length === 0}
                          onClick={() => {
                            const text = newActionText.trim()
                            updateStage(stageIdx, current => ({
                              ...current,
                              expectedClinicalActions: [...current.expectedClinicalActions, text],
                            }))
                            setNewActionText('')
                          }}
                          size="sm"
                          type="button"
                          variant="outline"
                        >
                          <PlusIcon data-icon="inline-start" />
                          {zh ? '添加动作' : 'Add'}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                </section>
              ))}

              {/* Follow-up Milestones */}
              <section className="grid gap-2 border-t pt-3">
                <h5 className="flex items-center gap-1.5 text-sm font-semibold">
                  <ClockIcon className="size-4 text-muted-foreground" />
                  {zh ? 'Virtual Clock 随访里程碑' : 'Virtual Clock Follow-up Milestones'}
                </h5>
                <ul className="grid gap-1.5 text-xs">
                  {followUpMilestones.map((ms, idx) => (
                    <li className="flex items-center justify-between gap-2" key={`${ms.stage}-${ms.offsetHours}-${idx}`}>
                      <span className="flex items-center gap-2">
                        <Badge variant="outline">+{ms.offsetHours}h · {ms.stage}</Badge>
                        <span>{ms.summary}</span>
                      </span>
                      <Button
                        aria-label={`${zh ? '移除随访里程碑' : 'Remove milestone'} ${idx + 1}`}
                        onClick={() => onFollowUpChange(followUpMilestones.filter((_, i) => i !== idx))}
                        size="icon-sm"
                        type="button"
                        variant="ghost"
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    </li>
                  ))}
                </ul>
                <div className="grid gap-2 sm:grid-cols-[90px_140px_minmax(0,1fr)_auto]">
                  <Input
                    aria-label={zh ? '随访偏移小时' : 'Milestone offset hours'}
                    onChange={event => setNewMsHours(event.target.value)}
                    placeholder="24"
                    value={newMsHours}
                  />
                  <Select
                    onValueChange={(value) => {
                      if (value !== null && isTruthStage(value)) setNewMsStage(value)
                    }}
                    value={newMsStage}
                  >
                    <SelectTrigger aria-label={zh ? '随访阶段' : 'Milestone stage'} className="w-full" size="sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="initial">initial</SelectItem>
                      <SelectItem value="inpatient">inpatient</SelectItem>
                      <SelectItem value="repeat">repeat</SelectItem>
                      <SelectItem value="follow-up">follow-up</SelectItem>
                    </SelectContent>
                  </Select>
                  <Input
                    aria-label={zh ? '随访里程碑摘要' : 'Milestone summary'}
                    onChange={event => setNewMsSummary(event.target.value)}
                    placeholder={zh ? '随访观察内容与复查目标' : 'Milestone summary'}
                    value={newMsSummary}
                  />
                  <Button
                    disabled={
                      newMsSummary.trim().length === 0
                      || !Number.isInteger(Number(newMsHours))
                      || Number(newMsHours) < 0
                    }
                    onClick={() => {
                      onFollowUpChange([
                        ...followUpMilestones,
                        {
                          offsetHours: Number(newMsHours),
                          stage: newMsStage,
                          summary: newMsSummary.trim(),
                        },
                      ])
                      setNewMsSummary('')
                    }}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    <PlusIcon data-icon="inline-start" />
                    {zh ? '添加里程碑' : 'Add Milestone'}
                  </Button>
                </div>
              </section>
            </div>
          ) : null}
        </details>
      )}
    </div>
  )
}
