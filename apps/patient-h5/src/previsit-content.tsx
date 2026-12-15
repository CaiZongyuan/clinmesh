import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import type {
  PrevisitAllergyStatus,
  PrevisitAssistInput,
  PrevisitAssistResponse,
  PrevisitChronicStatus,
  PrevisitContent as PrevisitWireContent,
  PrevisitDynamicFollowUpAnswer,
  PrevisitIntakeSubmitInput,
  PrevisitIntakeView,
  PrevisitRespondent,
  PrevisitVisualContent,
} from '@clinmesh/contracts/patient-channel'
import {
  PREVISIT_ALLERGIES,
  PREVISIT_CHRONIC_CONDITIONS,
  PREVISIT_DURATIONS,
  PREVISIT_PRE_MEDICATIONS,
  PREVISIT_REVISIT_ADHERENCE,
  PREVISIT_REVISIT_CHANGES,
  PREVISIT_REVISIT_NEEDS,
  PREVISIT_REVISIT_RED_FLAGS,
  PREVISIT_TIMINGS,
  explainPrevisitUserQuestion,
  findPrevisitComplaintOption,
  findPrevisitFollowUpOption,
  resolvePrevisitBodyPartLabels,
  resolvePrevisitDepartmentBlueprint,
  resolvePrevisitFollowUpGroups,
  resolvePrevisitSeverityLevel,
  screenPrevisitFreeTextRedFlags,
  type PrevisitAtlasView,
  type PrevisitFollowUpGroup,
} from '@clinmesh/contracts/previsit-visual-catalog'
import { BodyAtlas } from './body-atlas.tsx'
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  ClockIcon,
  HelpCircleIcon,
  LockIcon,
  MicIcon,
  SeverityFaceIcon,
  ShieldCheckIcon,
  UserIcon,
  UsersIcon,
} from './icons.tsx'

export interface PrevisitContentProps {
  readonly view: PrevisitIntakeView
  readonly busy: boolean
  readonly error: string
  readonly onSubmit: (input: PrevisitIntakeSubmitInput) => Promise<boolean>
  readonly onAssist?: (input: PrevisitAssistInput) => Promise<PrevisitAssistResponse | undefined>
}

interface InterjectTurn {
  readonly user: string
  readonly reply: string
  readonly source: 'llm' | 'rules'
}

interface SpeechRecognitionAlternativeLike {
  readonly transcript?: string
}

interface SpeechRecognitionResultLike {
  readonly [index: number]: SpeechRecognitionAlternativeLike | undefined
}

interface SpeechRecognitionEventLike {
  readonly results: ArrayLike<SpeechRecognitionResultLike>
}

