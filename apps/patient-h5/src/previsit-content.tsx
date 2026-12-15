import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import {
  PREVISIT_MAX_ATTACHMENTS,
  type PrevisitAgentFinding,
  type PrevisitAllergyStatus,
  type PrevisitAssistInput,
  type PrevisitAssistResponse,
  type PrevisitAttachmentKind,
  type PrevisitAttachmentRef,
  type PrevisitChronicStatus,
  type PrevisitContent as PrevisitWireContent,
  type PrevisitDynamicFollowUpAnswer,
  type PrevisitIntakeSubmitInput,
  type PrevisitIntakeView,
  type PrevisitRespondent,
  type PrevisitTranscriptEntry,
  type PrevisitVisualContent,
  type PrevisitWidget,
  type PrevisitWidgetKind,
} from '@clinmesh/contracts/patient-channel'
import {
  PREVISIT_REVISIT_CHANGES,
  explainPrevisitUserQuestion,
  findPrevisitComplaintOption,
  findPrevisitFollowUpOption,
  resolvePrevisitBodyPartLabels,
  resolvePrevisitComplaintLabels,
  resolvePrevisitDepartmentBlueprint,
  screenPrevisitFreeTextRedFlags,
} from '@clinmesh/contracts/previsit-visual-catalog'
import {
  PREVISIT_ATTACHMENT_KIND_META,
  formatAttachmentSize,
  preparePrevisitAttachmentFile,
} from './attachment-utils.ts'
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  CameraIcon,
  CheckIcon,
  ChevronDownIcon,
  FileTextIcon,
  MicIcon,
  PaperclipIcon,
  RefreshIcon,
  SendIcon,
  ShieldCheckIcon,
  SparklesIcon,
  UserIcon,
  UsersIcon,
  XIcon,
} from './icons.tsx'
import { PrevisitWidgetDeck, type PrevisitWidgetTurnSubmission } from './previsit-widgets.tsx'

export interface PrevisitContentProps {
  readonly view: PrevisitIntakeView
  readonly busy: boolean
  readonly error: string
  readonly onSubmit: (input: PrevisitIntakeSubmitInput) => Promise<boolean>
  readonly onAssist?: (input: PrevisitAssistInput) => Promise<PrevisitAssistResponse | undefined>
  readonly onRefreshQueue?: () => Promise<void>
  readonly onUploadAttachment?: (input: {
    readonly file: File
    readonly kind: PrevisitAttachmentKind
    readonly label?: string
  }) => Promise<boolean>
  readonly onDeleteAttachment?: (attachmentId: string) => Promise<boolean>
  readonly onLoadAttachmentPreview?: (attachmentId: string) => Promise<string | undefined>
}

interface StreamMessage {
  readonly id: string
  readonly role: 'ai' | 'user'
  readonly text: string
  readonly badge?: string
  readonly capturedNote?: boolean
}

