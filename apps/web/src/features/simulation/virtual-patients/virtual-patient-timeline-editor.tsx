import type {
  VirtualPatientBackbone,
  VirtualPatientDiagnosisItem,
  VirtualPatientItemDerivation,
  VirtualPatientLabItem,
  VirtualPatientMedicationItem,
  VirtualPatientProcedureItem,
} from '@clinmesh/contracts/virtual-patient'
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
import { PlusIcon, SaveIcon, Trash2Icon } from 'lucide-react'
import { useState } from 'react'

function DerivationBadge({
  derivation,
  zh,
}: {
  readonly derivation: VirtualPatientItemDerivation
  readonly zh: boolean
}): React.JSX.Element {
  if (derivation === 'observed') {
    return (
      <Badge variant="info">
        {zh ? '真实观测骨架 (observed)' : 'Observed backbone'}
      </Badge>
    )
  }
  if (derivation === 'simulated') {
    return (
      <Badge variant="warning">
        {zh ? '模拟补全 (simulated)' : 'Simulated completion'}
      </Badge>
    )
  }
  return (
    <Badge variant="secondary">
      {zh ? '派生计算 (derived)' : 'Derived'}
    </Badge>
  )
}

function isDerivation(value: string): value is VirtualPatientItemDerivation {
  return value === 'observed' || value === 'simulated' || value === 'derived'
}

function DerivationSelect({
  ariaLabel,
  onChange,
  value,
  zh,
}: {
  readonly ariaLabel: string
  readonly value: VirtualPatientItemDerivation
  readonly onChange: (next: VirtualPatientItemDerivation) => void
  readonly zh: boolean
}): React.JSX.Element {
  return (
    <Select
      onValueChange={(next) => {
        if (next !== null && isDerivation(next)) onChange(next)
      }}
      value={value}
    >
      <SelectTrigger aria-label={ariaLabel} className="w-32" size="sm">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="observed">{zh ? 'observed 真实' : 'observed'}</SelectItem>
        <SelectItem value="simulated">{zh ? 'simulated 模拟' : 'simulated'}</SelectItem>
        <SelectItem value="derived">{zh ? 'derived 派生' : 'derived'}</SelectItem>
      </SelectContent>
    </Select>
  )
}