interface SpeechRecognitionLike {
  lang: string
  interimResults: boolean
  maxAlternatives: number
  onresult: ((event: SpeechRecognitionEventLike) => void) | null
  onerror: (() => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionLike

function resolveSpeechRecognitionConstructor(): SpeechRecognitionConstructor | undefined {
  const host = globalThis as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructor
    webkitSpeechRecognition?: SpeechRecognitionConstructor
  }
  return host.SpeechRecognition ?? host.webkitSpeechRecognition
}

function toggleArrayItem(list: readonly string[], value: string): string[] {
  return list.includes(value) ? list.filter(item => item !== value) : [...list, value]
}

interface VisualDraftState {
  readonly respondent: PrevisitRespondent
  readonly selectedComplaints: readonly string[]
  readonly freeNote: string
  readonly selectedBodyParts: readonly string[]
  readonly bodyPartUnsure: boolean
  readonly severityScore: number
  readonly severityTouched: boolean
  readonly duration: string
  readonly timing: string
  readonly selectedQualities: readonly string[]
  readonly selectedFollowUps: readonly string[]
  readonly deniedFollowUpGroups: readonly string[]
  readonly dynamicFollowUpAnswers: readonly PrevisitDynamicFollowUpAnswer[]
  readonly dynamicDeniedSummaries: readonly string[]
  readonly allergyStatus: PrevisitAllergyStatus
  readonly selectedAllergies: readonly string[]
  readonly chronicStatus: PrevisitChronicStatus
  readonly selectedChronic: readonly string[]
  readonly preVisitMedication: string
  readonly menstrualNote: string
  readonly obstetricNote: string
  readonly revisitChange: string
  readonly revisitAdherence: string
  readonly revisitNeeds: readonly string[]
  readonly revisitRedFlags: readonly string[]
}

function hydrateDraftFromContent(
  respondent: PrevisitRespondent | null,
  content: PrevisitWireContent | null,
): VisualDraftState {
  const base: VisualDraftState = {
    respondent: respondent ?? 'self',
    selectedComplaints: [],
    freeNote: '',
    selectedBodyParts: [],
    bodyPartUnsure: false,
    severityScore: 5,
    severityTouched: false,
    duration: '',
    timing: '',
    selectedQualities: [],
    selectedFollowUps: [],
    deniedFollowUpGroups: [],
    dynamicFollowUpAnswers: [],
    dynamicDeniedSummaries: [],
    allergyStatus: 'unanswered',
    selectedAllergies: [],
    chronicStatus: 'unanswered',
    selectedChronic: [],
    preVisitMedication: '',
    menstrualNote: '',
    obstetricNote: '',
    revisitChange: '',
    revisitAdherence: '',
    revisitNeeds: [],
    revisitRedFlags: [],
  }
  if (content === null) return base
  if (content.kind === 'placeholder-v1') {
    const mergedNote = [content.chiefComplaint.trim(), content.supplementalNotes?.trim() ?? '']
      .filter(text => text.length > 0)
      .join('；')
    return { ...base, freeNote: mergedNote }
  }
  return {
    respondent: respondent ?? 'self',
    selectedComplaints: [...content.selectedComplaints],
    freeNote: content.freeNote ?? '',
    selectedBodyParts: [...content.selectedBodyParts],
    bodyPartUnsure: content.bodyPartUnsure === true,
    severityScore: content.severityScore ?? 5,
    severityTouched: content.severityScore !== undefined,
    duration: content.duration ?? '',
    timing: content.timing ?? '',
    selectedQualities: [...content.selectedQualities],
    selectedFollowUps: [...content.selectedFollowUps],
    deniedFollowUpGroups: [...content.deniedFollowUpGroups],
    dynamicFollowUpAnswers: [...content.dynamicFollowUpAnswers],
    dynamicDeniedSummaries: [...content.dynamicDeniedSummaries],
    allergyStatus: content.allergyStatus,
    selectedAllergies: [...content.selectedAllergies],
    chronicStatus: content.chronicStatus,
    selectedChronic: [...content.selectedChronic],
    preVisitMedication: content.preVisitMedication ?? '',
    menstrualNote: content.menstrualNote ?? '',
    obstetricNote: content.obstetricNote ?? '',
    revisitChange: content.revisitChange ?? '',
    revisitAdherence: content.revisitAdherence ?? '',
    revisitNeeds: [...content.revisitNeeds],
    revisitRedFlags: [...content.revisitRedFlags],
  }
}

export function PrevisitContent({
  view,
  busy,
  error,
  onSubmit,
  onAssist,
}: PrevisitContentProps) {
  const blueprint = useMemo(
    () => resolvePrevisitDepartmentBlueprint(view.context.departmentId, view.context.departmentNameZh),
    [view.context.departmentId, view.context.departmentNameZh],
  )
  const isRevisit = view.context.visitKind === 'revisit'
  const showFemaleSpecialistSection = view.context.sex === 'female'
    && (view.context.ageBand === 'adult' || view.context.ageBand === 'adolescent')

  const [editing, setEditing] = useState(false)
  const [largeFont, setLargeFont] = useState(false)
  const [step, setStep] = useState<1 | 2 | 3 | 4 | 5>(1)
  const [atlasView, setAtlasView] = useState<PrevisitAtlasView>(blueprint.defaultMapView)
  const [draft, setDraft] = useState<VisualDraftState>(() => hydrateDraftFromContent(view.respondent, view.content))
  const [localError, setLocalError] = useState('')

  // Step 4 AI-enhanced dynamic follow-up cards & nonlinear interjection state
  const [aiGroups, setAiGroups] = useState<readonly PrevisitFollowUpGroup[] | undefined>(undefined)
  const [aiFollowUpsSource, setAiFollowUpsSource] = useState<'llm' | 'rules'>('rules')
  const [loadingFollowUps, setLoadingFollowUps] = useState(false)
  const [interjectInput, setInterjectInput] = useState('')
  const [interjectBusy, setInterjectBusy] = useState(false)
  const [interjectMessages, setInterjectMessages] = useState<readonly InterjectTurn[]>([])
  const [assistRedFlags, setAssistRedFlags] = useState<readonly string[]>([])

  // Optional browser-native Web Speech dictation (rendered only when browser actually supports it)
  const speechCtor = useMemo(() => resolveSpeechRecognitionConstructor(), [])
  const recognitionRef = useRef<SpeechRecognitionLike | undefined>(undefined)
  const [listening, setListening] = useState(false)

  const lastFollowUpQueryKeyRef = useRef('')

  const subjectPronoun = draft.respondent === 'family' ? '患者' : '您'
  const showReceipt = view.status === 'submitted' && !editing

  const ruleFollowUpGroups = useMemo(
    () => resolvePrevisitFollowUpGroups(blueprint, draft.selectedComplaints, draft.selectedBodyParts),
    [blueprint, draft.selectedComplaints, draft.selectedBodyParts],
  )
  const activeFollowUpGroups: readonly PrevisitFollowUpGroup[] = aiGroups ?? ruleFollowUpGroups

  // Fetch Step 4 dynamic AI follow-up cards on entering Step 4 (seamless instant rule baseline + LLM upgrade)
  const followUpQueryKey = useMemo(
    () => JSON.stringify({
      dept: view.context.departmentId,
      r: draft.respondent,
      c: draft.selectedComplaints,
      p: draft.selectedBodyParts,
      s: draft.severityTouched ? draft.severityScore : undefined,
      d: draft.duration,
      t: draft.timing,
      q: draft.selectedQualities,
    }),
    [
      view.context.departmentId,
      draft.respondent,
      draft.selectedComplaints,
      draft.selectedBodyParts,
      draft.severityTouched,
      draft.severityScore,
      draft.duration,
      draft.timing,
      draft.selectedQualities,
    ],
  )

  useEffect(() => {
    if (isRevisit || showReceipt || step !== 4 || onAssist === undefined) return
    if (lastFollowUpQueryKeyRef.current === followUpQueryKey) return
    lastFollowUpQueryKeyRef.current = followUpQueryKey
    let cancelled = false
    setAiGroups(undefined)
    setAiFollowUpsSource('rules')
    setLoadingFollowUps(true)
    void onAssist({
      mode: 'followups',
      respondent: draft.respondent,
      selectedComplaints: [...draft.selectedComplaints],
      selectedBodyParts: [...draft.selectedBodyParts],
      ...(draft.severityTouched ? { severityScore: draft.severityScore } : {}),
      ...(draft.duration ? { duration: draft.duration } : {}),
      ...(draft.timing ? { timing: draft.timing } : {}),
      selectedQualities: [...draft.selectedQualities],
      ...(draft.freeNote.trim().length > 0 ? { freeNote: draft.freeNote.trim() } : {}),
    }).then((response) => {
      if (cancelled || response === undefined) return
      if (response.groups !== undefined && response.groups.length > 0) {
        setAiGroups(response.groups)
        setAiFollowUpsSource(response.source)
      }
      if (response.redFlags.length > 0) {
        setAssistRedFlags(prev => [...new Set([...prev, ...response.redFlags])])
      }
    }).finally(() => {
      if (!cancelled) setLoadingFollowUps(false)
    })
    return () => { cancelled = true }
  }, [
    isRevisit,
    showReceipt,
    step,
    onAssist,
    followUpQueryKey,
    draft.respondent,
    draft.selectedComplaints,
    draft.selectedBodyParts,
    draft.severityTouched,
    draft.severityScore,
    draft.duration,
    draft.timing,
    draft.selectedQualities,
    draft.freeNote,
  ])

  useEffect(() => () => {
    recognitionRef.current?.stop()
  }, [])

  // Real-time local + AI red-flag evaluation for immediate patient safety melt-down banner
  const liveRedFlags = useMemo(() => {
    const found = new Set<string>(assistRedFlags)
    for (const id of draft.selectedComplaints) {
      const option = findPrevisitComplaintOption(id)
      if (option?.redFlag) found.add(option.redFlagLabel ?? option.title)
    }
    for (const id of [...draft.selectedFollowUps, ...draft.revisitRedFlags]) {
      const option = findPrevisitFollowUpOption(id)
      if (option?.redFlag) found.add(option.redFlagLabel ?? option.title)
    }
    for (const dyn of draft.dynamicFollowUpAnswers) {
      if (dyn.redFlag) found.add(dyn.label)
    }
    if (draft.severityTouched && draft.severityScore >= 9) {
      found.add('极剧烈疼痛（≥9/10分）')
    }
    if (draft.freeNote.trim().length > 0) {
      for (const label of screenPrevisitFreeTextRedFlags(draft.freeNote)) {
        found.add(label)
      }
    }
    return [...found]
  }, [
    assistRedFlags,
    draft.selectedComplaints,
    draft.selectedFollowUps,
    draft.revisitRedFlags,
    draft.dynamicFollowUpAnswers,
    draft.severityTouched,
    draft.severityScore,
    draft.freeNote,
  ])

  function buildWireVisualContent(submittedEarly: boolean, finalStep: 1 | 2 | 3 | 4 | 5): PrevisitVisualContent {
    const trimmedNote = draft.freeNote.trim()
    const trimmedMenstrual = draft.menstrualNote.trim()
    const trimmedObstetric = draft.obstetricNote.trim()
    // Hard clinical invariant: NEVER coerce unanswered allergy/chronic into negative.
    return {
      kind: 'visual-v1',
      selectedComplaints: [...draft.selectedComplaints],
      ...(trimmedNote.length > 0 ? { freeNote: trimmedNote } : {}),
      selectedBodyParts: [...draft.selectedBodyParts],
      ...(draft.bodyPartUnsure ? { bodyPartUnsure: true } : {}),
      ...(draft.severityTouched ? { severityScore: draft.severityScore } : {}),
      ...(draft.duration ? { duration: draft.duration } : {}),
      ...(draft.timing ? { timing: draft.timing } : {}),
      selectedQualities: [...draft.selectedQualities],
      selectedFollowUps: [...draft.selectedFollowUps],
      deniedFollowUpGroups: [...draft.deniedFollowUpGroups],
      dynamicFollowUpAnswers: [...draft.dynamicFollowUpAnswers],
      dynamicDeniedSummaries: [...draft.dynamicDeniedSummaries],
      allergyStatus: draft.allergyStatus,
      selectedAllergies: draft.allergyStatus === 'reported' ? [...draft.selectedAllergies] : [],
      chronicStatus: draft.chronicStatus,
      selectedChronic: draft.chronicStatus === 'reported' ? [...draft.selectedChronic] : [],
      ...(draft.preVisitMedication ? { preVisitMedication: draft.preVisitMedication } : {}),
      ...(trimmedMenstrual.length > 0 ? { menstrualNote: trimmedMenstrual } : {}),
      ...(trimmedObstetric.length > 0 ? { obstetricNote: trimmedObstetric } : {}),
      ...(draft.revisitChange ? { revisitChange: draft.revisitChange } : {}),
      ...(draft.revisitAdherence ? { revisitAdherence: draft.revisitAdherence } : {}),
      revisitNeeds: [...draft.revisitNeeds],
      revisitRedFlags: [...draft.revisitRedFlags],
      lastCompletedStep: finalStep,
      ...(submittedEarly ? { submittedEarly: true } : {}),
    }
  }

  async function submitVisual(submittedEarly: boolean) {
    const content = buildWireVisualContent(submittedEarly, isRevisit ? 1 : step)
    if (!submittedEarly) {
      const hasSignal = isRevisit
        ? (
          Boolean(content.revisitChange)
          || Boolean(content.revisitAdherence)
          || content.revisitNeeds.length > 0
          || content.revisitRedFlags.length > 0
          || Boolean(content.freeNote)
        )
        : (
          content.selectedComplaints.length > 0
          || content.selectedBodyParts.length > 0
          || Boolean(content.freeNote)
        )
      if (!hasSignal) {
        setLocalError(`请至少点选一项${subjectPronoun}的不适或填写一句说明，也可以直接点击「先提交，进诊室当面说」。`)
        return
      }
    }
    setLocalError('')
    const ok = await onSubmit({
      action: 'submit',
      expectedRevision: view.revision,
      respondent: draft.respondent,
      content,
    })
    if (ok) {
      setEditing(false)
    }
  }

  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (isRevisit || step === 5) {
      void submitVisual(false)
    } else {
      goNextStep()
    }
  }