type AgentPhase = 'opening' | 'active' | 'ready' | 'red_flag'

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
  readonly agentFindings: readonly PrevisitAgentFinding[]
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
    agentFindings: [],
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
    agentFindings: [...content.agentFindings],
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
  onRefreshQueue,
  onUploadAttachment,
  onDeleteAttachment,
  onLoadAttachmentPreview,
}: PrevisitContentProps) {
  const blueprint = useMemo(
    () => resolvePrevisitDepartmentBlueprint(view.context.departmentId, view.context.departmentNameZh),
    [view.context.departmentId, view.context.departmentNameZh],
  )
  const isRevisit = view.context.visitKind === 'revisit'

  const [editing, setEditing] = useState(false)
  const [largeFont, setLargeFont] = useState(false)
  const [queueCollapsed, setQueueCollapsed] = useState(false)
  const [queueRefreshing, setQueueRefreshing] = useState(false)
  const [draft, setDraft] = useState<VisualDraftState>(() => hydrateDraftFromContent(view.respondent, view.content))
  const [localError, setLocalError] = useState('')

  // Attachment upload & preview state (client-side EXIF-stripping compression + secure blob preview)
  const [attachSheetOpen, setAttachSheetOpen] = useState(false)
  const [uploadingAttachment, setUploadingAttachment] = useState(false)
  const [deletingAttachmentId, setDeletingAttachmentId] = useState<string | null>(null)
  const [previewUrls, setPreviewUrls] = useState<Record<string, string>>({})
  const [previewModalRef, setPreviewModalRef] = useState<PrevisitAttachmentRef | null>(null)
  const pendingAttachKindRef = useRef<PrevisitAttachmentKind>('lab-report')
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const previewUrlsRef = useRef<Record<string, string>>({})

  // Dynamic Agent Conversation State (zero hardcoded 5-step sequence)
  const [phase, setPhase] = useState<AgentPhase>('opening')
  const [turnNumber, setTurnNumber] = useState(0)
  const [messages, setMessages] = useState<readonly StreamMessage[]>([])
  const [activeWidgets, setActiveWidgets] = useState<readonly PrevisitWidget[]>([])
  const [deckKey, setDeckKey] = useState('deck-0')
  const [askedWidgetKinds, setAskedWidgetKinds] = useState<readonly PrevisitWidgetKind[]>([])
  const [agentThinking, setAgentThinking] = useState(false)
  const [assistRedFlags, setAssistRedFlags] = useState<readonly string[]>([])
  const [deckRedFlags, setDeckRedFlags] = useState<readonly string[]>([])
  const [chatInput, setChatInput] = useState('')

  // Optional browser-native Web Speech dictation (rendered only when browser supports it)
  const speechCtor = useMemo(() => resolveSpeechRecognitionConstructor(), [])
  const recognitionRef = useRef<SpeechRecognitionLike | undefined>(undefined)
  const [listening, setListening] = useState(false)

  const streamEndRef = useRef<HTMLDivElement | null>(null)
  const msgSeqRef = useRef(0)

  const subjectPronoun = draft.respondent === 'family' ? '患者' : '您'
  const showReceipt = view.status === 'submitted' && !editing

  useEffect(() => {
    if (showReceipt) return
    if (messages.length === 0 && !agentThinking) return
    const target = streamEndRef.current
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'smooth', block: 'end' })
    }
  }, [messages.length, agentThinking, activeWidgets, phase, showReceipt])

  useEffect(() => () => {
    recognitionRef.current?.stop()
    for (const url of Object.values(previewUrlsRef.current)) {
      URL.revokeObjectURL(url)
    }
  }, [])

  const liveRedFlags = useMemo(() => {
    const found = new Set<string>([...assistRedFlags, ...deckRedFlags])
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
    for (const finding of draft.agentFindings) {
      if (finding.redFlag) found.add(`${finding.label}：${finding.value}`)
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
    deckRedFlags,
    draft.selectedComplaints,
    draft.selectedFollowUps,
    draft.revisitRedFlags,
    draft.dynamicFollowUpAnswers,
    draft.agentFindings,
    draft.severityTouched,
    draft.severityScore,
    draft.freeNote,
  ])

  function buildWireVisualContent(submittedEarly: boolean): PrevisitVisualContent {
    const trimmedNote = draft.freeNote.trim()
    const trimmedMenstrual = draft.menstrualNote.trim()
    const trimmedObstetric = draft.obstetricNote.trim()
    const clampedStep = Math.max(1, Math.min(5, turnNumber || 1)) as 1 | 2 | 3 | 4 | 5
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
      agentFindings: [...draft.agentFindings],
      matchedDiseasePacks: [],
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
      lastCompletedStep: clampedStep,
      ...(submittedEarly ? { submittedEarly: true } : {}),
    }
  }

  async function submitVisual(submittedEarly: boolean) {
    const content = buildWireVisualContent(submittedEarly)
    if (!submittedEarly) {
      const hasSignal = (
        content.selectedComplaints.length > 0
        || content.selectedBodyParts.length > 0
        || content.agentFindings.length > 0
        || content.dynamicFollowUpAnswers.length > 0
        || Boolean(content.revisitChange)
        || Boolean(content.freeNote)
      )
      if (!hasSignal) {
        setLocalError(`请先点选或告诉 AI 医助${subjectPronoun}的主要不适，也可以点右上角「先提交」。`)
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

  async function dispatchAgentTurn(params: {
    readonly userBubbleText: string
    readonly latestMessageForAgent: string
    readonly nextDraft: VisualDraftState
    readonly isInterjection: boolean
    readonly currentAskedKinds: readonly PrevisitWidgetKind[]
  }) {
    const nextTurnNumber = params.isInterjection
      ? Math.max(1, Math.min(6, turnNumber || 1))
      : Math.min(6, turnNumber + 1)

    const userMsg: StreamMessage = {
      id: `m-${++msgSeqRef.current}`,
      role: 'user',
      text: params.userBubbleText,
    }
    const nextMessages = [...messages, userMsg]
    setMessages(nextMessages)
    setLocalError('')
    setDeckRedFlags([])
    if (!params.isInterjection) {
      setActiveWidgets([])
      setPhase('active')
      setTurnNumber(nextTurnNumber)
    }
    setAgentThinking(true)

    const transcript: PrevisitTranscriptEntry[] = nextMessages
      .slice(-16)
      .map(entry => ({
        role: entry.role === 'ai' ? 'assistant' : 'user',
        text: entry.text.slice(0, 480),
      }))

    try {
      const response = onAssist === undefined
        ? undefined
        : await onAssist({
          mode: 'turn',
          respondent: params.nextDraft.respondent,
          selectedComplaints: [...params.nextDraft.selectedComplaints],
          selectedBodyParts: [...params.nextDraft.selectedBodyParts],
          ...(params.nextDraft.severityTouched ? { severityScore: params.nextDraft.severityScore } : {}),
          ...(params.nextDraft.duration ? { duration: params.nextDraft.duration } : {}),
          ...(params.nextDraft.timing ? { timing: params.nextDraft.timing } : {}),
          selectedQualities: [...params.nextDraft.selectedQualities],
          ...(params.nextDraft.freeNote.trim().length > 0 ? { freeNote: params.nextDraft.freeNote.trim() } : {}),
          turnNumber: nextTurnNumber,
          transcript,
          askedWidgetKinds: [...params.currentAskedKinds],
          agentFindings: [...params.nextDraft.agentFindings],
          allergyStatus: params.nextDraft.allergyStatus,
          chronicStatus: params.nextDraft.chronicStatus,
          ...(params.nextDraft.preVisitMedication ? { preVisitMedication: params.nextDraft.preVisitMedication } : {}),
          latestUserMessage: params.latestMessageForAgent.slice(0, 390),
          ...(params.isInterjection ? { isInterjection: true } : {}),
        })

      if (response === undefined) {
        if (params.isInterjection) {
          const fallback = explainPrevisitUserQuestion(params.latestMessageForAgent, subjectPronoun)
          setMessages(prev => [
            ...prev,
            {
              id: `m-${++msgSeqRef.current}`,
              role: 'ai',
              text: fallback.explanation,
              capturedNote: fallback.capturedNote.length > 0,
            },
          ])
          if (fallback.capturedNote.length > 0) {
            setDraft(prev => ({
              ...prev,
              freeNote: prev.freeNote.trim().length > 0
                ? (prev.freeNote.includes(fallback.capturedNote) ? prev.freeNote : `${prev.freeNote.trim()}；${fallback.capturedNote}`)
                : fallback.capturedNote,
            }))
          }
        } else {
          setMessages(prev => [
            ...prev,
            {
              id: `m-${++msgSeqRef.current}`,
              role: 'ai',
              text: `已收到${subjectPronoun}的描述。你可以继续在下方补充细节，或直接点击下方提交给接诊医生。`,
            },
          ])
          setPhase('ready')
        }
        return
      }

      if (response.redFlags.length > 0) {
        setAssistRedFlags(prev => [...new Set([...prev, ...response.redFlags])])
      }

      const patch = response.factPatch
      if (patch !== undefined) {
        const noteToAppend = patch.capturedNote?.trim() ?? ''
        const inferredDuration = patch.inferredDuration?.trim() ?? ''
        if (
          noteToAppend.length > 0
          || inferredDuration.length > 0
          || patch.positiveFindings.length > 0
          || patch.deniedFindings.length > 0
        ) {
          setDraft((prev) => {
            const nextNote = noteToAppend.length > 0
              ? (prev.freeNote.trim().length > 0
                  ? (prev.freeNote.includes(noteToAppend) ? prev.freeNote : `${prev.freeNote.trim()}；${noteToAppend}`)
                  : noteToAppend)
              : prev.freeNote
            const nextDynAnswers = [
              ...prev.dynamicFollowUpAnswers,
              ...patch.positiveFindings
                .filter(label => !prev.dynamicFollowUpAnswers.some(item => item.label === label))
                .map((label, idx) => ({ id: `ai_fact_${nextTurnNumber}_${idx}`, label })),
            ].slice(0, 12)
            const nextDenied = [
              ...new Set([...prev.dynamicDeniedSummaries, ...patch.deniedFindings]),
            ].slice(0, 6)
            return {
              ...prev,
              freeNote: nextNote,
              duration: prev.duration || inferredDuration,
              dynamicFollowUpAnswers: nextDynAnswers,
              dynamicDeniedSummaries: nextDenied,
            }
          })
        }
      }

      const badgeText = response.clinicalFocus
        ?? (response.source === 'llm' && !params.isInterjection ? 'AI 动态追问' : undefined)

      setMessages(prev => [
        ...prev,
        {
          id: `m-${++msgSeqRef.current}`,
          role: 'ai',
          text: response.assistantMessage ?? response.explanation ?? '收到，我们继续。',
          ...(badgeText ? { badge: badgeText } : {}),
          ...(patch?.capturedNote && patch.capturedNote.trim().length > 0 ? { capturedNote: true } : {}),
        },
      ])

      if (response.action === 'red_flag_stop') {
        setActiveWidgets([])
        setPhase('red_flag')
        return
      }

      if (response.action === 'complete') {
        setActiveWidgets([])
        setPhase('ready')
        return
      }

      if (response.keepCurrentWidgets === true && params.isInterjection) {
        return
      }

      const nextWidgets = response.widgets ?? []
      if (nextWidgets.length > 0) {
        setActiveWidgets(nextWidgets)
        setDeckKey(`deck-${++msgSeqRef.current}`)
        setAskedWidgetKinds(prev => [...new Set([...prev, ...nextWidgets.map(w => w.kind)])])
        setPhase('active')
      } else {
        // Pure conversational AI turn: keep chat active so patient replies naturally without forced forms.
        setActiveWidgets([])
        setPhase('active')
      }
    } finally {
      setAgentThinking(false)
    }
  }

  function handleStartFromStarter() {
    if (busy || agentThinking) return
    const complaintLabels = resolvePrevisitComplaintLabels(draft.selectedComplaints, blueprint)
    const hasStarter = isRevisit
      ? (draft.revisitChange.length > 0 || draft.freeNote.trim().length > 0)
      : (complaintLabels.length > 0 || draft.freeNote.trim().length > 0)
    if (!hasStarter) {
      setLocalError(`请点选一项${subjectPronoun}的不适，或直接在下方输入框告诉 AI。`)
      return
    }
    const roleLabel = draft.respondent === 'family' ? '家属代填' : '本人填写'
    const mainSummary = isRevisit
      ? (draft.revisitChange || draft.freeNote.trim())
      : (complaintLabels.length > 0 ? complaintLabels.join('、') : draft.freeNote.trim())
    void dispatchAgentTurn({
      userBubbleText: `${roleLabel} · ${mainSummary}`,
      latestMessageForAgent: mainSummary,
      nextDraft: draft,
      isInterjection: false,
      currentAskedKinds: askedWidgetKinds,
    })
  }

  function handleWidgetTurnSubmit(submission: PrevisitWidgetTurnSubmission) {
    if (busy || agentThinking) return
    const nextDraft: VisualDraftState = {
      ...draft,
      ...(submission.selectedBodyParts !== undefined ? { selectedBodyParts: submission.selectedBodyParts } : {}),
      ...(submission.bodyPartUnsure !== undefined ? { bodyPartUnsure: submission.bodyPartUnsure } : {}),
      ...(submission.severityScore !== undefined ? { severityScore: submission.severityScore, severityTouched: true } : {}),
      ...(submission.duration !== undefined ? { duration: submission.duration } : {}),
      ...(submission.timing !== undefined ? { timing: submission.timing } : {}),
      dynamicFollowUpAnswers: [
        ...draft.dynamicFollowUpAnswers,
        ...submission.followUpAnswers.filter(
          item => !draft.dynamicFollowUpAnswers.some(existing => existing.id === item.id),
        ),
      ].slice(0, 12),
      dynamicDeniedSummaries: [
        ...new Set([...draft.dynamicDeniedSummaries, ...submission.deniedSummaries]),
      ].slice(0, 6),
      agentFindings: [
        ...draft.agentFindings.filter(
          existing => !submission.agentFindings.some(nextItem => nextItem.label === existing.label),
        ),
        ...submission.agentFindings,
      ].slice(0, 16),
      ...(submission.allergyStatus !== undefined ? { allergyStatus: submission.allergyStatus } : {}),
      ...(submission.selectedAllergies !== undefined ? { selectedAllergies: submission.selectedAllergies } : {}),
      ...(submission.chronicStatus !== undefined ? { chronicStatus: submission.chronicStatus } : {}),
      ...(submission.selectedChronic !== undefined ? { selectedChronic: submission.selectedChronic } : {}),
      ...(submission.preVisitMedication !== undefined ? { preVisitMedication: submission.preVisitMedication } : {}),
      ...(submission.menstrualNote !== undefined ? { menstrualNote: submission.menstrualNote } : {}),
      ...(submission.obstetricNote !== undefined ? { obstetricNote: submission.obstetricNote } : {}),
    }
    setDraft(nextDraft)
    if (submission.triggeredRedFlags.length > 0) {
      setAssistRedFlags(prev => [...new Set([...prev, ...submission.triggeredRedFlags])])
    }
    void dispatchAgentTurn({
      userBubbleText: submission.summaryText,
      latestMessageForAgent: submission.summaryText,
      nextDraft,
      isInterjection: false,
      currentAskedKinds: askedWidgetKinds,
    })
  }

  function handleSendComposer() {
    const trimmed = chatInput.trim()
    if (!trimmed || busy || agentThinking) return
    setChatInput('')
    setLocalError('')

    if (phase === 'opening') {
      const nextNote = draft.freeNote.trim().length > 0
        ? `${draft.freeNote.trim()}；${trimmed}`
        : trimmed
      const nextDraft: VisualDraftState = { ...draft, freeNote: nextNote }
      setDraft(nextDraft)
      const complaintLabels = resolvePrevisitComplaintLabels(nextDraft.selectedComplaints, blueprint)
      const roleLabel = nextDraft.respondent === 'family' ? '家属代填' : '本人填写'
      const combinedUserText = complaintLabels.length > 0
        ? `${roleLabel} · ${complaintLabels.join('、')}；${trimmed}`
        : `${roleLabel} · ${trimmed}`
      void dispatchAgentTurn({
        userBubbleText: combinedUserText,
        latestMessageForAgent: complaintLabels.length > 0
          ? `${complaintLabels.join('、')}，${trimmed}`
          : trimmed,
        nextDraft,
        isInterjection: false,
        currentAskedKinds: askedWidgetKinds,
      })
      return
    }

    // Pure-chat turn (no active widgets): advance conversation naturally and record freeNote.
    const isInterjection = activeWidgets.length > 0 || phase === 'ready' || phase === 'red_flag'
    const nextDraft: VisualDraftState = !isInterjection
      ? {
          ...draft,
          freeNote: draft.freeNote.trim().length > 0
            ? `${draft.freeNote.trim()}；${trimmed}`
            : trimmed,
        }
      : draft
    if (!isInterjection) {
      setDraft(nextDraft)
    }
    void dispatchAgentTurn({
      userBubbleText: trimmed,
      latestMessageForAgent: trimmed,
      nextDraft,
      isInterjection,
      currentAskedKinds: askedWidgetKinds,
    })
  }

  function triggerAttachmentPicker(kind: PrevisitAttachmentKind) {
    if (busy || uploadingAttachment || !onUploadAttachment) return
    if (view.attachments.length >= PREVISIT_MAX_ATTACHMENTS) {
      setLocalError(`单次预问诊最多上传 ${PREVISIT_MAX_ATTACHMENTS} 份资料。`)
      setAttachSheetOpen(false)
      return
    }
    pendingAttachKindRef.current = kind
    setLocalError('')
    setAttachSheetOpen(false)
    if (fileInputRef.current) {
      fileInputRef.current.value = ''
      fileInputRef.current.click()
    }
  }

  async function handleFileSelected(event: ChangeEvent<HTMLInputElement>) {
    const rawFile = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (!rawFile || !onUploadAttachment) return
    setLocalError('')
    setUploadingAttachment(true)
    try {
      const prepared = await preparePrevisitAttachmentFile(rawFile)
      if (!prepared.ok) {
        setLocalError(prepared.error)
        return
      }
      const kind = pendingAttachKindRef.current
      const kindMeta = PREVISIT_ATTACHMENT_KIND_META[kind]
      const cleanName = Array.from(rawFile.name)
        .filter(ch => ch.charCodeAt(0) >= 0x20)
        .join('')
        .replace(/[<>`{}]/gu, '')
        .trim()
        .slice(0, 60)
      const label = cleanName.length > 0 ? `${kindMeta.shortLabel} · ${cleanName}` : kindMeta.title
      const ok = await onUploadAttachment({
        file: prepared.file,
        kind,
        label,
      })
      if (ok && phase !== 'opening') {
        setMessages(prev => [
          ...prev,
          {
            id: `m-${++msgSeqRef.current}`,
            role: 'user',
            text: `已上传${kindMeta.shortLabel}：${cleanName || kindMeta.title}${prepared.strippedExif ? '（已自动压缩去隐私）' : ''}`,
          },
        ])
      }
    } finally {
      setUploadingAttachment(false)
    }
  }

  async function handleRemoveAttachment(attachmentId: string) {
    if (!onDeleteAttachment || deletingAttachmentId !== null) return
    setDeletingAttachmentId(attachmentId)
    try {
      const ok = await onDeleteAttachment(attachmentId)
      if (ok) {
        const existingUrl = previewUrlsRef.current[attachmentId]
        if (existingUrl) {
          URL.revokeObjectURL(existingUrl)
          const nextMap = { ...previewUrlsRef.current }
          delete nextMap[attachmentId]
          previewUrlsRef.current = nextMap
          setPreviewUrls(nextMap)
        }
        if (previewModalRef?.attachmentId === attachmentId) {
          setPreviewModalRef(null)
        }
      }
    } finally {
      setDeletingAttachmentId(null)
    }
  }

  async function handleOpenAttachmentPreview(ref: PrevisitAttachmentRef) {
    setPreviewModalRef(ref)
    if (previewUrlsRef.current[ref.attachmentId] || !onLoadAttachmentPreview) return
    const url = await onLoadAttachmentPreview(ref.attachmentId)
    if (url) {
      const nextMap = { ...previewUrlsRef.current, [ref.attachmentId]: url }
      previewUrlsRef.current = nextMap
      setPreviewUrls(nextMap)
    }
  }

  async function handleRefreshQueueClick() {
    if (!onRefreshQueue || queueRefreshing) return
    setQueueRefreshing(true)
    try {
      await onRefreshQueue()
    } finally {
      setQueueRefreshing(false)
    }
  }

  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (phase === 'ready' || phase === 'red_flag') {
      void submitVisual(false)
    }
  }

  function toggleVoiceDictation() {
    if (speechCtor === undefined || busy || agentThinking) return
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
          setChatInput(prev => (prev.trim().length > 0 ? `${prev.trim()}，${spoken}` : spoken))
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

  const progressPct: 20 | 40 | 60 | 80 | 100 = showReceipt || phase === 'ready' || phase === 'red_flag'
    ? 100
    : ((Math.min(4, Math.max(1, turnNumber + 1)) * 20) as 20 | 40 | 60 | 80)

  const queue = view.queue
  const queueStageLabel = queue === undefined
    ? ''
    : queue.priorityElevated
      ? '高危优先置顶'
      : queue.stage === 'awaiting-triage'
        ? '待分诊'
        : '候诊中'
  const queueAheadPrimary = queue === undefined
    ? ''
    : queue.priorityElevated
      ? '已置顶'
      : `${queue.aheadCount} 人`
  const queueWaitPrimary = queue === undefined
    ? ''
    : queue.priorityElevated
      ? '优先处理'
      : queue.aheadCount === 0 && queue.inConsultationCount === 0
        ? '即将叫号'
        : `约 ${queue.estimatedWaitMinutes} 分钟`
  const queueMiniSummary = queue === undefined
    ? ''
    : queue.priorityElevated
      ? '已置顶优先 · 请速至分诊台'
      : queue.aheadCount === 0 && queue.inConsultationCount === 0
        ? '前方 0 人 · 即将叫号'
        : `前方 ${queue.aheadCount} 人 · 约等 ${queue.estimatedWaitMinutes} 分钟`
  const queueUpdatedTime = queue === undefined
    ? ''
    : (() => {
        const d = new Date(queue.updatedAt)
        if (Number.isNaN(d.getTime())) return ''
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
      })()

  const phoneHeader = (
    <header className="cm-phone-head">
      <div className="cm-progress-rail" aria-hidden="true">
        <div className="cm-progress-rail-fill" data-progress={progressPct} />
      </div>
      <div className="cm-head-bar">
        <div className="cm-brand-strip">
          <span className="cm-brand-ai-mark" aria-hidden="true">
            <SparklesIcon />
          </span>
          <span className="cm-brand-title">AI 预问诊</span>
          <span className="cm-badge cm-badge-info">{view.context.departmentNameZh}</span>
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
          {!showReceipt && (
            <button
              type="button"
              className="cm-head-early-btn"
              aria-label="先提交，进诊室当面说"
              title="先提交，进诊室当面说"
              disabled={busy}
              onClick={() => { void submitVisual(true) }}
            >
              先提交
            </button>
          )}
        </div>
      </div>
    </header>
  )

  const queueCardNode = queue === undefined ? null : (
    <section
      className={`cm-queue-card${queue.priorityElevated ? ' is-priority' : ''}${queueCollapsed && !showReceipt ? ' is-collapsed' : ''}`}
      role="status"
      aria-label="实时候诊排队卡片"
    >
      {queueCollapsed && !showReceipt ? (
        <div className="cm-queue-card-mini">
          <div className="cm-queue-mini-left">
            <span
              className={`cm-queue-dot${queue.priorityElevated ? ' is-priority' : queue.stage === 'awaiting-triage' ? ' is-triage' : ''}`}
              aria-hidden="true"
            />
            <strong className="cm-queue-mini-num">{queue.queueNumber}</strong>
            <span className="cm-queue-mini-sep" aria-hidden="true">·</span>
            <span className="cm-queue-mini-text">{queueMiniSummary}</span>
          </div>
          <button
            type="button"
            className="cm-queue-icon-btn"
            aria-label="展开排队卡片"
            onClick={() => setQueueCollapsed(false)}
          >
            <span>展开</span>
            <ChevronDownIcon />
          </button>
        </div>
      ) : (
        <>
          <div className="cm-queue-card-head">
            <div className="cm-queue-card-status">
              <span
                className={`cm-queue-dot${queue.priorityElevated ? ' is-priority' : queue.stage === 'awaiting-triage' ? ' is-triage' : ''}`}
                aria-hidden="true"
              />
              <span className="cm-queue-stage">{queueStageLabel}</span>
              {queue.clinicRoomZh && <span className="cm-queue-room">{queue.clinicRoomZh}</span>}
              {queue.acuityLabelZh && (
                <span className="cm-queue-acuity">{queue.acuityLabelZh}</span>
              )}
            </div>
            <div className="cm-queue-card-tools">
              {onRefreshQueue && (
                <button
                  type="button"
                  className="cm-queue-icon-btn"
                  aria-label="刷新排队进度"
                  disabled={queueRefreshing}
                  onClick={() => { void handleRefreshQueueClick() }}
                >
                  <RefreshIcon />
                  <span>{queueRefreshing ? '刷新中' : '刷新'}</span>
                </button>
              )}
              {!showReceipt && (
                <button
                  type="button"
                  className="cm-queue-icon-btn"
                  aria-label="收起排队卡片"
                  onClick={() => setQueueCollapsed(true)}
                >
                  <span>收起</span>
                </button>
              )}
            </div>
          </div>

          <div className="cm-queue-metrics">
            <div className="cm-queue-metric">
              <span className="cm-queue-metric-label">我的候诊号</span>
              <strong className="cm-queue-metric-value is-accent">{queue.queueNumber}</strong>
            </div>
            <div className="cm-queue-metric">
              <span className="cm-queue-metric-label">前方等待</span>
              <strong className="cm-queue-metric-value">{queueAheadPrimary}</strong>
            </div>
            <div className="cm-queue-metric">
              <span className="cm-queue-metric-label">预计候诊</span>
              <strong className="cm-queue-metric-value">{queueWaitPrimary}</strong>
            </div>
          </div>

          <div className="cm-queue-card-foot">
            {queue.priorityElevated ? (
              <span className="cm-queue-foot-priority">已自动排在候诊最前，请携带挂号单尽快前往分诊台</span>
            ) : (
              <span className="cm-queue-foot-meta">
                {queue.stage === 'awaiting-triage'
                  ? `当前待分诊队列共 ${queue.totalWaitingCount} 人`
                  : `诊室当前 ${queue.inConsultationCount} 人就诊中 · 同科共 ${queue.totalWaitingCount} 人候诊`}
              </span>
            )}
            {queueUpdatedTime && (
              <span className="cm-queue-foot-time">{queueUpdatedTime} 更新</span>
            )}
          </div>
        </>
      )}
    </section>
  )

  const renderAttachmentChips = (allowDelete: boolean) => {
    if (view.attachments.length === 0) return null
    return (
      <div className="cm-attach-list" aria-label="已上传外院资料与照片">
        {view.attachments.map((att) => {
          const kindMeta = PREVISIT_ATTACHMENT_KIND_META[att.kind]
          const isPdf = att.mimeType === 'application/pdf'
          const sizeText = formatAttachmentSize(att.sizeBytes)
          return (
            <div key={att.attachmentId} className="cm-attach-chip">
              <button
                type="button"
                className="cm-attach-chip-main"
                onClick={() => { void handleOpenAttachmentPreview(att) }}
              >
                <span className={`cm-attach-chip-icon${isPdf ? ' is-pdf' : ''}`} aria-hidden="true">
                  {isPdf ? <FileTextIcon /> : <CameraIcon />}
                </span>
                <span className="cm-attach-chip-meta">
                  <span className="cm-attach-chip-title">{att.label}</span>
                  <span className="cm-attach-chip-sub">
                    {kindMeta.shortLabel}{sizeText ? ` · ${sizeText}` : ''}
                  </span>
                </span>
              </button>
              {allowDelete && onDeleteAttachment && (
                <button
                  type="button"
                  className="cm-attach-chip-del"
                  aria-label={`移除附件 ${att.label}`}
                  disabled={busy || deletingAttachmentId === att.attachmentId}
                  onClick={() => { void handleRemoveAttachment(att.attachmentId) }}
                >
                  <XIcon />
                </button>
              )}
            </div>
          )
        })}
      </div>
    )
  }

  const previewModalNode = previewModalRef === null ? null : (
    <div
      className="cm-preview-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`附件预览：${previewModalRef.label}`}
      onClick={() => setPreviewModalRef(null)}
    >
      <div className="cm-preview-dialog" onClick={event => event.stopPropagation()}>
        <div className="cm-preview-head">
          <div className="cm-preview-title-wrap">
            <span className="cm-badge cm-badge-info">
              {PREVISIT_ATTACHMENT_KIND_META[previewModalRef.kind].shortLabel}
            </span>
            <strong className="cm-preview-title">{previewModalRef.label}</strong>
          </div>
          <button
            type="button"
            className="cm-preview-close"
            aria-label="关闭预览"
            onClick={() => setPreviewModalRef(null)}
          >
            <XIcon />
          </button>
        </div>
        <div className="cm-preview-body">
          {previewModalRef.mimeType === 'application/pdf' ? (
            <div className="cm-preview-pdf">
              <FileTextIcon className="cm-icon-lg" />
              <p>PDF 文档已安全保存，医生接诊时可直接查阅。</p>
              {previewUrls[previewModalRef.attachmentId] && (
                <a
                  className="cm-btn cm-btn-secondary"
                  href={previewUrls[previewModalRef.attachmentId]}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  打开 PDF 预览
                </a>
              )}
            </div>
          ) : previewUrls[previewModalRef.attachmentId] ? (
            <img
              className="cm-preview-img"
              src={previewUrls[previewModalRef.attachmentId]}
              alt={previewModalRef.label}
            />
          ) : (
            <p className="cm-hint">正在安全加载图片预览…</p>
          )}
        </div>
      </div>
    </div>
  )

  const previewRows = useMemo(() => {
    const rows: Array<{ readonly label: string; readonly value: string }> = []
    const complaints = resolvePrevisitComplaintLabels(draft.selectedComplaints, blueprint)
    const parts = resolvePrevisitBodyPartLabels(draft.selectedBodyParts)
    if (complaints.length > 0) rows.push({ label: '主要不适', value: complaints.join('、') })
    if (parts.length > 0) rows.push({ label: '不适部位', value: parts.join('、') })
    if (draft.severityTouched) rows.push({ label: '疼痛自评', value: `${draft.severityScore}/10 分` })
    if (draft.duration || draft.timing) {
      rows.push({ label: '时程规律', value: [draft.duration, draft.timing].filter(Boolean).join(' · ') })
    }
    for (const f of draft.agentFindings) {
      rows.push({ label: f.label, value: f.value })
    }
    if (draft.dynamicFollowUpAnswers.length > 0) {
      rows.push({ label: '核对肯定项', value: draft.dynamicFollowUpAnswers.map(a => a.label).join('、') })
    }
    if (draft.dynamicDeniedSummaries.length > 0) {
      rows.push({ label: '明确否认', value: draft.dynamicDeniedSummaries.join('、') })
    }
    if (draft.allergyStatus === 'none-known') rows.push({ label: '药物过敏', value: '无已知药物过敏' })
    else if (draft.allergyStatus === 'reported' && draft.selectedAllergies.length > 0) {
      rows.push({ label: '药物过敏', value: draft.selectedAllergies.join('、') })
    }
    if (draft.chronicStatus === 'none') rows.push({ label: '既往慢病', value: '否认常见慢病' })
    else if (draft.chronicStatus === 'reported' && draft.selectedChronic.length > 0) {
      rows.push({ label: '既往慢病', value: draft.selectedChronic.join('、') })
    }
    if (draft.preVisitMedication) rows.push({ label: '院前用药', value: draft.preVisitMedication })
    if (draft.freeNote.trim().length > 0) rows.push({ label: '补充说明', value: draft.freeNote.trim() })
    return rows
  }, [blueprint, draft])

  if (showReceipt) {
    const receiptPronoun = view.respondent === 'family' ? '患者' : '您'
    return (
      <article className="cm-phone" data-scale={largeFont ? '1.25' : '1'} aria-label="预问诊提交回执">
        {phoneHeader}
        <div className="cm-chat-stream cm-receipt-stream">
          {queueCardNode}
          <div className="cm-receipt-hero">
            <div className="cm-receipt-icon">
              <ShieldCheckIcon />
            </div>
            <h1>已提交给接诊医生</h1>
            <p className="cm-lead">
              医生接诊时将直接看到本次诊前摘要、上传资料与待补问清单，进诊室无需从头复述。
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
            {view.attachments.length > 0 && (
              <div className="cm-receipt-attachments">
                <span className="cm-receipt-attach-title">已同步外院资料（{view.attachments.length} 份）</span>
                {renderAttachmentChips(false)}
              </div>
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
                setPhase('opening')
                setTurnNumber(0)
                setMessages([])
                setActiveWidgets([])
                setAskedWidgetKinds([])
                setAssistRedFlags([])
                setDeckRedFlags([])
                setLocalError('')
                setEditing(true)
              }}
            >
              修改后重新提交
            </button>
          </div>
        </div>
        {previewModalNode}
      </article>
    )
  }

  const displayedError = localError || error

  const composerPlaceholder = phase === 'opening'
    ? '直接说说哪里不舒服，或拍张化验单 / 药盒…'
    : activeWidgets.length === 0 && phase === 'active'
      ? '直接回复 AI 医助，或语音 / 拍照补充…'
      : '随时补充细节，或问 AI（如“什么是压榨感？”）…'

  return (
    <form
      className="cm-phone cm-chat-shell"
      data-scale={largeFont ? '1.25' : '1'}
      autoComplete="off"
      onSubmit={handleFormSubmit}
    >
      {phoneHeader}

      <div className="cm-chat-stream">
        {/* Live Hospital Queue Ticket Card */}
        {queueCardNode}

        {/* Opening AI Greeting */}
        <div className="cm-msg-row cm-msg-ai">
          <div className="cm-ai-avatar" aria-hidden="true">
            <SparklesIcon />
          </div>
          <div className="cm-ai-bubble">
            {isRevisit && <span className="cm-ai-tag">复诊极速</span>}
            <div className="cm-ai-text">
              {isRevisit ? (
                <>你好，我是{view.context.departmentNameZh} AI 医助。看{subjectPronoun}是来复诊的，直接聊聊近期情况，或点下面快捷词、拍张药盒就行。</>
              ) : (
                <>
                  你好，我是{view.context.departmentNameZh} AI 医助。直接说说或拍张外院报告，我会像门诊医助一样轻聊几句帮你整理给医生。
                  <br />
                  <strong>{subjectPronoun}今天最主要哪里不舒服？</strong>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Turn 0 Lightweight Conversational Quick Chips (No heavy 6-card form!) */}
        {phase === 'opening' && (
          <div className="cm-starter-lite cm-turn-enter">
            <div className="cm-starter-top">
              <div className="cm-role-pills" role="group" aria-label="填写人身份">
                <button
                  type="button"
                  className={`cm-role-pill${draft.respondent === 'self' ? ' is-active' : ''}`}
                  aria-pressed={draft.respondent === 'self'}
                  disabled={busy || agentThinking}
                  onClick={() => setDraft(prev => ({ ...prev, respondent: 'self' }))}
                >
                  <UserIcon />
                  <span>本人填写</span>
                </button>
                <button
                  type="button"
                  className={`cm-role-pill${draft.respondent === 'family' ? ' is-active' : ''}`}
                  aria-pressed={draft.respondent === 'family'}
                  disabled={busy || agentThinking}
                  onClick={() => setDraft(prev => ({ ...prev, respondent: 'family' }))}
                >
                  <UsersIcon />
                  <span>家属代填</span>
                </button>
              </div>
              {onUploadAttachment && (
                <button
                  type="button"
                  className="cm-starter-upload-pill"
                  disabled={busy || uploadingAttachment}
                  onClick={() => setAttachSheetOpen(prev => !prev)}
                >
                  <CameraIcon />
                  <span>拍报告 / 药盒</span>
                </button>
              )}
            </div>

            {isRevisit ? (
              <div className="cm-starter-chips">
                {PREVISIT_REVISIT_CHANGES.map((item) => {
                  const selected = draft.revisitChange === item
                  return (
                    <button
                      key={item}
                      type="button"
                      className={`cm-starter-chip${selected ? ' is-selected' : ''}`}
                      aria-pressed={selected}
                      disabled={busy || agentThinking}
                      onClick={() => {
                        setLocalError('')
                        setDraft(prev => ({ ...prev, revisitChange: prev.revisitChange === item ? '' : item }))
                      }}
                    >
                      {selected && <CheckIcon />}
                      <span>{item}</span>
                    </button>
                  )
                })}
              </div>
            ) : (
              <div className="cm-starter-chips">
                {blueprint.complaints.map((option) => {
                  const selected = draft.selectedComplaints.includes(option.id)
                  return (
                    <button
                      key={option.id}
                      type="button"
                      className={`cm-starter-chip${option.redFlag ? ' is-danger' : ''}${selected ? ' is-selected' : ''}`}
                      aria-pressed={selected}
                      disabled={busy || agentThinking}
                      title={option.desc}
                      onClick={() => {
                        setLocalError('')
                        setDraft(prev => ({
                          ...prev,
                          selectedComplaints: toggleArrayItem(prev.selectedComplaints, option.id),
                        }))
                      }}
                    >
                      {selected && <CheckIcon />}
                      <span>{option.title}</span>
                    </button>
                  )
                })}
              </div>
            )}

            {draft.freeNote.trim().length > 0 && (
              <div className="cm-note-chip">
                <span className="cm-note-chip-label">已记录：</span>
                <span className="cm-note-chip-text">{draft.freeNote}</span>
                <button
                  type="button"
                  className="cm-note-chip-clear"
                  disabled={busy}
                  onClick={() => setDraft(prev => ({ ...prev, freeNote: '' }))}
                >
                  清除
                </button>
              </div>
            )}

            {displayedError && <p className="cm-alert-error" role="alert">{displayedError}</p>}

            <div className="cm-starter-foot">
              <button
                type="button"
                className="cm-starter-go"
                disabled={busy || agentThinking}
                onClick={handleStartFromStarter}
              >
                <span>告诉 AI 医助</span>
                <ArrowRightIcon />
              </button>
            </div>
          </div>
        )}

        {/* Dynamic Agent Conversation History */}
        {messages.map(msg => (
          msg.role === 'user' ? (
            <div key={msg.id} className="cm-msg-row cm-msg-user cm-turn-enter">
              <div className="cm-user-bubble">
                <span>{msg.text}</span>
              </div>
            </div>
          ) : (
            <div key={msg.id} className="cm-msg-row cm-msg-ai cm-turn-enter">
              <div className="cm-ai-avatar" aria-hidden="true">
                <SparklesIcon />
              </div>
              <div className="cm-ai-bubble" role="status">
                {msg.badge && <span className="cm-ai-tag">{msg.badge}</span>}
                <div className="cm-ai-text">{msg.text}</div>
                {msg.capturedNote && (
                  <div className="cm-captured-pill">
                    <CheckIcon />
                    <span>已顺手记入病情摘要</span>
                  </div>
                )}
              </div>
            </div>
          )
        ))}

        {/* Live AI Thinking Indicator */}
        {agentThinking && (
          <div className="cm-msg-row cm-msg-ai cm-turn-enter">
            <div className="cm-ai-avatar" aria-hidden="true">
              <SparklesIcon />
            </div>
            <div className="cm-ai-bubble cm-thinking-bubble" role="status">
              <span>AI 医助正在结合你的情况思考下一问</span>
              <span className="cm-dots" aria-hidden="true">
                <span />
                <span />
                <span />
              </span>
            </div>
          </div>
        )}

        {/* Live Red-Flag Emergency Banner */}
        {liveRedFlags.length > 0 && (
          <div className="cm-redflag-banner cm-turn-enter" role="alert">
            <div className="cm-redflag-head">
              <AlertTriangleIcon />
              <span>急危红旗熔断：请立即告知分诊台或急诊</span>
            </div>
            <p className="cm-redflag-body">
              命中高危线索：{liveRedFlags.join('、')}。系统已将候诊排位自动置顶，请勿干等。
            </p>
            <button
              type="button"
              className="cm-btn cm-btn-danger"
              disabled={busy}
              onClick={() => { void submitVisual(phase !== 'ready' && phase !== 'red_flag') }}
            >
              立即同步红旗预警给分诊与医生
            </button>
          </div>
        )}

        {/* Agent-Chosen Dynamic Widget Deck (0-2 widgets, different per patient! Kept mounted across interjections) */}
        {phase === 'active' && activeWidgets.length > 0 && (
          <div className="cm-turn-enter">
            <PrevisitWidgetDeck
              key={deckKey}
              deckKey={deckKey}
              widgets={activeWidgets}
              subjectPronoun={subjectPronoun}
              initialDraft={{
                selectedBodyParts: draft.selectedBodyParts,
                bodyPartUnsure: draft.bodyPartUnsure,
                severityScore: draft.severityScore,
                severityTouched: draft.severityTouched,
                duration: draft.duration,
                timing: draft.timing,
                allergyStatus: draft.allergyStatus,
                selectedAllergies: draft.selectedAllergies,
                chronicStatus: draft.chronicStatus,
                selectedChronic: draft.selectedChronic,
                preVisitMedication: draft.preVisitMedication,
                menstrualNote: draft.menstrualNote,
                obstetricNote: draft.obstetricNote,
              }}
              disabled={busy || agentThinking}
              onLiveRedFlags={setDeckRedFlags}
              onSubmitTurn={handleWidgetTurnSubmit}
            />
          </div>
        )}

        {/* Agent-Triggered Completion Summary Card */}
        {phase === 'ready' && !agentThinking && (
          <div className="cm-inline-card cm-turn-enter">
            <div className="cm-sec-head">
              <span className="cm-sec-title">已为您整理的诊前摘要</span>
              <span className="cm-sec-sub">核对无误后发给医生</span>
            </div>
            {previewRows.length > 0 && (
              <dl className="cm-summary-list">
                {previewRows.map(row => (
                  <div key={`${row.label}-${row.value}`} className="cm-summary-row">
                    <dt>{row.label}</dt>
                    <dd>{row.value}</dd>
                  </div>
                ))}
              </dl>
            )}
            {view.attachments.length > 0 && (
              <div className="cm-summary-attachments">
                <span className="cm-receipt-attach-title">已附外院资料（{view.attachments.length} 份）</span>
                {renderAttachmentChips(true)}
              </div>
            )}
            {displayedError && <p className="cm-alert-error" role="alert">{displayedError}</p>}
            <div className="cm-card-foot">
              <button type="submit" className="cm-btn cm-btn-primary" disabled={busy}>
                {busy ? '正在同步给医生…' : '确认提交给医生'}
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
          </div>
        )}

        {phase === 'red_flag' && !agentThinking && displayedError && (
          <p className="cm-alert-error" role="alert">{displayedError}</p>
        )}

        <div ref={streamEndRef} aria-hidden="true" />
      </div>

      <footer className="cm-composer">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp,application/pdf"
          className="cm-sr-file"
          aria-label="选择要上传的外院报告、化验单或药盒文件"
          onChange={(event) => { void handleFileSelected(event) }}
        />

        {attachSheetOpen && onUploadAttachment && (
          <div className="cm-attach-sheet cm-turn-enter" role="region" aria-label="选择上传资料类型">
            <div className="cm-attach-sheet-head">
              <strong>拍照或上传外院资料</strong>
              <span className="cm-attach-sheet-count">
                {view.attachments.length} / {PREVISIT_MAX_ATTACHMENTS} 份
              </span>
            </div>
            <div className="cm-attach-sheet-grid">
              {(['lab-report', 'medication-box'] as const).map((kind) => {
                const meta = PREVISIT_ATTACHMENT_KIND_META[kind]
                return (
                  <button
                    key={kind}
                    type="button"
                    className="cm-attach-kind-btn"
                    disabled={busy || uploadingAttachment}
                    onClick={() => triggerAttachmentPicker(kind)}
                  >
                    <span className="cm-attach-kind-title">{meta.title}</span>
                    <span className="cm-attach-kind-desc">{meta.desc}</span>
                  </button>
                )
              })}
            </div>
            <p className="cm-attach-sheet-note">
              图片将自动压缩并抹除定位等隐私信息，支持 JPG/PNG/WebP/PDF（≤5MB），仅同步给接诊医生。
            </p>
          </div>
        )}

        {view.attachments.length > 0 && (
          <div className="cm-attach-tray">
            {renderAttachmentChips(true)}
          </div>
        )}

        {phase !== 'opening' && phase !== 'ready' && displayedError && (
          <p className="cm-alert-error cm-composer-error" role="alert">{displayedError}</p>
        )}

        <div className="cm-composer-inner">
          {onUploadAttachment && (
            <button
              type="button"
              className={`cm-composer-tool${attachSheetOpen ? ' is-active' : ''}`}
              aria-label="拍照或上传附件"
              aria-expanded={attachSheetOpen}
              disabled={busy || uploadingAttachment}
              onClick={() => setAttachSheetOpen(prev => !prev)}
            >
              <PaperclipIcon />
              {view.attachments.length > 0 && (
                <span className="cm-composer-badge">{view.attachments.length}</span>
              )}
            </button>
          )}
          {speechCtor !== undefined && (
            <button
              type="button"
              className={`cm-composer-mic${listening ? ' is-listening' : ''}`}
              aria-label={listening ? '结束语音输入' : '语音输入'}
              aria-pressed={listening}
              disabled={busy || agentThinking}
              onClick={toggleVoiceDictation}
            >
              <MicIcon />
            </button>
          )}
          <input
            type="text"
            maxLength={300}
            className="cm-composer-input"
            aria-label="向 AI 医助补充病情或提问"
            disabled={busy || agentThinking}
            placeholder={uploadingAttachment ? '正在压缩并安全上传资料…' : composerPlaceholder}
            value={chatInput}
            onChange={(event) => {
              setChatInput(event.currentTarget.value)
              if (localError) setLocalError('')
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                handleSendComposer()
              }
            }}
          />
          <button
            type="button"
            className="cm-composer-send"
            disabled={busy || agentThinking || uploadingAttachment || chatInput.trim().length === 0}
            onClick={handleSendComposer}
          >
            {agentThinking ? (
              <span>…</span>
            ) : (
              <>
                <SendIcon />
                <span>发送</span>
              </>
            )}
          </button>
        </div>
      </footer>
      {previewModalNode}
    </form>
  )
}