export function VirtualPatientTimelineEditor({
  backbone,
  dirty,
  isAdmin,
  onChange,
  onSave,
  saving,
  zh,
}: {
  readonly backbone: VirtualPatientBackbone
  readonly dirty: boolean
  readonly isAdmin: boolean
  readonly saving: boolean
  readonly zh: boolean
  readonly onChange: (next: VirtualPatientBackbone) => void
  readonly onSave: () => void
}): React.JSX.Element {
  const [newDiagCode, setNewDiagCode] = useState('')
  const [newDiagDisplay, setNewDiagDisplay] = useState('')
  const [newDiagVisible, setNewDiagVisible] = useState(false)
  const [newDiagDerivation, setNewDiagDerivation] = useState<VirtualPatientItemDerivation>('simulated')

  const [newLabCode, setNewLabCode] = useState('')
  const [newLabDisplay, setNewLabDisplay] = useState('')
  const [newLabValue, setNewLabValue] = useState('')
  const [newLabUnit, setNewLabUnit] = useState('')
  const [newLabVisible, setNewLabVisible] = useState(false)
  const [newLabDerivation, setNewLabDerivation] = useState<VirtualPatientItemDerivation>('simulated')

  const [newMedCode, setNewMedCode] = useState('')
  const [newMedDisplay, setNewMedDisplay] = useState('')
  const [newMedDosage, setNewMedDosage] = useState('')
  const [newMedDerivation, setNewMedDerivation] = useState<VirtualPatientItemDerivation>('simulated')

  const [newProcCode, setNewProcCode] = useState('')
  const [newProcDisplay, setNewProcDisplay] = useState('')
  const [newProcDate, setNewProcDate] = useState('2025-10-20')
  const [newProcDerivation, setNewProcDerivation] = useState<VirtualPatientItemDerivation>('simulated')

  const addDiagnosis = () => {
    const code = newDiagCode.trim()
    const display = newDiagDisplay.trim()
    if (code.length === 0 || display.length === 0) return
    const nextItem: VirtualPatientDiagnosisItem = {
      id: `diag-${Date.now().toString(36)}`,
      code,
      system: 'http://hl7.org/fhir/sid/icd-10',
      display,
      localizedDisplay: display,
      status: newDiagVisible ? 'history' : 'active',
      isPrimary: backbone.diagnoses.length === 0,
      visibleInHistory: newDiagVisible,
      derivation: newDiagDerivation,
    }
    onChange({ ...backbone, diagnoses: [...backbone.diagnoses, nextItem] })
    setNewDiagCode('')
    setNewDiagDisplay('')
  }

  const addLab = () => {
    const code = newLabCode.trim()
    const display = newLabDisplay.trim()
    const rawVal = newLabValue.trim()
    const unit = newLabUnit.trim()
    if (code.length === 0 || display.length === 0 || rawVal.length === 0 || unit.length === 0) return
    const numeric = Number(rawVal)
    const value: number | string = Number.isFinite(numeric) ? numeric : rawVal
    const nextItem: VirtualPatientLabItem = {
      id: `lab-${Date.now().toString(36)}`,
      code,
      system: 'http://loinc.org',
      display,
      localizedDisplay: display,
      value,
      unit,
      stage: 'initial',
      visibleInHistory: newLabVisible,
      derivation: newLabDerivation,
    }
    onChange({ ...backbone, labs: [...backbone.labs, nextItem] })
    setNewLabCode('')
    setNewLabDisplay('')
    setNewLabValue('')
    setNewLabUnit('')
  }

  const addMedication = () => {
    const display = newMedDisplay.trim()
    if (display.length === 0) return
    const code = newMedCode.trim() || `drug-${Date.now().toString(36)}`
    const dosage = newMedDosage.trim()
    const nextItem: VirtualPatientMedicationItem = {
      id: `med-${Date.now().toString(36)}`,
      code,
      system: 'urn:clinmesh:reference:drug-concept',
      display,
      localizedDisplay: display,
      ...(dosage.length > 0 ? { dosage } : {}),
      active: true,
      derivation: newMedDerivation,
    }
    onChange({ ...backbone, medications: [...backbone.medications, nextItem] })
    setNewMedCode('')
    setNewMedDisplay('')
    setNewMedDosage('')
  }

  const addProcedure = () => {
    const display = newProcDisplay.trim()
    if (display.length === 0) return
    const code = newProcCode.trim() || `proc-${Date.now().toString(36)}`
    const performedAt = newProcDate.trim()
    const nextItem: VirtualPatientProcedureItem = {
      id: `proc-${Date.now().toString(36)}`,
      code,
      system: 'http://snomed.info/sct',
      display,
      localizedDisplay: display,
      ...(performedAt.length > 0 ? { performedAt } : {}),
      derivation: newProcDerivation,
    }
    onChange({ ...backbone, procedures: [...backbone.procedures, nextItem] })
    setNewProcCode('')
    setNewProcDisplay('')
  }

  return (
    <div className="grid gap-4">
      {isAdmin ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/20 px-4 py-2.5">
          <span className="text-xs text-muted-foreground">
            {dirty
              ? (zh ? '结构化临床时间轴存在未保存更改' : 'Unsaved timeline changes')
              : (zh ? '可增删诊断、检验、用药与操作，并切换 observed/simulated/derived 与既往可见性。' : 'Edit diagnoses, labs, medications, procedures, derivation and history visibility.')}
          </span>
          <Button
            disabled={saving || !dirty}
            onClick={onSave}
            size="sm"
            type="button"
          >
            <SaveIcon data-icon="inline-start" />
            {saving ? (zh ? '保存中...' : 'Saving...') : (zh ? '保存临床时间轴' : 'Save Clinical Timeline')}
          </Button>
        </div>
      ) : null}

      <section className="grid gap-2 rounded-lg border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-sm font-semibold">{zh ? '主诉与现病史' : 'Chief Complaint & HPI'}</h4>
          <span className="text-xs text-muted-foreground">
            {backbone.sourceDatasetId ?? backbone.origin}
            {backbone.sourceCaseId !== undefined ? ` / ${backbone.sourceCaseId}` : ''}
          </span>
        </div>
        <p className="text-sm font-medium">{backbone.chiefComplaint}</p>
        <p className="text-xs text-muted-foreground">{backbone.historyOfPresentIllness}</p>
      </section>

      {/* Diagnoses */}
      <section className="grid gap-3 rounded-lg border bg-card p-4">
        <h4 className="text-sm font-semibold">{zh ? '诊断列表' : 'Diagnoses'} ({backbone.diagnoses.length})</h4>
        {backbone.diagnoses.length === 0 ? (
          <p className="text-xs text-muted-foreground">{zh ? '暂无结构化诊断' : 'No diagnoses'}</p>
        ) : (
          <ul className="divide-y">
            {backbone.diagnoses.map(diag => (
              <li className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm" key={diag.id}>
                <div className="min-w-0">
                  <span className="font-medium">{diag.localizedDisplay ?? diag.display}</span>
                  {diag.localizedDisplay !== undefined && diag.localizedDisplay !== diag.display ? (
                    <span className="ml-2 text-xs text-muted-foreground">{diag.display}</span>
                  ) : null}
                  <span className="ml-2 font-mono text-xs text-muted-foreground">{diag.code}</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {isAdmin ? (
                    <>
                      <div className="flex items-center gap-1.5 text-xs">
                        <Switch
                          aria-label={`${zh ? '既往史可见' : 'Visible in history'}: ${diag.localizedDisplay ?? diag.display}`}
                          checked={diag.visibleInHistory}
                          onCheckedChange={checked => onChange({
                            ...backbone,
                            diagnoses: backbone.diagnoses.map(item => (
                              item.id === diag.id
                                ? { ...item, visibleInHistory: checked, status: checked ? 'history' : 'active' }
                                : item
                            )),
                          })}
                        />
                        <span className="text-muted-foreground">
                          {diag.visibleInHistory ? (zh ? '既往史' : 'History') : (zh ? '本次隐藏' : 'Index')}
                        </span>
                      </div>
                      <DerivationSelect
                        ariaLabel={`${zh ? '诊断来源标注' : 'Diagnosis derivation'}: ${diag.code}`}
                        onChange={next => onChange({
                          ...backbone,
                          diagnoses: backbone.diagnoses.map(item => (
                            item.id === diag.id ? { ...item, derivation: next } : item
                          )),
                        })}
                        value={diag.derivation}
                        zh={zh}
                      />
                      <DerivationBadge derivation={diag.derivation} zh={zh} />
                      <Button
                        aria-label={`${zh ? '删除诊断' : 'Remove diagnosis'} ${diag.code}`}
                        onClick={() => onChange({
                          ...backbone,
                          diagnoses: backbone.diagnoses.filter(item => item.id !== diag.id),
                        })}
                        size="icon-sm"
                        type="button"
                        variant="ghost"
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    </>
                  ) : (
                    <>
                      {diag.visibleInHistory ? (
                        <Badge variant="outline">{zh ? '既往已知史' : 'Prior history'}</Badge>
                      ) : (
                        <Badge variant="secondary">{zh ? '本次就诊诊断' : 'Index diagnosis'}</Badge>
                      )}
                      <DerivationBadge derivation={diag.derivation} zh={zh} />
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
        {isAdmin ? (
          <div className="grid gap-2 border-t pt-3 sm:grid-cols-[120px_minmax(0,1fr)_auto_auto_auto]">
            <Input
              aria-label={zh ? '新诊断编码' : 'New diagnosis code'}
              onChange={event => setNewDiagCode(event.target.value)}
              placeholder="ICD-10 (如 E11.9)"
              value={newDiagCode}
            />
            <Input
              aria-label={zh ? '新诊断名称' : 'New diagnosis display'}
              onChange={event => setNewDiagDisplay(event.target.value)}
              placeholder={zh ? '诊断名称（如 2型糖尿病）' : 'Diagnosis display'}
              value={newDiagDisplay}
            />
            <div className="flex items-center gap-1.5 text-xs">
              <Switch
                aria-label={zh ? '新诊断设为既往史可见' : 'New diagnosis visible in history'}
                checked={newDiagVisible}
                onCheckedChange={setNewDiagVisible}
              />
              <span>{zh ? '既往史' : 'History'}</span>
            </div>
            <DerivationSelect
              ariaLabel={zh ? '新诊断来源标注' : 'New diagnosis derivation'}
              onChange={setNewDiagDerivation}
              value={newDiagDerivation}
              zh={zh}
            />
            <Button
              disabled={newDiagCode.trim().length === 0 || newDiagDisplay.trim().length === 0}
              onClick={addDiagnosis}
              size="sm"
              type="button"
              variant="outline"
            >
              <PlusIcon data-icon="inline-start" />
              {zh ? '添加诊断' : 'Add Diagnosis'}
            </Button>
          </div>
        ) : null}
      </section>

      {/* Labs */}
      <section className="grid gap-3 rounded-lg border bg-card p-4">
        <h4 className="text-sm font-semibold">{zh ? '检验指标' : 'Laboratories'} ({backbone.labs.length})</h4>
        {backbone.labs.length === 0 ? (
          <p className="text-xs text-muted-foreground">{zh ? '暂无结构化检验' : 'No laboratory items'}</p>
        ) : (
          <ul className="divide-y">
            {backbone.labs.map(lab => (
              <li className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm" key={lab.id}>
                <div className="min-w-0">
                  <span className="font-medium">{lab.localizedDisplay ?? lab.display}</span>
                  <span className="ml-2 font-mono text-xs">
                    {lab.value} {lab.unit}
                  </span>
                  {lab.interpretation !== undefined ? (
                    <Badge className="ml-2" variant={lab.interpretation === 'N' ? 'outline' : 'destructive'}>
                      {lab.interpretation}
                    </Badge>
                  ) : null}
                  {lab.referenceRange !== undefined ? (
                    <span className="ml-2 text-xs text-muted-foreground">({lab.referenceRange.text})</span>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {isAdmin ? (
                    <>
                      <div className="flex items-center gap-1.5 text-xs">
                        <Switch
                          aria-label={`${zh ? '检验既往史可见' : 'Lab visible in history'}: ${lab.localizedDisplay ?? lab.display}`}
                          checked={lab.visibleInHistory === true}
                          onCheckedChange={checked => onChange({
                            ...backbone,
                            labs: backbone.labs.map(item => (
                              item.id === lab.id ? { ...item, visibleInHistory: checked } : item
                            )),
                          })}
                        />
                        <span className="text-muted-foreground">
                          {lab.visibleInHistory === true ? (zh ? '既往史' : 'History') : (zh ? '本次真值' : 'Index')}
                        </span>
                      </div>
                      <DerivationSelect
                        ariaLabel={`${zh ? '检验来源标注' : 'Lab derivation'}: ${lab.code}`}
                        onChange={next => onChange({
                          ...backbone,
                          labs: backbone.labs.map(item => (
                            item.id === lab.id ? { ...item, derivation: next } : item
                          )),
                        })}
                        value={lab.derivation}
                        zh={zh}
                      />
                      <DerivationBadge derivation={lab.derivation} zh={zh} />
                      <Button
                        aria-label={`${zh ? '删除检验' : 'Remove lab'} ${lab.code}`}
                        onClick={() => onChange({
                          ...backbone,
                          labs: backbone.labs.filter(item => item.id !== lab.id),
                        })}
                        size="icon-sm"
                        type="button"
                        variant="ghost"
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    </>
                  ) : (
                    <DerivationBadge derivation={lab.derivation} zh={zh} />
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
        {isAdmin ? (
          <div className="grid gap-2 border-t pt-3 sm:grid-cols-2 xl:grid-cols-[110px_minmax(0,1fr)_90px_90px_auto_auto_auto]">
            <Input
              aria-label={zh ? '新检验编码' : 'New lab code'}
              onChange={event => setNewLabCode(event.target.value)}
              placeholder="LOINC"
              value={newLabCode}
            />
            <Input
              aria-label={zh ? '新检验名称' : 'New lab display'}
              onChange={event => setNewLabDisplay(event.target.value)}
              placeholder={zh ? '项目名称（如 空腹血糖）' : 'Lab display'}
              value={newLabDisplay}
            />
            <Input
              aria-label={zh ? '新检验数值' : 'New lab value'}
              onChange={event => setNewLabValue(event.target.value)}
              placeholder={zh ? '数值' : 'Value'}
              value={newLabValue}
            />
            <Input
              aria-label={zh ? '新检验单位' : 'New lab unit'}
              onChange={event => setNewLabUnit(event.target.value)}
              placeholder="mmol/L"
              value={newLabUnit}
            />
            <div className="flex items-center gap-1.5 text-xs">
              <Switch
                aria-label={zh ? '新检验设为既往史可见' : 'New lab visible in history'}
                checked={newLabVisible}
                onCheckedChange={setNewLabVisible}
              />
              <span>{zh ? '既往史' : 'History'}</span>
            </div>
            <DerivationSelect
              ariaLabel={zh ? '新检验来源标注' : 'New lab derivation'}
              onChange={setNewLabDerivation}
              value={newLabDerivation}
              zh={zh}
            />
            <Button
              disabled={
                newLabCode.trim().length === 0
                || newLabDisplay.trim().length === 0
                || newLabValue.trim().length === 0
                || newLabUnit.trim().length === 0
              }
              onClick={addLab}
              size="sm"
              type="button"
              variant="outline"
            >
              <PlusIcon data-icon="inline-start" />
              {zh ? '添加检验' : 'Add Lab'}
            </Button>
          </div>
        ) : null}
      </section>

      <div className="grid gap-4 lg:grid-cols-2">
        {/* Past History */}
        <section className="grid gap-2 rounded-lg border bg-card p-4">
          <h4 className="text-sm font-semibold">{zh ? '既往病史时间轴' : 'Past History'} ({backbone.pastHistory.length})</h4>
          {backbone.pastHistory.length === 0 ? (
            <p className="text-xs text-muted-foreground">{zh ? '暂无既往史记录' : 'No past history'}</p>
          ) : (
            <ul className="divide-y">
              {backbone.pastHistory.map(item => (
                <li className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs" key={item.id}>
                  <div>
                    <span className="font-mono text-muted-foreground">{item.date.slice(0, 10)}</span>
                    <span className="ml-2 text-sm text-foreground">{item.summary}</span>
                  </div>
                  <DerivationBadge derivation={item.derivation} zh={zh} />
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* Medications & Procedures */}
        <section className="grid gap-3 rounded-lg border bg-card p-4">
          <h4 className="text-sm font-semibold">
            {zh ? '既往用药与操作' : 'Medications & Procedures'} ({backbone.medications.length + backbone.procedures.length})
          </h4>
          <ul className="divide-y">
            {backbone.medications.map(med => (
              <li className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs" key={med.id}>
                <div>
                  <span className="text-sm font-medium text-foreground">{med.localizedDisplay ?? med.display}</span>
                  {med.dosage !== undefined ? <span className="ml-2 text-muted-foreground">{med.dosage}</span> : null}
                </div>
                <div className="flex items-center gap-1.5">
                  {isAdmin ? (
                    <>
                      <DerivationSelect
                        ariaLabel={`${zh ? '用药来源标注' : 'Medication derivation'}: ${med.code}`}
                        onChange={next => onChange({
                          ...backbone,
                          medications: backbone.medications.map(item => (
                            item.id === med.id ? { ...item, derivation: next } : item
                          )),
                        })}
                        value={med.derivation}
                        zh={zh}
                      />
                      <Button
                        aria-label={`${zh ? '删除用药' : 'Remove medication'} ${med.code}`}
                        onClick={() => onChange({
                          ...backbone,
                          medications: backbone.medications.filter(item => item.id !== med.id),
                        })}
                        size="icon-sm"
                        type="button"
                        variant="ghost"
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    </>
                  ) : (
                    <DerivationBadge derivation={med.derivation} zh={zh} />
                  )}
                </div>
              </li>
            ))}
            {backbone.procedures.map(proc => (
              <li className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs" key={proc.id}>
                <div>
                  <span className="text-sm font-medium text-foreground">{proc.localizedDisplay ?? proc.display}</span>
                  {proc.performedAt !== undefined ? (
                    <span className="ml-2 font-mono text-muted-foreground">{proc.performedAt.slice(0, 10)}</span>
                  ) : null}
                </div>
                <div className="flex items-center gap-1.5">
                  {isAdmin ? (
                    <>
                      <DerivationSelect
                        ariaLabel={`${zh ? '操作来源标注' : 'Procedure derivation'}: ${proc.code}`}
                        onChange={next => onChange({
                          ...backbone,
                          procedures: backbone.procedures.map(item => (
                            item.id === proc.id ? { ...item, derivation: next } : item
                          )),
                        })}
                        value={proc.derivation}
                        zh={zh}
                      />
                      <Button
                        aria-label={`${zh ? '删除操作' : 'Remove procedure'} ${proc.code}`}
                        onClick={() => onChange({
                          ...backbone,
                          procedures: backbone.procedures.filter(item => item.id !== proc.id),
                        })}
                        size="icon-sm"
                        type="button"
                        variant="ghost"
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    </>
                  ) : (
                    <DerivationBadge derivation={proc.derivation} zh={zh} />
                  )}
                </div>
              </li>
            ))}
          </ul>

          {isAdmin ? (
            <div className="grid gap-3 border-t pt-3">
              <div className="grid gap-2 sm:grid-cols-2">
                <Input
                  aria-label={zh ? '新用药名称' : 'New medication display'}
                  onChange={event => setNewMedDisplay(event.target.value)}
                  placeholder={zh ? '用药名称（如 阿司匹林）' : 'Medication name'}
                  value={newMedDisplay}
                />
                <Input
                  aria-label={zh ? '新用药剂量' : 'New medication dosage'}
                  onChange={event => setNewMedDosage(event.target.value)}
                  placeholder={zh ? '剂量频次（如 100mg qd）' : 'Dosage (e.g. 100mg qd)'}
                  value={newMedDosage}
                />
                <Input
                  aria-label={zh ? '新用药编码' : 'New medication code'}
                  onChange={event => setNewMedCode(event.target.value)}
                  placeholder={zh ? '编码（可选）' : 'Code (optional)'}
                  value={newMedCode}
                />
                <div className="flex items-center gap-2">
                  <DerivationSelect
                    ariaLabel={zh ? '新用药来源标注' : 'New medication derivation'}
                    onChange={setNewMedDerivation}
                    value={newMedDerivation}
                    zh={zh}
                  />
                  <Button
                    disabled={newMedDisplay.trim().length === 0}
                    onClick={addMedication}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    <PlusIcon data-icon="inline-start" />
                    {zh ? '添加用药' : 'Add Med'}
                  </Button>
                </div>
              </div>

              <div className="grid gap-2 border-t pt-3 sm:grid-cols-2">
                <Input
                  aria-label={zh ? '新操作名称' : 'New procedure display'}
                  onChange={event => setNewProcDisplay(event.target.value)}
                  placeholder={zh ? '操作名称（如 冠状动脉造影）' : 'Procedure name'}
                  value={newProcDisplay}
                />
                <Input
                  aria-label={zh ? '新操作日期' : 'New procedure date'}
                  onChange={event => setNewProcDate(event.target.value)}
                  placeholder="YYYY-MM-DD"
                  value={newProcDate}
                />
                <Input
                  aria-label={zh ? '新操作编码' : 'New procedure code'}
                  onChange={event => setNewProcCode(event.target.value)}
                  placeholder={zh ? 'SNOMED 编码（可选）' : 'Code (optional)'}
                  value={newProcCode}
                />
                <div className="flex items-center gap-2">
                  <DerivationSelect
                    ariaLabel={zh ? '新操作来源标注' : 'New procedure derivation'}
                    onChange={setNewProcDerivation}
                    value={newProcDerivation}
                    zh={zh}
                  />
                  <Button
                    disabled={newProcDisplay.trim().length === 0}
                    onClick={addProcedure}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    <PlusIcon data-icon="inline-start" />
                    {zh ? '添加操作' : 'Add Proc'}
                  </Button>
                </div>
              </div>
            </div>
          ) : null}
        </section>
      </div>
    </div>
  )
}