  function goNextStep() {
    if (step === 1 && draft.selectedComplaints.length === 0 && draft.freeNote.trim().length === 0) {
      setLocalError(`请先点选一项${subjectPronoun}最主要的不适（或写一句补充说明），也可以直接点底部「先提交，进诊室当面说」。`)
      return
    }
    setLocalError('')
    setStep(prev => (prev < 5 ? ((prev + 1) as 1 | 2 | 3 | 4 | 5) : prev))
    window.scrollTo?.(0, 0)
  }

  function goPrevStep() {
    setLocalError('')
    setStep(prev => (prev > 1 ? ((prev - 1) as 1 | 2 | 3 | 4 | 5) : prev))
    window.scrollTo?.(0, 0)
  }

  function toggleVoiceDictation() {
    if (speechCtor === undefined || busy) return
    if (listening) {
      recognitionRef.current?.stop()
      setListening(false)
      return
    }
    try {
      const recognition = new speechCtor()
      recognition.lang = 'zh-CN'
      recognition.interimResults = false
      recognition.maxAlternatives = 1
      recognition.onresult = (event) => {
        const parts: string[] = []
        for (let i = 0; i < event.results.length; i += 1) {
          const text = event.results[i]?.[0]?.transcript?.trim()
          if (text) parts.push(text)
        }
        if (parts.length > 0) {
          const spoken = parts.join('，')
          setDraft(prev => ({
            ...prev,
            freeNote: prev.freeNote.trim().length > 0 ? `${prev.freeNote.trim()}；${spoken}` : spoken,
          }))
          setLocalError('')
        }
      }
      recognition.onerror = () => setListening(false)
      recognition.onend = () => setListening(false)
      recognitionRef.current = recognition
      setListening(true)
      recognition.start()
    } catch {
      setListening(false)
    }
  }

  async function handleSendInterject() {
    const trimmed = interjectInput.trim()
    if (!trimmed || interjectBusy || busy) return
    setInterjectBusy(true)
    setInterjectInput('')
    try {
      const response = onAssist === undefined
        ? undefined
        : await onAssist({
          mode: 'interject',
          respondent: draft.respondent,
          selectedComplaints: [...draft.selectedComplaints],
          selectedBodyParts: [...draft.selectedBodyParts],
          ...(draft.severityTouched ? { severityScore: draft.severityScore } : {}),
          ...(draft.duration ? { duration: draft.duration } : {}),
          ...(draft.timing ? { timing: draft.timing } : {}),
          selectedQualities: [...draft.selectedQualities],
          ...(draft.freeNote.trim().length > 0 ? { freeNote: draft.freeNote.trim() } : {}),
          message: trimmed,
        })
      const fallback = explainPrevisitUserQuestion(trimmed, subjectPronoun)
      const reply = response?.explanation ?? fallback.explanation
      const noteToAppend = response !== undefined
        ? (response.capturedNote?.trim() ?? '')
        : fallback.capturedNote
      const source: 'llm' | 'rules' = response?.source ?? 'rules'
      setInterjectMessages(prev => [...prev, { user: trimmed, reply, source }])
      if (noteToAppend.length > 0) {
        setDraft(prev => ({
          ...prev,
          freeNote: prev.freeNote.trim().length > 0
            ? (prev.freeNote.includes(noteToAppend) ? prev.freeNote : `${prev.freeNote.trim()}；${noteToAppend}`)
            : noteToAppend,
        }))
      }
      if (response && response.redFlags.length > 0) {
        setAssistRedFlags(prev => [...new Set([...prev, ...response.redFlags])])
      }
    } finally {
      setInterjectBusy(false)
    }
  }

