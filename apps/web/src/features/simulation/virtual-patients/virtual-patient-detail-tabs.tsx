import {
  patientPersonaContentSchema,
  type PatientPersonaContent,
} from '@clinmesh/contracts/scenario'
import type {
  CompileVirtualPatientResponse,
  ExportCasePackResponse,
  ExportVirtualPatientRecordResponse,
  MaterializeVirtualPatientResponse,
  UnconfiguredExamPolicy,
  VirtualPatientBackbone,
  VirtualPatientCase,
  VirtualPatientCaseTruth,
  VirtualPatientDetailResponse,
  VirtualPatientFollowUpMilestone,
  VirtualPatientImagingBinding,
  VirtualPatientLocalization,
  VirtualPatientPathologyBinding,
  VirtualPatientPersonaLeakCheck,
} from '@clinmesh/contracts/virtual-patient'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Field, FieldGroup, FieldLabel } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { Progress } from '@clinmesh/ui/components/progress'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { useMutation } from '@tanstack/react-query'
import {
  ArrowRightIcon,
  CheckCircle2Icon,
  CircleAlertIcon,
  FileArchiveIcon,
  FileTextIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  SaveIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  Trash2Icon,
  WrenchIcon,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { getWorkspaceErrorMessage } from '../../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../../shell/workspace-i18n.ts'
import { PatientImagingPreparation } from '../imaging-preparation.tsx'
import { PatientPathologyPreparation } from '../pathology-preparation.tsx'
import {
  compileVirtualPatient,
  exportVirtualPatientCasePack,
  exportVirtualPatientRecordSnapshot,
  materializeVirtualPatient,
  previewCnLocalization,
  updateVirtualPatient,
  validateVirtualPatientPersona,
} from './api.ts'
import { VirtualPatientTimelineEditor } from './virtual-patient-timeline-editor.tsx'
import { VirtualPatientTruthEditor } from './virtual-patient-truth-editor.tsx'

function hasAdminCaseTruth(detail: VirtualPatientDetailResponse): detail is VirtualPatientCase {
  return 'caseTruth' in detail.interactiveTruth && detail.interactiveTruth.caseTruth !== undefined
}

const PERSONA_FIELDS: ReadonlyArray<readonly [Exclude<keyof PatientPersonaContent, 'persona'>, string, string, number]> = [
  ['chiefComplaint', '主诉', 'Chief complaint', 500],
  ['openingStatement', '开场陈述', 'Opening statement', 1000],
  ['knownHistorySummary', '自知既往史', 'Known history summary', 2000],
  ['symptomExperience', '症状体验', 'Symptom experience', 4000],
  ['medicationMemory', '用药记忆', 'Medication memory', 1000],
]

const PERSONA_TRAITS: ReadonlyArray<readonly [keyof PatientPersonaContent['persona'], string, string]> = [
  ['character', '性格特征', 'Character'],
  ['speechStyle', '表达风格', 'Speech style'],
  ['healthLiteracy', '健康素养', 'Health literacy'],
  ['attitude', '就医态度', 'Attitude'],
]

function parseSpecialtyTagsInput(raw: string): string[] {
  return [...new Set(
    raw
      .split(/[,，、]+/)
      .map(item => item.trim())
      .filter(item => item.length > 0),
  )]
}

export function VirtualPatientDetailTabs({
  detail,
  isAdmin,
  locale,
  onOpenClassicPreparation,
  onUpdated,
}: {
  readonly detail: VirtualPatientDetailResponse
  readonly isAdmin: boolean
  readonly locale: WorkspaceLocale
  readonly onUpdated: (updated: VirtualPatientCase) => void
  readonly onOpenClassicPreparation?: (() => void) | undefined
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [activeTab, setActiveTab] = useState('overview')

  // Tab 1 drafts (Overview & CN Localization)
  const [titleDraft, setTitleDraft] = useState(detail.title)
  const [specialtyTagsInput, setSpecialtyTagsInput] = useState(detail.backbone.specialtyTags.join('，'))
  const [seedInput, setSeedInput] = useState(detail.localization.seed)
  const [localizationDraft, setLocalizationDraft] = useState<VirtualPatientLocalization>(detail.localization)

  // Tab 2 draft (Structured Clinical Timeline)
  const [backboneDraft, setBackboneDraft] = useState<VirtualPatientBackbone>(detail.backbone)

  // Tab 3 drafts (Patient Persona)
  const [personaDraft, setPersonaDraft] = useState<PatientPersonaContent>(detail.interactiveTruth.persona)
  const [liveLeakCheck, setLiveLeakCheck] = useState<VirtualPatientPersonaLeakCheck>(detail.personaLeakCheck)

  // Tab 4 drafts (Private Case Truth & Policy)
  const [truthOpen, setTruthOpen] = useState(false)
  const [caseTruthDraft, setCaseTruthDraft] = useState<VirtualPatientCaseTruth | undefined>(
    hasAdminCaseTruth(detail) ? detail.interactiveTruth.caseTruth : undefined,
  )
  const [followUpDraft, setFollowUpDraft] = useState<VirtualPatientFollowUpMilestone[]>(
    [...detail.interactiveTruth.followUpMilestones],
  )
  const [unconfiguredPolicyDraft, setUnconfiguredPolicyDraft] = useState<UnconfiguredExamPolicy>(
    detail.interactiveTruth.unconfiguredExamPolicy,
  )

  // Action banners — ONLY cleared when switching to a different virtual patient (`detail.id`), NEVER on version refetch
  const [compileResult, setCompileResult] = useState<CompileVirtualPatientResponse | null>(null)
  const [materializeResult, setMaterializeResult] = useState<MaterializeVirtualPatientResponse | null>(null)
  const [exportResult, setExportResult] = useState<ExportCasePackResponse | null>(null)
  const [exportRecordResult, setExportRecordResult] = useState<ExportVirtualPatientRecordResponse | null>(null)

  // Tab 5 new binding form inputs
  const [newImgModality, setNewImgModality] = useState('CT')
  const [newImgExamCode, setNewImgExamCode] = useState('chest-ct-plain')
  const [newImgAssetId, setNewImgAssetId] = useState('')
  const [newImgSummary, setNewImgSummary] = useState('')
  const [newPathExamCode, setNewPathExamCode] = useState('breast-slide-consultation')
  const [newPathAssetId, setNewPathAssetId] = useState('')
  const [newPathSummary, setNewPathSummary] = useState('')

  // Sync editable drafts whenever detail id or version updates
  useEffect(() => {
    setTitleDraft(detail.title)
    setSpecialtyTagsInput(detail.backbone.specialtyTags.join('，'))
    setSeedInput(detail.localization.seed)
    setLocalizationDraft(detail.localization)
    setBackboneDraft(detail.backbone)
    setPersonaDraft(detail.interactiveTruth.persona)
    setLiveLeakCheck(detail.personaLeakCheck)
    setCaseTruthDraft(hasAdminCaseTruth(detail) ? detail.interactiveTruth.caseTruth : undefined)
    setFollowUpDraft([...detail.interactiveTruth.followUpMilestones])
    setUnconfiguredPolicyDraft(detail.interactiveTruth.unconfiguredExamPolicy)
  }, [detail.id, detail.version])

  // Only reset operation banners and truth disclosure when switching to another Virtual Patient
  useEffect(() => {
    setTruthOpen(false)
    setCompileResult(null)
    setMaterializeResult(null)
    setExportResult(null)
    setExportRecordResult(null)
  }, [detail.id])

  const localizeMutation = useMutation({
    onMutate: () => clearSiblingErrors('localize'),
    mutationFn: (nextSeed: string) => previewCnLocalization({
      seed: nextSeed,
      sex: detail.backbone.sex,
      ageYears: detail.backbone.ageYears,
      ...(detail.backbone.birthDate !== undefined ? { birthDate: detail.backbone.birthDate } : {}),
      diagnoses: detail.backbone.diagnoses.map(item => item.display),
      labs: detail.backbone.labs.map(item => item.display),
    }),
    onSuccess: (nextLoc) => {
      setLocalizationDraft(nextLoc)
      setSeedInput(nextLoc.seed)
    },
  })

  const saveOverviewMutation = useMutation({
    onMutate: () => clearSiblingErrors('saveOverview'),
    mutationFn: () => {
      const nextTags = parseSpecialtyTagsInput(specialtyTagsInput)
      return updateVirtualPatient(detail.id, {
        expectedVersion: detail.version,
        title: titleDraft.trim() || detail.title,
        backbone: {
          ...detail.backbone,
          specialtyTags: nextTags,
        },
        localization: localizationDraft,
      })
    },
    onSuccess: (updated) => {
      onUpdated(updated)
    },
  })

  const saveTimelineMutation = useMutation({
    onMutate: () => clearSiblingErrors('saveTimeline'),
    mutationFn: () => updateVirtualPatient(detail.id, {
      expectedVersion: detail.version,
      backbone: backboneDraft,
    }),
    onSuccess: (updated) => {
      onUpdated(updated)
    },
  })

  const validatePersonaMutation = useMutation({
    onMutate: () => clearSiblingErrors('validatePersona'),
    mutationFn: () => validateVirtualPatientPersona(detail.id, { persona: personaDraft }),
    onSuccess: (result) => {
      setLiveLeakCheck(result)
    },
  })

  const savePersonaMutation = useMutation({
    onMutate: () => clearSiblingErrors('savePersona'),
    mutationFn: () => {
      if (!hasAdminCaseTruth(detail)) {
        throw new Error('Administrator Case Truth context is required to update persona')
      }
      return updateVirtualPatient(detail.id, {
        expectedVersion: detail.version,
        interactiveTruth: {
          ...detail.interactiveTruth,
          persona: personaDraft,
        },
      })
    },
    onSuccess: (updated) => {
      setLiveLeakCheck(updated.personaLeakCheck)
      onUpdated(updated)
    },
  })

  const saveTruthMutation = useMutation({
    onMutate: () => clearSiblingErrors('saveTruth'),
    mutationFn: () => {
      if (!hasAdminCaseTruth(detail) || caseTruthDraft === undefined) {
        throw new Error('Administrator Case Truth context is required to update Case Truth')
      }
      return updateVirtualPatient(detail.id, {
        expectedVersion: detail.version,
        interactiveTruth: {
          ...detail.interactiveTruth,
          caseTruth: caseTruthDraft,
          followUpMilestones: followUpDraft,
          unconfiguredExamPolicy: unconfiguredPolicyDraft,
        },
      })
    },
    onSuccess: (updated) => {
      setLiveLeakCheck(updated.personaLeakCheck)
      onUpdated(updated)
    },
  })

  const compileMutation = useMutation({
    onMutate: () => clearSiblingErrors('compile'),
    mutationFn: () => compileVirtualPatient(detail.id),
    onSuccess: (result) => {
      setCompileResult(result)
    },
  })

  const materializeMutation = useMutation({
    onMutate: () => clearSiblingErrors('materialize'),
    mutationFn: () => materializeVirtualPatient(detail.id),
    onSuccess: (result) => {
      setMaterializeResult(result)
      if (hasAdminCaseTruth(detail)) {
        onUpdated({
          ...detail,
          version: result.virtualPatientVersion,
          materializedCaseId: result.caseId,
          materializedProfileId: result.profileId,
        })
      }
    },
  })

  const exportPackMutation = useMutation({
    onMutate: () => clearSiblingErrors('exportPack'),
    mutationFn: () => exportVirtualPatientCasePack(detail.id, {}),
    onSuccess: (result) => {
      setExportResult(result)
    },
  })

  const exportRecordMutation = useMutation({
    onMutate: () => clearSiblingErrors('exportRecord'),
    mutationFn: () => exportVirtualPatientRecordSnapshot(detail.id, {}),
    onSuccess: (result) => {
      setExportRecordResult(result)
    },
  })

  const updateMediaMutation = useMutation({
    onMutate: () => clearSiblingErrors('updateMedia'),
    mutationFn: (next: {
      readonly imagingBindings: readonly VirtualPatientImagingBinding[]
      readonly pathologyBindings: readonly VirtualPatientPathologyBinding[]
    }) => {
      if (!hasAdminCaseTruth(detail)) {
        throw new Error('Administrator Case Truth context is required to update media bindings')
      }
      return updateVirtualPatient(detail.id, {
        expectedVersion: detail.version,
        interactiveTruth: {
          ...detail.interactiveTruth,
          imagingBindings: [...next.imagingBindings],
          pathologyBindings: [...next.pathologyBindings],
        },
      })
    },
    onSuccess: (updated) => {
      onUpdated(updated)
    },
  })

  function clearSiblingErrors(currentKey: string): void {
    if (currentKey !== 'localize') localizeMutation.reset()
    if (currentKey !== 'saveOverview') saveOverviewMutation.reset()
    if (currentKey !== 'saveTimeline') saveTimelineMutation.reset()
    if (currentKey !== 'validatePersona') validatePersonaMutation.reset()
    if (currentKey !== 'savePersona') savePersonaMutation.reset()
    if (currentKey !== 'saveTruth') saveTruthMutation.reset()
    if (currentKey !== 'compile') compileMutation.reset()
    if (currentKey !== 'materialize') materializeMutation.reset()
    if (currentKey !== 'exportPack') exportPackMutation.reset()
    if (currentKey !== 'exportRecord') exportRecordMutation.reset()
    if (currentKey !== 'updateMedia') updateMediaMutation.reset()
  }

  const activeError =
    localizeMutation.error
    ?? saveOverviewMutation.error
    ?? saveTimelineMutation.error
    ?? validatePersonaMutation.error
    ?? savePersonaMutation.error
    ?? saveTruthMutation.error
    ?? compileMutation.error
    ?? materializeMutation.error
    ?? exportPackMutation.error
    ?? exportRecordMutation.error
    ?? updateMediaMutation.error

  const coverageChecks: ReadonlyArray<{ readonly key: string; readonly labelZh: string; readonly labelEn: string; readonly ok: boolean }> = [
    { key: 'demographics', labelZh: '人口学与中文身份', labelEn: 'Demographics & CN ID', ok: detail.coverage.hasDemographics },
    { key: 'past-history', labelZh: '既往病史', labelEn: 'Past history', ok: detail.coverage.hasPastHistory },
    { key: 'labs', labelZh: '检验指标', labelEn: 'Laboratory results', ok: detail.coverage.hasLabs },
    { key: 'diagnoses', labelZh: '诊断列表', labelEn: 'Diagnoses', ok: detail.coverage.hasDiagnoses },
    { key: 'persona', labelZh: 'Patient Persona', labelEn: 'Patient Persona', ok: detail.coverage.hasPersona },
    { key: 'persona-leak', labelZh: 'Persona 零泄露', labelEn: 'Persona leak-free', ok: detail.coverage.personaLeakFree },
    { key: 'case-truth', labelZh: '分阶段 Case Truth', labelEn: 'Staged Case Truth', ok: detail.coverage.hasCaseTruth },
    { key: 'media-bindings', labelZh: '影像/病理元数据绑定', labelEn: 'Media metadata bindings', ok: detail.coverage.hasMediaBindings },
  ]

  const overviewDirty =
    titleDraft.trim() !== detail.title
    || parseSpecialtyTagsInput(specialtyTagsInput).join(',') !== detail.backbone.specialtyTags.join(',')
    || localizationDraft.seed !== detail.localization.seed
    || localizationDraft.displayName !== detail.localization.displayName
    || localizationDraft.province !== detail.localization.province
    || localizationDraft.city !== detail.localization.city
    || localizationDraft.district !== detail.localization.district
    || localizationDraft.street !== detail.localization.street
    || localizationDraft.phone !== detail.localization.phone
    || localizationDraft.mrn !== detail.localization.mrn
    || localizationDraft.residentId !== detail.localization.residentId

  const timelineDirty = JSON.stringify(backboneDraft) !== JSON.stringify(detail.backbone)
  const truthDirty = hasAdminCaseTruth(detail) && (
    JSON.stringify(caseTruthDraft) !== JSON.stringify(detail.interactiveTruth.caseTruth)
    || JSON.stringify(followUpDraft) !== JSON.stringify(detail.interactiveTruth.followUpMilestones)
    || unconfiguredPolicyDraft !== detail.interactiveTruth.unconfiguredExamPolicy
  )

  const personaValid = patientPersonaContentSchema.safeParse(personaDraft).success
  const persistedCaseId = materializeResult?.caseId ?? detail.materializedCaseId
  const persistedProfileId = materializeResult?.profileId ?? detail.materializedProfileId

  return (
    <div className="grid gap-4">
      {activeError !== null ? (
        <Alert variant="destructive">
          <CircleAlertIcon />
          <AlertTitle>{zh ? '操作未完成' : 'Action failed'}</AlertTitle>
          <AlertDescription>
            {getWorkspaceErrorMessage(activeError, getWorkspaceMessages(locale))}
          </AlertDescription>
        </Alert>
      ) : null}

      <Tabs onValueChange={value => { if (value !== null) setActiveTab(value) }} value={activeTab}>
        <TabsList className="w-full flex-wrap justify-start">
          <TabsTrigger value="overview">{zh ? '概览与本土化身份' : 'Overview & CN Identity'}</TabsTrigger>
          <TabsTrigger value="timeline">{zh ? '结构化临床时间轴' : 'Clinical Timeline'}</TabsTrigger>
          <TabsTrigger value="persona">
            {zh ? 'Patient Persona' : 'Patient Persona'}
            {liveLeakCheck.leaks ? (
              <Badge className="ml-1" variant="destructive">{zh ? '红灯' : 'Leak'}</Badge>
            ) : null}
          </TabsTrigger>
          <TabsTrigger value="truth">{zh ? '私有 Case Truth' : 'Private Case Truth'}</TabsTrigger>
          <TabsTrigger value="media">{zh ? '影像/病理绑定' : 'Imaging & Pathology'}</TabsTrigger>
        </TabsList>

        {/* Tab 1: Overview & CN Localization */}
        <TabsContent className="mt-4 grid gap-4" value="overview">
          <section className="grid gap-3 rounded-lg border bg-card p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-sm font-semibold">{zh ? '中文本土化合成身份（② CN Localization Overlay）' : 'CN Localization Overlay'}</h4>
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={detail.nature === 'mixed' ? 'info' : 'secondary'}>
                  {detail.nature === 'mixed' ? 'mixed' : 'simulated'}
                </Badge>
                <Badge variant="outline">{detail.classification}</Badge>
                {isAdmin ? (
                  <Button
                    disabled={saveOverviewMutation.isPending || !overviewDirty}
                    onClick={() => saveOverviewMutation.mutate()}
                    size="sm"
                    type="button"
                  >
                    <SaveIcon data-icon="inline-start" />
                    {saveOverviewMutation.isPending
                      ? (zh ? '保存中...' : 'Saving...')
                      : (zh ? '保存概览与本土化身份' : 'Save Overview & Identity')}
                  </Button>
                ) : null}
              </div>
            </div>

            {isAdmin ? (
              <div className="flex flex-wrap items-end gap-2">
                <Field className="min-w-52 flex-1">
                  <FieldLabel htmlFor="vp-seed-input">{zh ? '确定性 Seed' : 'Deterministic Seed'}</FieldLabel>
                  <Input
                    id="vp-seed-input"
                    onChange={event => setSeedInput(event.target.value)}
                    value={seedInput}
                  />
                </Field>
                <Button
                  disabled={localizeMutation.isPending || seedInput.trim().length === 0}
                  onClick={() => localizeMutation.mutate(seedInput.trim())}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <RefreshCwIcon data-icon="inline-start" />
                  {zh ? '重新生成中文身份' : 'Regenerate CN Identity'}
                </Button>
                <Button
                  disabled={localizeMutation.isPending}
                  onClick={() => {
                    const rotated = `${detail.id}-seed-${Date.now().toString(36)}`
                    setSeedInput(rotated)
                    localizeMutation.mutate(rotated)
                  }}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  {zh ? '随机换一批' : 'Randomize seed'}
                </Button>
              </div>
            ) : null}

            <dl className="grid gap-3 border-t pt-3 text-sm sm:grid-cols-2 xl:grid-cols-3">
              <div>
                <dt className="text-xs text-muted-foreground">{zh ? '合成姓名' : 'Synthetic Name'}</dt>
                <dd className="mt-0.5 font-medium">{localizationDraft.displayName}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">{zh ? '性别 / 年龄' : 'Sex / Age'}</dt>
                <dd className="mt-0.5">
                  {detail.backbone.sex === 'male' ? (zh ? '男' : 'Male') : (zh ? '女' : 'Female')}
                  {' · '}
                  {detail.backbone.ageYears} {zh ? '岁' : 'y'}
                  {detail.backbone.birthDate !== undefined ? ` (${detail.backbone.birthDate})` : ''}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">{zh ? '本院病案号 (MRN)' : 'Hospital MRN'}</dt>
                <dd className="mt-0.5 font-mono text-xs">{localizationDraft.mrn}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">{zh ? '合成身份证号（990000 前缀）' : 'Synthetic Resident ID (990000)'}</dt>
                <dd className="mt-0.5 font-mono text-xs">{localizationDraft.residentId}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">{zh ? '合成手机号' : 'Synthetic Phone'}</dt>
                <dd className="mt-0.5 font-mono text-xs">{localizationDraft.phone}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">{zh ? '医保展示' : 'Insurance'}</dt>
                <dd className="mt-0.5">{localizationDraft.insuranceDisplay}</dd>
              </div>
              <div className="sm:col-span-2 xl:col-span-3">
                <dt className="text-xs text-muted-foreground">{zh ? '省市区街道与邮编' : 'Localized Address'}</dt>
                <dd className="mt-0.5">
                  {localizationDraft.province} {localizationDraft.city} {localizationDraft.district} {localizationDraft.street}
                  {' · '}
                  <span className="font-mono text-xs text-muted-foreground">{localizationDraft.postalCode}</span>
                </dd>
              </div>
            </dl>

            {isAdmin ? (
              <FieldGroup className="grid gap-3 border-t pt-3 sm:grid-cols-2 xl:grid-cols-3">
                <Field className="sm:col-span-2">
                  <FieldLabel htmlFor="vp-edit-title">{zh ? '病例标题' : 'Case Title'}</FieldLabel>
                  <Input
                    id="vp-edit-title"
                    onChange={event => setTitleDraft(event.target.value)}
                    value={titleDraft}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="vp-edit-specialties">{zh ? '专科标签（逗号分隔）' : 'Specialty Tags'}</FieldLabel>
                  <Input
                    id="vp-edit-specialties"
                    onChange={event => setSpecialtyTagsInput(event.target.value)}
                    placeholder={zh ? '如 心血管内科，肾内科' : 'Cardiology, Nephrology'}
                    value={specialtyTagsInput}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="vp-edit-display-name">{zh ? '编辑合成姓名' : 'Edit Synthetic Name'}</FieldLabel>
                  <Input
                    id="vp-edit-display-name"
                    onChange={event => setLocalizationDraft(cur => ({ ...cur, displayName: event.target.value }))}
                    value={localizationDraft.displayName}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="vp-edit-phone">{zh ? '编辑合成手机号' : 'Edit Phone'}</FieldLabel>
                  <Input
                    id="vp-edit-phone"
                    onChange={event => setLocalizationDraft(cur => ({ ...cur, phone: event.target.value }))}
                    value={localizationDraft.phone}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="vp-edit-mrn">{zh ? '编辑病案号 (MRN)' : 'Edit MRN'}</FieldLabel>
                  <Input
                    id="vp-edit-mrn"
                    onChange={event => setLocalizationDraft(cur => ({ ...cur, mrn: event.target.value }))}
                    value={localizationDraft.mrn}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="vp-edit-province">{zh ? '省 / 直辖市' : 'Province'}</FieldLabel>
                  <Input
                    id="vp-edit-province"
                    onChange={event => setLocalizationDraft(cur => ({ ...cur, province: event.target.value }))}
                    value={localizationDraft.province}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="vp-edit-city">{zh ? '市' : 'City'}</FieldLabel>
                  <Input
                    id="vp-edit-city"
                    onChange={event => setLocalizationDraft(cur => ({ ...cur, city: event.target.value }))}
                    value={localizationDraft.city}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="vp-edit-district">{zh ? '区 / 县' : 'District'}</FieldLabel>
                  <Input
                    id="vp-edit-district"
                    onChange={event => setLocalizationDraft(cur => ({ ...cur, district: event.target.value }))}
                    value={localizationDraft.district}
                  />
                </Field>
                <Field className="sm:col-span-2 xl:col-span-3">
                  <FieldLabel htmlFor="vp-edit-street">{zh ? '街道地址' : 'Street'}</FieldLabel>
                  <Input
                    id="vp-edit-street"
                    onChange={event => setLocalizationDraft(cur => ({ ...cur, street: event.target.value }))}
                    value={localizationDraft.street}
                  />
                </Field>
              </FieldGroup>
            ) : null}
          </section>

          <section className="grid gap-3 rounded-lg border bg-card p-4">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-sm font-semibold">{zh ? '覆盖完整度检查清单' : 'Coverage Checklist'}</h4>
              <span className="text-xs font-medium tabular-nums text-muted-foreground">
                {detail.coverage.score}% · {detail.coverage.readiness}
              </span>
            </div>
            <Progress aria-label={zh ? '覆盖完整度' : 'Coverage'} value={detail.coverage.score} />
            <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
              {coverageChecks.map(item => (
                <div className="flex items-center gap-2 rounded-md border bg-muted/20 px-2.5 py-2 text-xs" key={item.key}>
                  {item.ok
                    ? <CheckCircle2Icon className="size-3.5 shrink-0 text-success" />
                    : <CircleAlertIcon className="size-3.5 shrink-0 text-warning" />}
                  <span>{zh ? item.labelZh : item.labelEn}</span>
                </div>
              ))}
            </div>
          </section>

          {isAdmin ? (
            <section className="grid gap-3 rounded-lg border bg-card p-4">
              <h4 className="text-sm font-semibold">{zh ? '编译、Epoch 投放与数据包导出' : 'Compile, Materialize & Export'}</h4>
              <div className="flex flex-wrap gap-2">
                <Button
                  disabled={compileMutation.isPending}
                  onClick={() => compileMutation.mutate()}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <WrenchIcon data-icon="inline-start" />
                  {compileMutation.isPending ? (zh ? '编译中...' : 'Compiling...') : (zh ? '编译校验' : 'Compile & Validate')}
                </Button>
                <Button
                  data-agent-confirm=""
                  disabled={materializeMutation.isPending}
                  onClick={() => materializeMutation.mutate()}
                  size="sm"
                  type="button"
                >
                  <PlayIcon data-icon="inline-start" />
                  {materializeMutation.isPending
                    ? (zh ? '投放中...' : 'Materializing...')
                    : (zh ? '投入当前 Epoch 开始就诊' : 'Materialize into Current Epoch')}
                </Button>
                <Button
                  data-agent-confirm=""
                  disabled={exportPackMutation.isPending}
                  onClick={() => exportPackMutation.mutate()}
                  size="sm"
                  type="button"
                  variant="secondary"
                >
                  <FileArchiveIcon data-icon="inline-start" />
                  {exportPackMutation.isPending
                    ? (zh ? '导出中...' : 'Exporting...')
                    : (zh ? '导出 Case Pack' : 'Export Case Pack')}
                </Button>
                <Button
                  data-agent-confirm=""
                  disabled={exportRecordMutation.isPending}
                  onClick={() => exportRecordMutation.mutate()}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <FileTextIcon data-icon="inline-start" />
                  {exportRecordMutation.isPending
                    ? (zh ? '导出中...' : 'Exporting...')
                    : (zh ? '导出 Patient Record Snapshot' : 'Export Patient Record Snapshot')}
                </Button>
              </div>

              {compileResult !== null ? (
                <Alert>
                  <CheckCircle2Icon />
                  <AlertTitle>{zh ? '编译校验通过' : 'Compilation Passed'}</AlertTitle>
                  <AlertDescription className="text-xs">
                    {zh
                      ? `病例类型 ${compileResult.caseType} · FHIR 资源 ${compileResult.bundleResourceCount} 项 · 既往史 ${compileResult.visibleHistoryCount} 项 · 未预置检查默认返回 ${compileResult.unconfiguredExamErrorCode} · Hash ${compileResult.contentHash.slice(0, 12)}`
                      : `Type ${compileResult.caseType} · ${compileResult.bundleResourceCount} FHIR resources · unconfigured exam: ${compileResult.unconfiguredExamErrorCode}`}
                  </AlertDescription>
                </Alert>
              ) : null}

              {materializeResult !== null ? (
                <Alert>
                  <CheckCircle2Icon />
                  <AlertTitle>{zh ? '已投入当前 Epoch（可开始门诊/住院就诊）' : 'Materialized into Current Epoch'}</AlertTitle>
                  <AlertDescription className="grid gap-2 text-xs">
                    <span className="font-mono">
                      Epoch: {materializeResult.materializedEpoch} · Case: {materializeResult.caseId} · Profile: {materializeResult.profileId} · Status: {materializeResult.status}
                    </span>
                    {onOpenClassicPreparation !== undefined ? (
                      <div>
                        <Button onClick={onOpenClassicPreparation} size="xs" type="button" variant="outline">
                          <ArrowRightIcon data-icon="inline-start" />
                          {zh ? '前往患者库启动就诊' : 'Go to Patient Library to Start Visit'}
                        </Button>
                      </div>
                    ) : null}
                  </AlertDescription>
                </Alert>
              ) : persistedCaseId !== undefined ? (
                <Alert>
                  <CheckCircle2Icon />
                  <AlertTitle>{zh ? '已关联投放病例' : 'Linked Materialized Case'}</AlertTitle>
                  <AlertDescription className="grid gap-2 text-xs">
                    <span className="font-mono">
                      Case: {persistedCaseId}{persistedProfileId !== undefined ? ` · Profile: ${persistedProfileId}` : ''}
                    </span>
                    {onOpenClassicPreparation !== undefined ? (
                      <div>
                        <Button onClick={onOpenClassicPreparation} size="xs" type="button" variant="outline">
                          <ArrowRightIcon data-icon="inline-start" />
                          {zh ? '前往患者库启动就诊' : 'Go to Patient Library to Start Visit'}
                        </Button>
                      </div>
                    ) : null}
                  </AlertDescription>
                </Alert>
              ) : null}

              {exportResult !== null ? (
                <Alert>
                  <FileArchiveIcon />
                  <AlertTitle>{zh ? '已导出不可变 Case Pack 并登记至 Data Catalog' : 'Exported Immutable Case Pack'}</AlertTitle>
                  <AlertDescription className="font-mono text-xs">
                    {exportResult.packId}@{exportResult.version} · {exportResult.nature} · {exportResult.classification} · {exportResult.storageUri}
                  </AlertDescription>
                </Alert>
              ) : null}

              {exportRecordResult !== null ? (
                <Alert>
                  <FileTextIcon />
                  <AlertTitle>{zh ? '已导出 Patient Record Snapshot（零 Case Truth）' : 'Exported Patient Record Snapshot (Zero Case Truth)'}</AlertTitle>
                  <AlertDescription className="font-mono text-xs">
                    {exportRecordResult.recordId}@{exportRecordResult.version} · {exportRecordResult.schemaVersion} · {exportRecordResult.nature} · {exportRecordResult.storageUri}
                  </AlertDescription>
                </Alert>
              ) : null}
            </section>
          ) : null}
        </TabsContent>

        {/* Tab 2: Structured Clinical Timeline Visual Editor */}
        <TabsContent className="mt-4" value="timeline">
          <VirtualPatientTimelineEditor
            backbone={backboneDraft}
            dirty={timelineDirty}
            isAdmin={isAdmin}
            onChange={setBackboneDraft}
            onSave={() => saveTimelineMutation.mutate()}
            saving={saveTimelineMutation.isPending}
            zh={zh}
          />
        </TabsContent>

        {/* Tab 3: Patient Persona + Live Leak Guard */}
        <TabsContent className="mt-4 grid gap-4" value="persona">
          {liveLeakCheck.leaks ? (
            <Alert variant="destructive">
              <ShieldAlertIcon />
              <AlertTitle>{zh ? '防泄漏红灯拦截：Patient Persona 包含隐藏诊断词汇' : 'Persona Leak Alert: Hidden Diagnosis Detected'}</AlertTitle>
              <AlertDescription>
                {liveLeakCheck.matchedTerms.length > 0 ? (
                  <>
                    {zh ? '命中的隐藏诊断词汇：' : 'Matched hidden terms: '}
                    <strong>{liveLeakCheck.matchedTerms.join('、')}</strong>
                    {zh ? '。请改写为患者视角症状描述，否则编译与投放将被阻断。' : '. Rewrite in lay symptom language before compiling.'}
                  </>
                ) : (
                  zh ? '患者画像触发防泄漏拦截，请管理员复核并改写为患者视角症状描述。' : 'Persona leak check flagged this profile.'
                )}
              </AlertDescription>
            </Alert>
          ) : (
            <Alert>
              <ShieldCheckIcon className="text-success" />
              <AlertTitle>{zh ? '防泄漏校验通过 · 无隐藏诊断泄露' : 'Persona Leak Check Passed'}</AlertTitle>
              <AlertDescription className="text-xs">
                {zh ? '当前患者画像未泄露分阶段 Case Truth 中的未确诊隐藏诊断。' : 'No hidden diagnosis terms found in the Patient Persona.'}
              </AlertDescription>
            </Alert>
          )}

          <section className="grid gap-3 rounded-lg border bg-card p-4">
            <FieldGroup className="grid gap-3">
              {PERSONA_FIELDS.map(([key, labelZh, labelEn, maxLen]) => (
                <Field key={key}>
                  <FieldLabel htmlFor={`vp-persona-${key}`}>{zh ? labelZh : labelEn}</FieldLabel>
                  <Textarea
                    disabled={!isAdmin}
                    id={`vp-persona-${key}`}
                    maxLength={maxLen}
                    onChange={event => setPersonaDraft(current => ({ ...current, [key]: event.target.value }))}
                    value={personaDraft[key]}
                  />
                </Field>
              ))}
              <div className="grid gap-3 sm:grid-cols-2">
                {PERSONA_TRAITS.map(([key, labelZh, labelEn]) => (
                  <Field key={key}>
                    <FieldLabel htmlFor={`vp-persona-trait-${key}`}>{zh ? labelZh : labelEn}</FieldLabel>
                    <Textarea
                      disabled={!isAdmin}
                      id={`vp-persona-trait-${key}`}
                      maxLength={300}
                      onChange={event => setPersonaDraft(current => ({
                        ...current,
                        persona: { ...current.persona, [key]: event.target.value },
                      }))}
                      value={personaDraft.persona[key]}
                    />
                  </Field>
                ))}
              </div>
            </FieldGroup>

            {isAdmin ? (
              <div className="flex flex-wrap justify-end gap-2 border-t pt-3">
                <Button
                  disabled={validatePersonaMutation.isPending || !personaValid}
                  onClick={() => validatePersonaMutation.mutate()}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <ShieldCheckIcon data-icon="inline-start" />
                  {zh ? '实时防泄漏校验' : 'Run Live Leak Check'}
                </Button>
                <Button
                  disabled={savePersonaMutation.isPending || !personaValid}
                  onClick={() => savePersonaMutation.mutate()}
                  size="sm"
                  type="button"
                >
                  {savePersonaMutation.isPending ? (zh ? '保存中...' : 'Saving...') : (zh ? '保存 Persona' : 'Save Persona')}
                </Button>
              </div>
            ) : null}
          </section>
        </TabsContent>

        {/* Tab 4: Private Case Truth Visual Editor (Admin-only Collapsible Lock) */}
        <TabsContent className="mt-4" data-agent-hidden="" value="truth">
          <VirtualPatientTruthEditor
            caseTruth={caseTruthDraft}
            dirty={truthDirty}
            followUpMilestones={followUpDraft}
            hasTruthAccess={hasAdminCaseTruth(detail)}
            isAdmin={isAdmin}
            onCaseTruthChange={setCaseTruthDraft}
            onFollowUpChange={setFollowUpDraft}
            onPolicyChange={setUnconfiguredPolicyDraft}
            onSave={() => saveTruthMutation.mutate()}
            onTruthOpenChange={setTruthOpen}
            saving={saveTruthMutation.isPending}
            truthOpen={truthOpen}
            unconfiguredExamPolicy={unconfiguredPolicyDraft}
            zh={zh}
          />
        </TabsContent>

        {/* Tab 5: Imaging & Pathology Bindings (Zero Pixel Bytes!) */}
        <TabsContent className="mt-4 grid gap-4" value="media">
          <Alert>
            <ShieldCheckIcon />
            <AlertTitle>{zh ? '声明式素材绑定（零像素读取）' : 'Declarative Media Metadata Bindings (Zero Pixels)'}</AlertTitle>
            <AlertDescription className="text-xs">
              {zh
                ? '此处仅维护影像与病理素材的模态、检查编码与文字摘要引用，不加载原始像素字节。'
                : 'Stores only modality, examCode, assetId, and text summary references without reading raw pixels.'}
            </AlertDescription>
          </Alert>

          <div className="grid gap-4 lg:grid-cols-2">
            <section className="grid gap-3 rounded-lg border bg-card p-4">
              <h4 className="text-sm font-semibold">
                {zh ? '影像素材绑定' : 'Imaging Bindings'} ({detail.interactiveTruth.imagingBindings.length})
              </h4>
              {detail.interactiveTruth.imagingBindings.length === 0 ? (
                <p className="text-xs text-muted-foreground">{zh ? '尚未绑定影像素材元数据' : 'No imaging bindings yet'}</p>
              ) : (
                <ul className="divide-y">
                  {detail.interactiveTruth.imagingBindings.map(binding => (
                    <li className="flex items-start justify-between gap-2 py-2 text-xs" key={`${binding.examCode}-${binding.assetId}`}>
                      <div>
                        <div className="flex items-center gap-1.5">
                          <Badge variant="outline">{binding.modality}</Badge>
                          <span className="font-mono font-medium">{binding.examCode}</span>
                        </div>
                        <p className="mt-1 font-mono text-muted-foreground">{binding.assetId}</p>
                        <p className="mt-0.5 text-foreground">{binding.summary}</p>
                      </div>
                      {isAdmin ? (
                        <Button
                          aria-label={zh ? '移除影像绑定' : 'Remove imaging binding'}
                          disabled={updateMediaMutation.isPending}
                          onClick={() => updateMediaMutation.mutate({
                            imagingBindings: detail.interactiveTruth.imagingBindings.filter(
                              item => !(item.examCode === binding.examCode && item.assetId === binding.assetId),
                            ),
                            pathologyBindings: detail.interactiveTruth.pathologyBindings,
                          })}
                          size="icon-sm"
                          type="button"
                          variant="ghost"
                        >
                          <Trash2Icon className="size-3.5" />
                        </Button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
              {isAdmin ? (
                <div className="grid gap-2 border-t pt-3">
                  <div className="grid gap-2 sm:grid-cols-2">
                    <Input
                      aria-label={zh ? '影像模态' : 'Modality'}
                      onChange={event => setNewImgModality(event.target.value)}
                      placeholder="CT / CR"
                      value={newImgModality}
                    />
                    <Input
                      aria-label={zh ? '影像检查编码' : 'Exam code'}
                      onChange={event => setNewImgExamCode(event.target.value)}
                      placeholder="chest-ct-plain"
                      value={newImgExamCode}
                    />
                  </div>
                  <Input
                    aria-label={zh ? '影像素材 ID' : 'Imaging asset ID'}
                    onChange={event => setNewImgAssetId(event.target.value)}
                    placeholder={zh ? '素材 ID（如 img-chest-ct-001）' : 'Asset ID (e.g. img-chest-ct-001)'}
                    value={newImgAssetId}
                  />
                  <Input
                    aria-label={zh ? '影像摘要' : 'Imaging summary'}
                    onChange={event => setNewImgSummary(event.target.value)}
                    placeholder={zh ? '文字报告摘要（不含像素）' : 'Text summary'}
                    value={newImgSummary}
                  />
                  <Button
                    disabled={
                      updateMediaMutation.isPending
                      || newImgAssetId.trim().length === 0
                      || newImgSummary.trim().length === 0
                    }
                    onClick={() => {
                      updateMediaMutation.mutate(
                        {
                          imagingBindings: [
                            ...detail.interactiveTruth.imagingBindings,
                            {
                              modality: newImgModality.trim() || 'CT',
                              examCode: newImgExamCode.trim() || 'chest-ct-plain',
                              assetId: newImgAssetId.trim(),
                              summary: newImgSummary.trim(),
                            },
                          ],
                          pathologyBindings: detail.interactiveTruth.pathologyBindings,
                        },
                        {
                          onSuccess: () => {
                            setNewImgAssetId('')
                            setNewImgSummary('')
                          },
                        },
                      )
                    }}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    <PlusIcon data-icon="inline-start" />
                    {zh ? '添加影像绑定' : 'Add Imaging Binding'}
                  </Button>
                </div>
              ) : null}
            </section>

            <section className="grid gap-3 rounded-lg border bg-card p-4">
              <h4 className="text-sm font-semibold">
                {zh ? '病理切片绑定' : 'Pathology Bindings'} ({detail.interactiveTruth.pathologyBindings.length})
              </h4>
              {detail.interactiveTruth.pathologyBindings.length === 0 ? (
                <p className="text-xs text-muted-foreground">{zh ? '尚未绑定病理切片元数据' : 'No pathology bindings yet'}</p>
              ) : (
                <ul className="divide-y">
                  {detail.interactiveTruth.pathologyBindings.map(binding => (
                    <li className="flex items-start justify-between gap-2 py-2 text-xs" key={`${binding.examCode}-${binding.assetId}`}>
                      <div>
                        <span className="font-mono font-medium">{binding.examCode}</span>
                        <p className="mt-1 font-mono text-muted-foreground">{binding.assetId}</p>
                        <p className="mt-0.5 text-foreground">{binding.summary}</p>
                      </div>
                      {isAdmin ? (
                        <Button
                          aria-label={zh ? '移除病理绑定' : 'Remove pathology binding'}
                          disabled={updateMediaMutation.isPending}
                          onClick={() => updateMediaMutation.mutate({
                            imagingBindings: detail.interactiveTruth.imagingBindings,
                            pathologyBindings: detail.interactiveTruth.pathologyBindings.filter(
                              item => !(item.examCode === binding.examCode && item.assetId === binding.assetId),
                            ),
                          })}
                          size="icon-sm"
                          type="button"
                          variant="ghost"
                        >
                          <Trash2Icon className="size-3.5" />
                        </Button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
              {isAdmin ? (
                <div className="grid gap-2 border-t pt-3">
                  <Input
                    aria-label={zh ? '病理检查编码' : 'Pathology exam code'}
                    onChange={event => setNewPathExamCode(event.target.value)}
                    placeholder="breast-slide-consultation"
                    value={newPathExamCode}
                  />
                  <Input
                    aria-label={zh ? '病理切片 ID' : 'Pathology asset ID'}
                    onChange={event => setNewPathAssetId(event.target.value)}
                    placeholder={zh ? '切片素材 ID（如 path-slide-001）' : 'Slide asset ID'}
                    value={newPathAssetId}
                  />
                  <Input
                    aria-label={zh ? '病理摘要' : 'Pathology summary'}
                    onChange={event => setNewPathSummary(event.target.value)}
                    placeholder={zh ? '镜下与病理诊断摘要' : 'Pathology summary'}
                    value={newPathSummary}
                  />
                  <Button
                    disabled={
                      updateMediaMutation.isPending
                      || newPathAssetId.trim().length === 0
                      || newPathSummary.trim().length === 0
                    }
                    onClick={() => {
                      updateMediaMutation.mutate(
                        {
                          imagingBindings: detail.interactiveTruth.imagingBindings,
                          pathologyBindings: [
                            ...detail.interactiveTruth.pathologyBindings,
                            {
                              examCode: newPathExamCode.trim() || 'breast-slide-consultation',
                              assetId: newPathAssetId.trim(),
                              summary: newPathSummary.trim(),
                            },
                          ],
                        },
                        {
                          onSuccess: () => {
                            setNewPathAssetId('')
                            setNewPathSummary('')
                          },
                        },
                      )
                    }}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    <PlusIcon data-icon="inline-start" />
                    {zh ? '添加病理绑定' : 'Add Pathology Binding'}
                  </Button>
                </div>
              ) : null}
            </section>
          </div>

          {persistedCaseId !== undefined && isAdmin ? (
            <section className="rounded-lg border bg-card">
              <PatientImagingPreparation caseId={persistedCaseId} locale={locale} />
              <PatientPathologyPreparation caseId={persistedCaseId} locale={locale} />
            </section>
          ) : null}

          {onOpenClassicPreparation !== undefined ? (
            <div className="flex justify-end">
              <Button onClick={onOpenClassicPreparation} size="sm" type="button" variant="outline">
                {zh ? '前往经典影像/病理批量准备面板' : 'Open Classic Imaging/Pathology Preparation'}
              </Button>
            </div>
          ) : null}
        </TabsContent>
      </Tabs>
    </div>
  )
}
