import type {
  DraftAssistResponse,
  VirtualPatientCase,
  VirtualPatientOrigin,
} from '@clinmesh/contracts/virtual-patient'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@clinmesh/ui/components/dialog'
import { Field, FieldGroup, FieldLabel } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { Progress } from '@clinmesh/ui/components/progress'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@clinmesh/ui/components/select'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { useMutation } from '@tanstack/react-query'
import { CheckCircle2Icon, CircleAlertIcon, SparklesIcon, Wand2Icon } from 'lucide-react'
import { useState } from 'react'
import { z } from 'zod'
import { getWorkspaceErrorMessage } from '../../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../../shell/workspace-i18n.ts'
import { createVirtualPatient, requestVirtualPatientDraftAssist } from './api.ts'

export interface OpenDatasetSampleTemplate {
  readonly id: string
  readonly labelZh: string
  readonly labelEn: string
  readonly origin: VirtualPatientOrigin
  readonly sourceDatasetId: string
  readonly sourceCaseId: string
  readonly specialtyTags: readonly string[]
  readonly seed: string
  readonly mode: 'json' | 'text'
  readonly rawJson?: Readonly<Record<string, unknown>>
  readonly rawText?: string
}

export const OPEN_DATASET_SAMPLE_TEMPLATES: readonly OpenDatasetSampleTemplate[] = [
  {
    id: 'mimic-cardio',
    labelZh: 'MIMIC-IV 心血管 · 急性非ST段抬高型心肌梗死',
    labelEn: 'MIMIC-IV Cardiovascular · NSTEMI',
    origin: 'open-dataset',
    sourceDatasetId: 'mimic-iv-demo-v2.2',
    sourceCaseId: 'mimic-subject-10002428',
    specialtyTags: ['心血管内科'],
    seed: 'mimic-iv-demo-cardio-001',
    mode: 'json',
    rawJson: {
      ageYears: 64,
      sex: 'male',
      chiefComplaint: 'Exertional chest tightness and substernal pain for 2 days',
      historyOfPresentIllness: '64-year-old male with hypertension and hyperlipidemia presenting with progressive exertional substernal chest tightness radiating to the left shoulder.',
      pastHistory: [
        { date: '2019-04-10', summary: 'Essential hypertension', code: 'I10' },
        { date: '2021-08-22', summary: 'Hyperlipidemia', code: 'E78.5' },
      ],
      diagnoses: [
        { code: 'I21.4', display: 'Non-ST-elevation myocardial infarction', isPrimary: true, visibleInHistory: false },
        { code: 'I10', display: 'Essential hypertension', isPrimary: false, visibleInHistory: true, status: 'history' },
      ],
      labs: [
        { code: '89579-7', display: 'High-sensitivity troponin I', value: 412, unit: 'ng/L', interpretation: 'H', refLow: 0, refHigh: 34, refText: '<34 ng/L' },
        { code: '2089-1', display: 'LDL cholesterol', value: 4.1, unit: 'mmol/L', interpretation: 'H', refLow: 0, refHigh: 3.4, refText: '<3.4 mmol/L' },
        { code: '2160-0', display: 'Serum creatinine', value: 86, unit: 'umol/L', interpretation: 'N', refLow: 57, refHigh: 97, refText: '57-97 umol/L' },
      ],
      medications: [
        { code: 'drug-amlodipine', display: 'Amlodipine', dosage: '5mg qd' },
        { code: 'drug-atorvastatin', display: 'Atorvastatin', dosage: '20mg qn' },
      ],
    },
  },
  {
    id: 'mimic-endo-ckd',
    labelZh: 'MIMIC-IV 内分泌与肾病 · T2DM 合并 CKD3 期',
    labelEn: 'MIMIC-IV Endocrine/Renal · T2DM + CKD Stage 3',
    origin: 'open-dataset',
    sourceDatasetId: 'mimic-iv-demo-v2.2',
    sourceCaseId: 'mimic-subject-10014354',
    specialtyTags: ['内分泌科', '肾内科'],
    seed: 'mimic-iv-demo-endo-ckd-002',
    mode: 'json',
    rawJson: {
      ageYears: 68,
      sex: 'female',
      chiefComplaint: 'Polydipsia, fatigue, and mild bilateral ankle edema for 3 weeks',
      historyOfPresentIllness: '68-year-old female with 10-year history of Type 2 diabetes mellitus and hypertension presenting with worsening glycemic control and reduced eGFR.',
      pastHistory: [
        { date: '2016-03-12', summary: 'Type 2 diabetes mellitus', code: 'E11.9' },
        { date: '2018-11-05', summary: 'Essential hypertension', code: 'I10' },
      ],
      diagnoses: [
        { code: 'N18.3', display: 'Chronic kidney disease stage 3', isPrimary: true, visibleInHistory: false },
        { code: 'E11.2', display: 'Diabetic nephropathy', isPrimary: false, visibleInHistory: false },
        { code: 'E11.9', display: 'Type 2 diabetes mellitus', isPrimary: false, visibleInHistory: true, status: 'history' },
      ],
      labs: [
        { code: '4548-4', display: 'HbA1c', value: 8.6, unit: '%', interpretation: 'H', refLow: 4.0, refHigh: 6.0, refText: '4.0-6.0 %' },
        { code: '2160-0', display: 'Serum creatinine', value: 148, unit: 'umol/L', interpretation: 'H', refLow: 41, refHigh: 81, refText: '41-81 umol/L' },
        { code: '98979-8', display: 'eGFR', value: 42, unit: 'mL/min/{1.73_m2}', interpretation: 'L', refLow: 90, refText: '>=90 mL/min/1.73m²' },
        { code: '14959-1', display: 'UACR', value: 385, unit: 'mg/g', interpretation: 'H', refLow: 0, refHigh: 30, refText: '<30 mg/g' },
      ],
      medications: [
        { code: 'drug-metformin', display: 'Metformin', dosage: '500mg bid' },
        { code: 'drug-valsartan', display: 'Valsartan', dosage: '80mg qd' },
      ],
    },
  },
  {
    id: 'pmc-nephrology',
    labelZh: 'PMC-Patients 肾内科 · IgA 肾病病例摘要',
    labelEn: 'PMC-Patients Nephrology · IgA Nephropathy',
    origin: 'open-dataset',
    sourceDatasetId: 'pmc-patients-subset',
    sourceCaseId: 'pmc-patient-8824103',
    specialtyTags: ['肾内科'],
    seed: 'pmc-patients-nephro-003',
    mode: 'text',
    rawText: 'A 39-year-old female with a 2-year history of hypertension presented with persistent foamy urine and bilateral lower extremity edema for 1 month. Laboratory findings showed serum creatinine 132 umol/L, eGFR 48 mL/min/1.73m2, 24-hour urine protein 3.8 g/24h, and serum albumin 28 g/L. Renal biopsy confirmed IgA nephropathy with nephrotic syndrome. Current medication includes losartan.',
  },
]