  function handleToggleFollowUpOption(group: PrevisitFollowUpGroup, optionId: string) {
    const option = group.options.find(item => item.id === optionId)
    if (option === undefined) return
    const isDynamic = option.id.startsWith('ai_')
    setDraft((prev) => {
      const nextDeniedGroups = prev.deniedFollowUpGroups.filter(id => id !== group.id)
      const nextDynamicDenied = prev.dynamicDeniedSummaries.filter(text => text !== group.deniedSummary)
      if (isDynamic) {
        const exists = prev.dynamicFollowUpAnswers.some(item => item.id === option.id)
        const nextDynamicAnswers = exists
          ? prev.dynamicFollowUpAnswers.filter(item => item.id !== option.id)
          : [
              ...prev.dynamicFollowUpAnswers,
              {
                id: option.id,
                label: option.redFlag && option.redFlagLabel ? option.redFlagLabel : option.title,
                ...(option.redFlag ? { redFlag: true } : {}),
                ...(option.familyHistory ? { familyHistory: true } : {}),
              },
            ]
        return {
          ...prev,
          deniedFollowUpGroups: nextDeniedGroups,
          dynamicDeniedSummaries: nextDynamicDenied,
          dynamicFollowUpAnswers: nextDynamicAnswers,
        }
      }
      return {
        ...prev,
        deniedFollowUpGroups: nextDeniedGroups,
        dynamicDeniedSummaries: nextDynamicDenied,
        selectedFollowUps: toggleArrayItem(prev.selectedFollowUps, option.id),
      }
    })
  }

  function handleDenyFollowUpGroup(group: PrevisitFollowUpGroup) {
    const groupOptionIds = new Set(group.options.map(item => item.id))
    const isDynamicGroup = group.id.startsWith('ai_')
    setDraft((prev) => {
      const alreadyDenied = isDynamicGroup
        ? prev.dynamicDeniedSummaries.includes(group.deniedSummary)
        : prev.deniedFollowUpGroups.includes(group.id)
      if (alreadyDenied) {
        return {
          ...prev,
          deniedFollowUpGroups: prev.deniedFollowUpGroups.filter(id => id !== group.id),
          dynamicDeniedSummaries: prev.dynamicDeniedSummaries.filter(text => text !== group.deniedSummary),
        }
      }
      return {
        ...prev,
        selectedFollowUps: prev.selectedFollowUps.filter(id => !groupOptionIds.has(id)),
        dynamicFollowUpAnswers: prev.dynamicFollowUpAnswers.filter(item => !groupOptionIds.has(item.id)),
        deniedFollowUpGroups: isDynamicGroup
          ? prev.deniedFollowUpGroups
          : [...prev.deniedFollowUpGroups, group.id],
        dynamicDeniedSummaries: isDynamicGroup
          ? [...prev.dynamicDeniedSummaries, group.deniedSummary]
          : prev.dynamicDeniedSummaries,
      }
    })
  }

  const progressPct: 20 | 40 | 60 | 80 | 100 = showReceipt
    ? 100
    : isRevisit
      ? 100
      : ((step * 20) as 20 | 40 | 60 | 80 | 100)

  const remainSeconds = showReceipt
    ? 0
    : isRevisit
      ? 20
      : [75, 60, 45, 30, 15][step - 1] ?? 15

  const phoneHeader = (
    <header className="cm-phone-head">
      <div className="cm-progress-rail" aria-hidden="true">
        <div className="cm-progress-rail-fill" data-progress={progressPct} />
      </div>
      <div className="cm-head-inner">
        <div className="cm-head-top">
          <div className="cm-brand-strip">
            <span className="cm-brand-title">诊前预问诊</span>
            <span className="cm-badge cm-badge-info">{view.context.departmentNameZh}</span>
            <span className={`cm-badge${isRevisit ? ' cm-badge-ok' : ''}`}>
              {isRevisit ? '复诊极速' : '初诊'}
            </span>
          </div>
          <div className="cm-head-tools">
            <button
              type="button"
              className={`cm-scale-toggle${largeFont ? ' is-active' : ''}`}
              aria-pressed={largeFont}
              onClick={() => setLargeFont(prev => !prev)}
            >
              {largeFont ? '大字 125%' : '大字'}
            </button>
            <span className="cm-badge">
              <LockIcon />
              <span>零档案回显</span>
            </span>
          </div>
        </div>
        <div className="cm-step-meta">
          <div className="cm-step-left">
            {!isRevisit && (
              <span className="cm-step-dots" aria-hidden="true">
                {([1, 2, 3, 4, 5] as const).map(n => (
                  <span
                    key={n}
                    className={`cm-step-dot${showReceipt || n < step ? ' is-done' : ''}${!showReceipt && n === step ? ' is-current' : ''}`}
                  />
                ))}
              </span>
            )}
            <span>
              {showReceipt
                ? '已提交给接诊医生'
                : (isRevisit ? '复诊 1 屏完成' : `第 ${step} / 5 步`)}
            </span>
          </div>
          <span className="cm-step-time">
            <ClockIcon />
            <span>{remainSeconds > 0 ? `约还需 ${remainSeconds} 秒` : '已同步医生'}</span>
          </span>
        </div>
      </div>
    </header>
  )

  if (showReceipt) {
    const receiptPronoun = view.respondent === 'family' ? '患者' : '您'
    return (
      <article className="cm-phone" data-scale={largeFont ? '1.25' : '1'} aria-label="预问诊提交回执">
        {phoneHeader}
        <div className="cm-phone-body">
          <div className="cm-receipt-hero">
            <div className="cm-receipt-icon">
              <ShieldCheckIcon />
            </div>
            <h1>已提交给接诊医生</h1>
            <p className="cm-lead">
              医生点击接诊后即可直接看到本次诊前摘要与待补问清单，进诊室无需从头复述。
            </p>
          </div>

          {view.redFlags.length > 0 && (
            <div className="cm-redflag-banner" role="alert">
              <div className="cm-redflag-head">
                <AlertTriangleIcon />
                <span>请立即前往分诊台或急诊就医，不要等待线上反馈</span>
              </div>
              <p className="cm-redflag-body">
                如{receiptPronoun}当前有「{view.redFlags.join('、')}」等急危不适，请立刻现场告知分诊护士优先处理。
              </p>
            </div>
          )}

          <div className="cm-receipt-card">
            <div className="cm-receipt-row">
              <strong>填写人：</strong>
              <span>{view.respondent === 'family' ? '家属代填' : '本人填写'}</span>
            </div>
            {view.summary && (
              <p className="cm-receipt-summary">{view.summary}</p>
            )}
          </div>

          <p className="cm-privacy-note">
            医生接诊后本次链接将自动锁定；本页不回显患者姓名或院内既往病历，防止链接转发泄露隐私。
          </p>

          {error && <p className="cm-alert-error" role="alert">{error}</p>}

          <div className="cm-actions">
            <button
              type="button"
              className="cm-btn cm-btn-secondary"
              disabled={busy}
              onClick={() => {
                setDraft(hydrateDraftFromContent(view.respondent, view.content))
                setStep(1)
                setLocalError('')
                setEditing(true)
              }}
            >
              修改后重新提交
            </button>
          </div>
        </div>
      </article>
    )
  }

  const displayedError = localError || error
  const severityInfo = resolvePrevisitSeverityLevel(draft.severityScore)
  const selectedPartLabels = resolvePrevisitBodyPartLabels(draft.selectedBodyParts)

  const respondentToggle = (
    <div className="cm-segmented cm-seg-2" role="group" aria-label="填写人身份">
      <button
        type="button"
        className={`cm-seg-item${draft.respondent === 'self' ? ' is-active' : ''}`}
        aria-pressed={draft.respondent === 'self'}
        disabled={busy}
        onClick={() => setDraft(prev => ({ ...prev, respondent: 'self' }))}
      >
        <UserIcon />
        <span>本人填写</span>
      </button>
      <button
        type="button"
        className={`cm-seg-item${draft.respondent === 'family' ? ' is-active' : ''}`}
        aria-pressed={draft.respondent === 'family'}
        disabled={busy}
        onClick={() => setDraft(prev => ({ ...prev, respondent: 'family' }))}
      >
        <UsersIcon />
        <span>家属代填</span>
      </button>
    </div>
  )

  const renderLiveRedFlagBanner = (withQuickSubmit: boolean) => (
    liveRedFlags.length > 0 ? (
      <div className="cm-redflag-banner" role="alert">
        <div className="cm-redflag-head">
          <AlertTriangleIcon />
          <span>急危红旗熔断：请立即告知分诊台或急诊</span>
        </div>
        <p className="cm-redflag-body">
          命中高危线索：{liveRedFlags.join('、')}。系统已中止后续繁琐提问并将候诊排位自动置顶，请勿干等。
        </p>
        {withQuickSubmit && (
          <button
            type="button"
            className="cm-btn cm-btn-danger"
            disabled={busy}
            onClick={() => { void submitVisual(true) }}
          >
            立即同步红旗预警给分诊与医生
          </button>
        )}
      </div>
    ) : null
  )