const jsonRecordSchema = z.record(z.string(), z.unknown())

type ParsedRawSource =
  | { readonly kind: 'json'; readonly data: Record<string, unknown> }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'json-error'; readonly message: string }

function parseRawClinicalSource(raw: string, zh: boolean): ParsedRawSource {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) {
    return { kind: 'text', text: trimmed }
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    const validated = jsonRecordSchema.safeParse(parsed)
    if (!validated.success) {
      return {
        kind: 'json-error',
        message: zh
          ? 'JSON 顶层必须是键值对象（{ ... }），请检查格式后重试。'
          : 'Top-level JSON must be an object ({ ... }).',
      }
    }
    return { kind: 'json', data: validated.data }
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'SyntaxError'
    return {
      kind: 'json-error',
      message: zh
        ? `JSON 解析失败（${detail}）。请修正语法错误后再起草。`
        : `Invalid JSON syntax (${detail}). Fix the JSON before drafting.`,
    }
  }
}

export function VirtualPatientImportDialog({
  locale,
  onCreated,
  onOpenChange,
  open,
}: {
  readonly locale: WorkspaceLocale
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onCreated: (created: VirtualPatientCase) => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(OPEN_DATASET_SAMPLE_TEMPLATES[0]!.id)
  const [origin, setOrigin] = useState<VirtualPatientOrigin>('open-dataset')
  const [sourceDatasetId, setSourceDatasetId] = useState(OPEN_DATASET_SAMPLE_TEMPLATES[0]!.sourceDatasetId)
  const [sourceCaseId, setSourceCaseId] = useState(OPEN_DATASET_SAMPLE_TEMPLATES[0]!.sourceCaseId)
  const [deidentificationAttestationRef, setDeidentificationAttestationRef] = useState('')
  const [seed, setSeed] = useState(OPEN_DATASET_SAMPLE_TEMPLATES[0]!.seed)
  const [rawSource, setRawSource] = useState(() => JSON.stringify(OPEN_DATASET_SAMPLE_TEMPLATES[0]!.rawJson, null, 2))
  const [jsonErrorMessage, setJsonErrorMessage] = useState<string | null>(null)
  const [draft, setDraft] = useState<DraftAssistResponse | null>(null)

  const requiresAttestation = origin === 'deidentified-real'
  const attestationMissing = requiresAttestation && deidentificationAttestationRef.trim().length === 0

  const draftMutation = useMutation({
    onMutate: () => {
      saveMutation.reset()
      setJsonErrorMessage(null)
    },
    mutationFn: async () => {
      const parsedSource = parseRawClinicalSource(rawSource, zh)
      if (parsedSource.kind === 'json-error') {
        setJsonErrorMessage(parsedSource.message)
        throw new Error(parsedSource.message)
      }
      const template = selectedTemplateId.length > 0
        ? OPEN_DATASET_SAMPLE_TEMPLATES.find(item => item.id === selectedTemplateId)
        : undefined
      return requestVirtualPatientDraftAssist({
        origin,
        ...(sourceDatasetId.trim().length > 0 ? { sourceDatasetId: sourceDatasetId.trim() } : {}),
        ...(sourceCaseId.trim().length > 0 ? { sourceCaseId: sourceCaseId.trim() } : {}),
        ...(deidentificationAttestationRef.trim().length > 0
          ? { deidentificationAttestationRef: deidentificationAttestationRef.trim() }
          : {}),
        ...(seed.trim().length > 0 ? { seed: seed.trim() } : {}),
        ...(template !== undefined ? { specialtyTags: [...template.specialtyTags] } : {}),
        ...(parsedSource.kind === 'json'
          ? { rawJson: parsedSource.data }
          : { rawText: parsedSource.text }),
      })
    },
    onSuccess: (result) => {
      setJsonErrorMessage(null)
      setDraft(result)
    },
  })

  const saveMutation = useMutation({
    onMutate: () => {
      draftMutation.reset()
      setJsonErrorMessage(null)
    },
    mutationFn: async () => {
      if (draft === null) throw new Error('Draft is missing')
      return createVirtualPatient({
        title: draft.title,
        description: draft.description,
        backbone: draft.backbone,
        localization: draft.localization,
        interactiveTruth: draft.interactiveTruth,
      })
    },
    onSuccess: (created) => {
      setDraft(null)
      onCreated(created)
      onOpenChange(false)
    },
  })

  const applyTemplate = (template: OpenDatasetSampleTemplate) => {
    setSelectedTemplateId(template.id)
    setOrigin(template.origin)
    setSourceDatasetId(template.sourceDatasetId)
    setSourceCaseId(template.sourceCaseId)
    setDeidentificationAttestationRef('')
    setSeed(template.seed)
    setRawSource(
      template.mode === 'json'
        ? JSON.stringify(template.rawJson ?? {}, null, 2)
        : (template.rawText ?? ''),
    )
    setJsonErrorMessage(null)
    setDraft(null)
    draftMutation.reset()
    saveMutation.reset()
  }

  const error = saveMutation.error ?? draftMutation.error

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Wand2Icon className="size-4 text-primary" />
            {zh ? '导入外部病例 & 智能本土化起草' : 'Import External Case & Smart CN Localization Draft'}
          </DialogTitle>
          <DialogDescription>
            {zh
              ? '选择内置公开数据集模板（MIMIC-IV / PMC-Patients）或粘贴 JSON / 英文病例摘要，由 Data Agent 自动生成三段式虚拟患者草稿并执行防泄漏校验。'
              : 'Pick a built-in open-dataset template (MIMIC-IV / PMC-Patients) or paste JSON / clinical text to draft a 3-part localized virtual patient.'}
          </DialogDescription>
        </DialogHeader>

        <div className="grid max-h-[65vh] gap-4 overflow-y-auto px-4 py-3">
          <div className="flex flex-wrap gap-2">
            {OPEN_DATASET_SAMPLE_TEMPLATES.map(template => (
              <Button
                key={template.id}
                onClick={() => applyTemplate(template)}
                size="sm"
                type="button"
                variant={selectedTemplateId === template.id ? 'default' : 'outline'}
              >
                {zh ? template.labelZh : template.labelEn}
              </Button>
            ))}
          </div>

          <FieldGroup className="grid gap-3 sm:grid-cols-3">
            <Field>
              <FieldLabel>{zh ? '来源类型' : 'Origin'}</FieldLabel>
              <Select
                onValueChange={(value) => {
                  if (value === 'authored-synthetic' || value === 'open-dataset' || value === 'deidentified-real') {
                    setOrigin(value)
                    setDraft(null)
                  }
                }}
                value={origin}
              >
                <SelectTrigger aria-label={zh ? '来源类型' : 'Origin'} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="open-dataset">{zh ? '开源数据集 (open-dataset)' : 'Open dataset'}</SelectItem>
                  <SelectItem value="authored-synthetic">{zh ? '原创合成 (authored-synthetic)' : 'Authored synthetic'}</SelectItem>
                  <SelectItem value="deidentified-real">{zh ? '去标识化真实 (deidentified-real)' : 'De-identified real'}</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel htmlFor="vp-import-dataset">{zh ? '来源数据集 ID' : 'Source dataset ID'}</FieldLabel>
              <Input
                id="vp-import-dataset"
                onChange={event => { setSourceDatasetId(event.target.value); setDraft(null) }}
                value={sourceDatasetId}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="vp-import-seed">{zh ? '本土化 Seed' : 'Localization seed'}</FieldLabel>
              <Input
                id="vp-import-seed"
                onChange={event => { setSeed(event.target.value); setDraft(null) }}
                value={seed}
              />
            </Field>
          </FieldGroup>

          {requiresAttestation ? (
            <Field>
              <FieldLabel htmlFor="vp-import-attestation">
                {zh ? '去标识化证明引用 (deidentificationAttestationRef) *' : 'De-identification Attestation Ref *'}
              </FieldLabel>
              <Input
                aria-required="true"
                id="vp-import-attestation"
                onChange={(event) => {
                  setDeidentificationAttestationRef(event.target.value)
                  setDraft(null)
                }}
                placeholder={zh ? '必填：如 irb-deid-2026-001 / ethics-attestation-ref' : 'Required: e.g. irb-deid-2026-001'}
                value={deidentificationAttestationRef}
              />
              {attestationMissing ? (
                <p className="text-xs text-destructive">
                  {zh
                    ? '去标识化真实病例必须填写去标识化证明引用后才允许起草或保存。'
                    : 'De-identification attestation reference is required for deidentified-real origin.'}
                </p>
              ) : null}
            </Field>
          ) : null}

          <Field>
            <FieldLabel htmlFor="vp-import-source">
              {zh ? '原始病例 JSON 或英文/中文病例摘要文本' : 'Raw clinical JSON or vignette text'}
            </FieldLabel>
            <Textarea
              className="min-h-36 font-mono text-xs"
              id="vp-import-source"
              onChange={(event) => {
                setSelectedTemplateId('')
                setRawSource(event.target.value)
                setJsonErrorMessage(null)
                setDraft(null)
              }}
              value={rawSource}
            />
          </Field>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              disabled={draftMutation.isPending || rawSource.trim().length === 0 || attestationMissing}
              onClick={() => draftMutation.mutate()}
              type="button"
              variant="secondary"
            >
              <SparklesIcon data-icon="inline-start" />
              {draftMutation.isPending
                ? (zh ? 'Data Agent 正在起草...' : 'Drafting...')
                : (zh ? 'Data Agent 起草本土化方案' : 'Draft CN Localization Overlay')}
            </Button>
            <span className="text-xs text-muted-foreground">
              {zh
                ? '自动标注 observed 骨架 vs simulated 补全，并校验 Persona 零隐藏诊断泄露。'
                : 'Tags observed backbone vs simulated additions and runs Persona leak checks.'}
            </span>
          </div>

          {jsonErrorMessage !== null ? (
            <Alert variant="destructive">
              <CircleAlertIcon />
              <AlertTitle>{zh ? 'JSON 格式错误' : 'Invalid JSON Input'}</AlertTitle>
              <AlertDescription>{jsonErrorMessage}</AlertDescription>
            </Alert>
          ) : error !== null ? (
            <Alert variant="destructive">
              <CircleAlertIcon />
              <AlertTitle>{zh ? '操作失败' : 'Action failed'}</AlertTitle>
              <AlertDescription>{getWorkspaceErrorMessage(error, getWorkspaceMessages(locale))}</AlertDescription>
            </Alert>
          ) : null}

          {draft !== null ? (
            <section className="grid gap-3 rounded-lg border bg-muted/30 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h4 className="text-sm font-semibold">{draft.title}</h4>
                  <Badge variant={draft.nature === 'mixed' ? 'info' : 'secondary'}>
                    {draft.nature}
                  </Badge>
                  <Badge variant="outline">{draft.classification}</Badge>
                  <Badge variant={draft.personaLeakCheck.leaks ? 'destructive' : 'success'}>
                    {draft.personaLeakCheck.leaks
                      ? (zh ? '防泄漏红灯' : 'Persona leak detected')
                      : (zh ? 'Persona 防泄漏通过' : 'Persona leak-free')}
                  </Badge>
                </div>
                <span className="text-xs text-muted-foreground">
                  {zh ? `完整度 ${draft.coverage.score}%` : `Coverage ${draft.coverage.score}%`}
                </span>
              </div>
              <Progress aria-label={zh ? '草稿完整度' : 'Draft coverage'} value={draft.coverage.score} />
              <dl className="grid gap-2 text-xs sm:grid-cols-2">
                <div>
                  <dt className="text-muted-foreground">{zh ? '中文本土化身份' : 'Localized CN identity'}</dt>
                  <dd className="mt-0.5 font-medium text-foreground">
                    {draft.localization.displayName} · {draft.localization.mrn} · {draft.localization.residentId}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">{zh ? '省市区街道' : 'Address'}</dt>
                  <dd className="mt-0.5 text-foreground">
                    {draft.localization.province}{draft.localization.city}{draft.localization.district}{draft.localization.street}
                  </dd>
                </div>
                <div className="sm:col-span-2">
                  <dt className="text-muted-foreground">{zh ? '起草的患者开场陈述（无隐藏诊断泄露）' : 'Drafted opening statement'}</dt>
                  <dd className="mt-0.5 text-foreground">{draft.interactiveTruth.persona.openingStatement}</dd>
                </div>
              </dl>
              {draft.suggestedSimulatedAdditions.length > 0 ? (
                <div className="border-t pt-2 text-xs text-muted-foreground">
                  <p className="font-medium text-foreground">{zh ? '模拟补全项（simulated）：' : 'Simulated additions:'}</p>
                  <ul className="mt-1 list-disc pl-4">
                    {draft.suggestedSimulatedAdditions.map(item => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </section>
          ) : null}
        </div>

        <DialogFooter>
          <Button onClick={() => onOpenChange(false)} type="button" variant="outline">
            {zh ? '取消' : 'Cancel'}
          </Button>
          <Button
            disabled={draft === null || saveMutation.isPending}
            onClick={() => saveMutation.mutate()}
            type="button"
          >
            <CheckCircle2Icon data-icon="inline-start" />
            {saveMutation.isPending
              ? (zh ? '保存中...' : 'Saving...')
              : (zh ? '保存为虚拟患者' : 'Save Virtual Patient')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