  return (
    <form
      className="cm-phone"
      data-scale={largeFont ? '1.25' : '1'}
      autoComplete="off"
      onSubmit={handleFormSubmit}
    >
      {phoneHeader}

      <div className="cm-phone-body">
        {isRevisit ? (
          <>
            <div>
              <h1>复诊快速核对</h1>
              <p className="cm-lead">
                花 20 秒点选近期情况，医生提前看摘要，进诊室直接聊调药或复查方案。
              </p>
            </div>

            {respondentToggle}

            <div className="cm-section">
              <div className="cm-sec-head">
                <span className="cm-sec-title">{subjectPronoun}近期整体症状变化</span>
                <span className="cm-sec-sub">单选</span>
              </div>
              <div className="cm-capsules">
                {PREVISIT_REVISIT_CHANGES.map((item) => {
                  const selected = draft.revisitChange === item
                  return (
                    <button
                      key={item}
                      type="button"
                      className={`cm-cap${selected ? ' is-selected' : ''}`}
                      aria-pressed={selected}
                      disabled={busy}
                      onClick={() => setDraft(prev => ({
                        ...prev,
                        revisitChange: prev.revisitChange === item ? '' : item,
                      }))}
                    >
                      {selected && <CheckIcon />}
                      <span>{item}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="cm-section">
              <div className="cm-sec-head">
                <span className="cm-sec-title">近期是否按时规律服药？</span>
                <span className="cm-sec-sub">单选</span>
              </div>
              <div className="cm-capsules">
                {PREVISIT_REVISIT_ADHERENCE.map((item) => {
                  const selected = draft.revisitAdherence === item
                  return (
                    <button
                      key={item}
                      type="button"
                      className={`cm-cap${selected ? ' is-selected' : ''}`}
                      aria-pressed={selected}
                      disabled={busy}
                      onClick={() => setDraft(prev => ({
                        ...prev,
                        revisitAdherence: prev.revisitAdherence === item ? '' : item,
                      }))}
                    >
                      {selected && <CheckIcon />}
                      <span>{item}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="cm-section">
              <div className="cm-sec-head">
                <span className="cm-sec-title">本次复诊最想解决什么？（可多选）</span>
              </div>
              <div className="cm-capsules">
                {PREVISIT_REVISIT_NEEDS.map((item) => {
                  const selected = draft.revisitNeeds.includes(item)
                  return (
                    <button
                      key={item}
                      type="button"
                      className={`cm-cap${selected ? ' is-selected' : ''}`}
                      aria-pressed={selected}
                      disabled={busy}
                      onClick={() => setDraft(prev => ({
                        ...prev,
                        revisitNeeds: toggleArrayItem(prev.revisitNeeds, item),
                      }))}
                    >
                      {selected && <CheckIcon />}
                      <span>{item}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="cm-section">
              <div className="cm-sec-head">
                <span className="cm-sec-title">近期有没有新出现以下急危情况？</span>
                <span className="cm-sec-sub">如无请留空</span>
              </div>
              <div className="cm-grid cm-grid-1">
                {PREVISIT_REVISIT_RED_FLAGS.map((option) => {
                  const selected = draft.revisitRedFlags.includes(option.id)
                  return (
                    <button
                      key={option.id}
                      type="button"
                      className={`cm-tile cm-tile-danger${selected ? ' is-selected' : ''}`}
                      aria-pressed={selected}
                      disabled={busy}
                      onClick={() => setDraft(prev => ({
                        ...prev,
                        revisitRedFlags: toggleArrayItem(prev.revisitRedFlags, option.id),
                      }))}
                    >
                      <div className="cm-tile-head">
                        <span className="cm-tile-title">{option.title}</span>
                        {selected && <span className="cm-tile-check"><CheckIcon /></span>}
                      </div>
                      <span className="cm-tile-desc">{option.desc}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            {renderLiveRedFlagBanner(false)}

            <div className="cm-section">
              <div className="cm-sec-head">
                <label className="cm-sec-title" htmlFor="previsit-revisit-note">
                  居家监测数值或补充说明（选填）
                </label>
                <span className="cm-sec-sub">请勿输身份证号</span>
              </div>
              <textarea
                id="previsit-revisit-note"
                className="cm-textarea"
                maxLength={1000}
                disabled={busy}
                placeholder={`例如：近期居家血压 132/80，药快吃完了想续方`}
                value={draft.freeNote}
                onChange={(event) => {
                  const nextValue = event.currentTarget.value
                  setDraft(prev => ({ ...prev, freeNote: nextValue }))
                }}
              />
            </div>

            {displayedError && <p className="cm-alert-error" role="alert">{displayedError}</p>}

            <div className="cm-actions">
              <button type="submit" className="cm-btn cm-btn-primary" disabled={busy}>
                {busy ? '正在同步给医生…' : '确认提交给医生'}
              </button>
              <button
                type="button"
                className="cm-btn cm-btn-ghost"
                disabled={busy}
                onClick={() => { void submitVisual(true) }}
              >
                先提交，进诊室当面说
              </button>
            </div>
          </>
        ) : (
          <>
            {step === 1 && (
              <>
                <div>
                  <h1>花 1 分钟点选病情，少重复问话</h1>
                  <p className="cm-lead">
                    免登录、不回显个人档案，已按{view.context.departmentNameZh}前置常见症状。
                  </p>
                </div>

                {respondentToggle}

                <div className="cm-section">
                  <div className="cm-sec-head">
                    <span className="cm-sec-title">{subjectPronoun}今天最主要的不适？（可多选）</span>
                    <span className="cm-sec-sub">{view.context.departmentNameZh}常见</span>
                  </div>
                  <div className="cm-grid cm-grid-2">
                    {blueprint.complaints.map((option) => {
                      const selected = draft.selectedComplaints.includes(option.id)
                      return (
                        <button
                          key={option.id}
                          type="button"
                          className={`cm-tile${option.redFlag ? ' cm-tile-danger' : ''}${selected ? ' is-selected' : ''}`}
                          aria-pressed={selected}
                          disabled={busy}
                          onClick={() => {
                            setLocalError('')
                            setDraft(prev => ({
                              ...prev,
                              selectedComplaints: toggleArrayItem(prev.selectedComplaints, option.id),
                            }))
                          }}
                        >
                          <div className="cm-tile-head">
                            <span className="cm-tile-title">{option.title}</span>
                            {selected && <span className="cm-tile-check"><CheckIcon /></span>}
                          </div>
                          <span className="cm-tile-desc">{option.desc}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>

                {renderLiveRedFlagBanner(true)}

                <div className="cm-section">
                  <div className="cm-sec-head">
                    <label className="cm-sec-title" htmlFor="previsit-free-note">
                      补充说明（选填）
                    </label>
                    <span className="cm-sec-sub">请勿输身份证号</span>
                  </div>
                  {speechCtor !== undefined && (
                    <button
                      type="button"
                      className={`cm-voice-btn${listening ? ' is-listening' : ''}`}
                      disabled={busy}
                      onClick={toggleVoiceDictation}
                    >
                      <MicIcon />
                      <span>{listening ? '正在听写，点此结束…' : '语音口述转文字'}</span>
                    </button>
                  )}
                  <textarea
                    id="previsit-free-note"
                    className="cm-textarea"
                    maxLength={1000}
                    disabled={busy}
                    placeholder={`如：${subjectPronoun}什么时候开始的、活动后有没有加重或外院查过什么指标…`}
                    value={draft.freeNote}
                    onChange={(event) => {
                      const nextValue = event.currentTarget.value
                      setLocalError('')
                      setDraft(prev => ({ ...prev, freeNote: nextValue }))
                    }}
                  />
                </div>

                {displayedError && <p className="cm-alert-error" role="alert">{displayedError}</p>}

                <div className="cm-actions">
                  <button
                    type="button"
                    className="cm-btn cm-btn-primary"
                    disabled={busy}
                    onClick={goNextStep}
                  >
                    <span>下一步：点选不适部位</span>
                    <ArrowRightIcon />
                  </button>
                  <button
                    type="button"
                    className="cm-btn cm-btn-ghost"
                    disabled={busy}
                    onClick={() => { void submitVisual(true) }}
                  >
                    先提交，进诊室当面说
                  </button>
                </div>
              </>
            )}

            {step === 2 && (
              <>
                <div>
                  <h1>点选{subjectPronoun}最不舒服的部位</h1>
                  <p className="cm-lead">
                    可直接点人体轮廓热区，或点两侧引线标签多选；已标清左右方位。
                  </p>
                </div>

                <BodyAtlas
                  view={atlasView}
                  selectedParts={draft.selectedBodyParts}
                  unsure={draft.bodyPartUnsure}
                  disabled={busy}
                  onViewChange={setAtlasView}
                  onTogglePart={partId => setDraft(prev => ({
                    ...prev,
                    bodyPartUnsure: false,
                    selectedBodyParts: toggleArrayItem(prev.selectedBodyParts, partId),
                  }))}
                  onToggleUnsure={() => setDraft(prev => ({
                    ...prev,
                    bodyPartUnsure: !prev.bodyPartUnsure,
                    selectedBodyParts: !prev.bodyPartUnsure ? [] : prev.selectedBodyParts,
                  }))}
                />

                {displayedError && <p className="cm-alert-error" role="alert">{displayedError}</p>}

                <div className="cm-actions">
                  <div className="cm-btn-row">
                    <button type="button" className="cm-btn cm-btn-secondary" disabled={busy} onClick={goPrevStep}>
                      <ArrowLeftIcon />
                      <span>上一步</span>
                    </button>
                    <button type="button" className="cm-btn cm-btn-primary" disabled={busy} onClick={goNextStep}>
                      <span>确定部位，下一步</span>
                      <ArrowRightIcon />
                    </button>
                  </div>
                  <button
                    type="button"
                    className="cm-btn cm-btn-ghost"
                    disabled={busy}
                    onClick={() => { void submitVisual(true) }}
                  >
                    先提交，进诊室当面说
                  </button>
                </div>
              </>
            )}

            {step === 3 && (
              <>
                <div>
                  <h1>有多难受？持续多久了？</h1>
                  <p className="cm-lead">
                    拖滑块、点胶囊一屏收敛，不需要费劲回忆精确钟点。
                  </p>
                </div>

                <div className="cm-sev-box">
                  <div className="cm-sev-head">
                    <div className="cm-sev-face" data-tier={severityInfo.tier}>
                      <SeverityFaceIcon tier={severityInfo.tier} />
                    </div>
                    <div className="cm-sev-meta">
                      <div className="cm-sev-score" data-tier={severityInfo.tier}>
                        {draft.severityScore} / 10 分 · {severityInfo.label}
                      </div>
                      <div className="cm-sev-desc">{severityInfo.desc}</div>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={10}
                    step={1}
                    aria-label="不适严重程度评分（0到10分）"
                    className="cm-sev-range"
                    disabled={busy}
                    value={draft.severityScore}
                    onChange={(event) => {
                      const nextScore = Number(event.currentTarget.value)
                      setDraft(prev => ({
                        ...prev,
                        severityScore: nextScore,
                        severityTouched: true,
                      }))
                    }}
                  />
                  <div className="cm-sev-ticks" aria-hidden="true">
                    <span>0 无痛</span>
                    <span>3 轻度</span>
                    <span>6 中度</span>
                    <span>8 重度</span>
                    <span>10 剧痛</span>
                  </div>
                </div>

                {renderLiveRedFlagBanner(true)}

                <div className="cm-section">
                  <div className="cm-sec-head">
                    <span className="cm-sec-title">{subjectPronoun}这种情况持续多久了？</span>
                  </div>
                  <div className="cm-capsules">
                    {PREVISIT_DURATIONS.map((item) => {
                      const selected = draft.duration === item
                      return (
                        <button
                          key={item}
                          type="button"
                          className={`cm-cap${selected ? ' is-selected' : ''}`}
                          aria-pressed={selected}
                          disabled={busy}
                          onClick={() => setDraft(prev => ({
                            ...prev,
                            duration: prev.duration === item ? '' : item,
                          }))}
                        >
                          {selected && <CheckIcon />}
                          <span>{item}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div className="cm-section">
                  <div className="cm-sec-head">
                    <span className="cm-sec-title">什么情况下更容易加重？</span>
                    <span className="cm-sec-sub">选填</span>
                  </div>
                  <div className="cm-capsules">
                    {PREVISIT_TIMINGS.map((item) => {
                      const selected = draft.timing === item
                      return (
                        <button
                          key={item}
                          type="button"
                          className={`cm-cap${selected ? ' is-selected' : ''}`}
                          aria-pressed={selected}
                          disabled={busy}
                          onClick={() => setDraft(prev => ({
                            ...prev,
                            timing: prev.timing === item ? '' : item,
                          }))}
                        >
                          {selected && <CheckIcon />}
                          <span>{item}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div className="cm-section">
                  <div className="cm-sec-head">
                    <span className="cm-sec-title">{subjectPronoun}更像哪种感觉？（大白话对照）</span>
                  </div>
                  <div className="cm-grid cm-grid-2">
                    {blueprint.qualities.map((option) => {
                      const selected = draft.selectedQualities.includes(option.id)
                      return (
                        <button
                          key={option.id}
                          type="button"
                          className={`cm-tile${selected ? ' is-selected' : ''}`}
                          aria-pressed={selected}
                          disabled={busy}
                          onClick={() => setDraft(prev => ({
                            ...prev,
                            selectedQualities: option.id === 'unsure'
                              ? (prev.selectedQualities.includes('unsure') ? [] : ['unsure'])
                              : toggleArrayItem(
                                prev.selectedQualities.filter(item => item !== 'unsure'),
                                option.id,
                              ),
                          }))}
                        >
                          <div className="cm-tile-head">
                            <span className="cm-tile-title">{option.title}</span>
                            {selected && <span className="cm-tile-check"><CheckIcon /></span>}
                          </div>
                          <span className="cm-tile-desc">{option.desc}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>

                {displayedError && <p className="cm-alert-error" role="alert">{displayedError}</p>}

                <div className="cm-actions">
                  <div className="cm-btn-row">
                    <button type="button" className="cm-btn cm-btn-secondary" disabled={busy} onClick={goPrevStep}>
                      <ArrowLeftIcon />
                      <span>上一步</span>
                    </button>
                    <button type="button" className="cm-btn cm-btn-primary" disabled={busy} onClick={goNextStep}>
                      <span>下一步：关键鉴别追问</span>
                      <ArrowRightIcon />
                    </button>
                  </div>
                  <button
                    type="button"
                    className="cm-btn cm-btn-ghost"
                    disabled={busy}
                    onClick={() => { void submitVisual(true) }}
                  >
                    先提交，进诊室当面说
                  </button>
                </div>
              </>
            )}

            {step === 4 && (
              <>
                <div>
                  <div className="cm-sec-head">
                    <h1>医生重点鉴别追问</h1>
                    {aiFollowUpsSource === 'llm' && (
                      <span className="cm-badge cm-badge-info">AI 动态出题</span>
                    )}
                    {loadingFollowUps && (
                      <span className="cm-sec-sub">正在结合部位细化…</span>
                    )}
                  </div>
                  <p className="cm-lead">
                    围绕「{selectedPartLabels.length > 0 ? selectedPartLabels.join('、') : view.context.departmentNameZh}」只追问关键 1～2 组；都没有请点「以上都没有」。
                  </p>
                </div>

                {renderLiveRedFlagBanner(true)}

                {activeFollowUpGroups.map((group) => {
                  const isDynamicGroup = group.id.startsWith('ai_')
                  const denied = isDynamicGroup
                    ? draft.dynamicDeniedSummaries.includes(group.deniedSummary)
                    : draft.deniedFollowUpGroups.includes(group.id)
                  return (
                    <div key={group.id} className="cm-section">
                      <div className="cm-sec-head">
                        <span className="cm-sec-title">{group.title}</span>
                      </div>
                      <div className="cm-grid cm-grid-1">
                        {group.options.map((option) => {
                          const selected = option.id.startsWith('ai_')
                            ? draft.dynamicFollowUpAnswers.some(item => item.id === option.id)
                            : draft.selectedFollowUps.includes(option.id)
                          return (
                            <button
                              key={option.id}
                              type="button"
                              className={`cm-tile${option.redFlag ? ' cm-tile-danger' : ''}${selected ? ' is-selected' : ''}`}
                              aria-pressed={selected}
                              disabled={busy}
                              onClick={() => handleToggleFollowUpOption(group, option.id)}
                            >
                              <div className="cm-tile-head">
                                <span className="cm-tile-title">{option.title}</span>
                                {selected && <span className="cm-tile-check"><CheckIcon /></span>}
                              </div>
                              <span className="cm-tile-desc">{option.desc}</span>
                            </button>
                          )
                        })}
                      </div>
                      <div className="cm-deny-row">
                        <button
                          type="button"
                          className={`cm-cap${denied ? ' is-selected' : ''}`}
                          aria-pressed={denied}
                          disabled={busy}
                          onClick={() => handleDenyFollowUpGroup(group)}
                        >
                          {denied && <CheckIcon />}
                          <span>{group.denyLabel}</span>
                        </button>
                      </div>
                    </div>
                  )
                })}

                <div className="cm-interject-box">
                  <div className="cm-interject-head">
                    <HelpCircleIcon />
                    <span>看不懂某个词，或想顺手补一句？</span>
                  </div>
                  <div className="cm-interject-row">
                    <input
                      type="text"
                      maxLength={300}
                      className="cm-input"
                      aria-label="提问医学词汇或补充病情"
                      disabled={busy || interjectBusy}
                      placeholder={blueprint.interjectPlaceholder}
                      value={interjectInput}
                      onChange={event => setInterjectInput(event.currentTarget.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          void handleSendInterject()
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="cm-btn cm-btn-secondary cm-interject-send"
                      disabled={busy || interjectBusy || interjectInput.trim().length === 0}
                      onClick={() => { void handleSendInterject() }}
                    >
                      {interjectBusy ? '解答中…' : '发送'}
                    </button>
                  </div>
                  {interjectMessages.length > 0 && (
                    <div className="cm-interject-log" role="status">
                      {interjectMessages.map((turn, idx) => (
                        <div key={`${idx}-${turn.user}`} className="cm-interject-turn">
                          <div className="cm-interject-user">问：{turn.user}</div>
                          <div className="cm-interject-reply">{turn.reply}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {displayedError && <p className="cm-alert-error" role="alert">{displayedError}</p>}

                <div className="cm-actions">
                  <div className="cm-btn-row">
                    <button type="button" className="cm-btn cm-btn-secondary" disabled={busy} onClick={goPrevStep}>
                      <ArrowLeftIcon />
                      <span>上一步</span>
                    </button>
                    <button type="button" className="cm-btn cm-btn-primary" disabled={busy} onClick={goNextStep}>
                      <span>最后一步：安全底线</span>
                      <ArrowRightIcon />
                    </button>
                  </div>
                  <button
                    type="button"
                    className="cm-btn cm-btn-ghost"
                    disabled={busy}
                    onClick={() => { void submitVisual(true) }}
                  >
                    先提交，进诊室当面说
                  </button>
                </div>
              </>
            )}

            {step === 5 && (
              <>
                <div>
                  <h1>最后一步：用药安全底线</h1>
                  <p className="cm-lead">
                    点选过敏与慢病史，确保医生开药安全；没有请一键过，未勾选绝不脑补。
                  </p>
                </div>

                <div className="cm-section">
                  <div className="cm-sec-head">
                    <span className="cm-sec-title">{subjectPronoun}对哪些药物或食物过敏？</span>
                  </div>
                  <div className="cm-capsules">
                    <button
                      type="button"
                      className={`cm-cap${draft.allergyStatus === 'none-known' ? ' is-selected' : ''}`}
                      aria-pressed={draft.allergyStatus === 'none-known'}
                      disabled={busy}
                      onClick={() => setDraft(prev => ({
                        ...prev,
                        allergyStatus: prev.allergyStatus === 'none-known' ? 'unanswered' : 'none-known',
                        selectedAllergies: [],
                      }))}
                    >
                      {draft.allergyStatus === 'none-known' && <CheckIcon />}
                      <span>无已知药物过敏</span>
                    </button>
                    {PREVISIT_ALLERGIES.map((item) => {
                      const selected = draft.allergyStatus === 'reported' && draft.selectedAllergies.includes(item)
                      return (
                        <button
                          key={item}
                          type="button"
                          className={`cm-cap${selected ? ' is-selected' : ''}`}
                          aria-pressed={selected}
                          disabled={busy}
                          onClick={() => setDraft((prev) => {
                            const nextList = toggleArrayItem(prev.selectedAllergies, item)
                            return {
                              ...prev,
                              allergyStatus: nextList.length > 0 ? 'reported' : 'unanswered',
                              selectedAllergies: nextList,
                            }
                          })}
                        >
                          {selected && <CheckIcon />}
                          <span>{item}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div className="cm-section">
                  <div className="cm-sec-head">
                    <span className="cm-sec-title">既往慢病史（可多选）</span>
                  </div>
                  <div className="cm-capsules">
                    <button
                      type="button"
                      className={`cm-cap${draft.chronicStatus === 'none' ? ' is-selected' : ''}`}
                      aria-pressed={draft.chronicStatus === 'none'}
                      disabled={busy}
                      onClick={() => setDraft(prev => ({
                        ...prev,
                        chronicStatus: prev.chronicStatus === 'none' ? 'unanswered' : 'none',
                        selectedChronic: [],
                      }))}
                    >
                      {draft.chronicStatus === 'none' && <CheckIcon />}
                      <span>无上述慢病</span>
                    </button>
                    {PREVISIT_CHRONIC_CONDITIONS.map((item) => {
                      const selected = draft.chronicStatus === 'reported' && draft.selectedChronic.includes(item)
                      return (
                        <button
                          key={item}
                          type="button"
                          className={`cm-cap${selected ? ' is-selected' : ''}`}
                          aria-pressed={selected}
                          disabled={busy}
                          onClick={() => setDraft((prev) => {
                            const nextList = toggleArrayItem(prev.selectedChronic, item)
                            return {
                              ...prev,
                              chronicStatus: nextList.length > 0 ? 'reported' : 'unanswered',
                              selectedChronic: nextList,
                            }
                          })}
                        >
                          {selected && <CheckIcon />}
                          <span>{item}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div className="cm-section">
                  <div className="cm-sec-head">
                    <span className="cm-sec-title">来院前是否自行服药？</span>
                  </div>
                  <div className="cm-capsules">
                    {PREVISIT_PRE_MEDICATIONS.map((item) => {
                      const selected = draft.preVisitMedication === item
                      return (
                        <button
                          key={item}
                          type="button"
                          className={`cm-cap${selected ? ' is-selected' : ''}`}
                          aria-pressed={selected}
                          disabled={busy}
                          onClick={() => setDraft(prev => ({
                            ...prev,
                            preVisitMedication: prev.preVisitMedication === item ? '' : item,
                          }))}
                        >
                          {selected && <CheckIcon />}
                          <span>{item}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>

                {showFemaleSpecialistSection && (
                  <div className="cm-section">
                    <div className="cm-sec-head">
                      <span className="cm-sec-title">专科安全补充（选填，不适用可留空）</span>
                    </div>
                    <div className="cm-specialist-grid">
                      <input
                        type="text"
                        maxLength={300}
                        className="cm-input"
                        aria-label="月经史（选填）"
                        disabled={busy}
                        placeholder="月经史（如：末次月经时间、是否规律或已绝经）"
                        value={draft.menstrualNote}
                        onChange={(event) => {
                          const nextValue = event.currentTarget.value
                          setDraft(prev => ({ ...prev, menstrualNote: nextValue }))
                        }}
                      />
                      <input
                        type="text"
                        maxLength={300}
                        className="cm-input"
                        aria-label="孕产史（选填）"
                        disabled={busy}
                        placeholder="孕产史（如：是否处于妊娠/哺乳期）"
                        value={draft.obstetricNote}
                        onChange={(event) => {
                          const nextValue = event.currentTarget.value
                          setDraft(prev => ({ ...prev, obstetricNote: nextValue }))
                        }}
                      />
                    </div>
                  </div>
                )}

                {displayedError && <p className="cm-alert-error" role="alert">{displayedError}</p>}

                <div className="cm-actions">
                  <div className="cm-btn-row">
                    <button type="button" className="cm-btn cm-btn-secondary" disabled={busy} onClick={goPrevStep}>
                      <ArrowLeftIcon />
                      <span>上一步</span>
                    </button>
                    <button type="submit" className="cm-btn cm-btn-primary" disabled={busy}>
                      {busy ? '正在同步给医生…' : '确认提交给医生'}
                    </button>
                  </div>
                  <button
                    type="button"
                    className="cm-btn cm-btn-ghost"
                    disabled={busy}
                    onClick={() => { void submitVisual(true) }}
                  >
                    先提交，进诊室当面说
                  </button>
                  {editing && (
                    <button
                      type="button"
                      className="cm-btn cm-btn-ghost"
                      disabled={busy}
                      onClick={() => {
                        setLocalError('')
                        setEditing(false)
                      }}
                    >
                      取消修改
                    </button>
                  )}
                </div>
              </>
            )}
          </>
        )}
      </div>
    </form>
  )
}
