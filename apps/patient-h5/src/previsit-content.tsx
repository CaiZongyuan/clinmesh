import {
  disposePrevisitVoiceResources,
  getCachedPrevisitVoiceSupport,
  preloadPrevisitVoiceAssets,
  replayPrevisitVoiceClip,
  startPrevisitVoice,
  supportsPrevisitVoice,
  type Dictation,
  type RecordedVoiceClip,
} from './previsit-voice.ts'
import { usePrevisitVoiceButton, type VoiceButtonCancelCause } from './use-previsit-voice-button.ts'
import type { VoiceCloseReason } from '@clinmesh/contracts/voice'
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
  type PrevisitReport,
  type PrevisitTranscriptEntry,
  type PrevisitVisualContent,
  type PrevisitWidget,
  type PrevisitWidgetKind,
} from '@clinmesh/contracts/patient-channel'
import {
  PREVISIT_REVISIT_CHANGES,
  explainPrevisitUserQuestion,
  findPrevisitComplaintOption,
  resolvePrevisitBodyPartLabels,
  resolvePrevisitComplaintLabels,
  resolvePrevisitDepartmentBlueprint,
  type PrevisitOptionCard,
} from '@clinmesh/contracts/previsit-visual-catalog'
import {
  PREVISIT_ATTACHMENT_KIND_META,
  formatAttachmentSize,
  preparePrevisitAttachmentFile,
} from './attachment-utils.ts'
import {
  CameraIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  FileTextIcon,
  KeyboardIcon,
  MicIcon,
  PaperclipIcon,
  RefreshIcon,
  SendIcon,
  ShieldCheckIcon,
  SparklesIcon,
  XIcon,
} from './icons.tsx'
import { canRecognize, useAttachmentPreviews, type AttachmentPreview, type RecognizeAttachment } from './previsit-recognition.tsx'
import { PrevisitReportCard } from './previsit-report.tsx'
import { PrevisitWidgetDeck, type PrevisitWidgetTurnSubmission } from './previsit-widgets.tsx'

const PREVISIT_BRAND_TITLE = '中山医院诊前助手'
const PREVISIT_DEPARTMENT_BADGE = '耳科'
const RESPONDENT_LABELS = { self: '本人填写', family: '家属代填' } as const
const STARTER_COMPLAINT_IDS = ['ear_hearing', 'gen_chest_pain'] as const
const STARTER_COMPLAINTS: readonly PrevisitOptionCard[] = STARTER_COMPLAINT_IDS
  .map(id => findPrevisitComplaintOption(id))
  .filter((option): option is PrevisitOptionCard => option !== undefined)

export interface PrevisitContentProps {
  readonly voicePage?: string
  readonly view: PrevisitIntakeView & { readonly visionAllowedIds?: readonly string[] }
  readonly busy: boolean
  readonly error: string
  readonly onSubmit: (input: PrevisitIntakeSubmitInput) => Promise<boolean>
  readonly onAssist?: (input: PrevisitAssistInput, onPreview: (text: string) => void) => Promise<PrevisitAssistResponse | undefined>
  readonly onRefreshQueue?: () => Promise<void>
  readonly onBackToHome?: (() => void) | undefined
  readonly onRestartTrial?: (() => Promise<void>) | undefined
  readonly onUploadAttachment?: (input: {
    readonly file: File
    readonly kind: PrevisitAttachmentKind
    readonly label?: string
  }) => Promise<boolean>
  readonly onDeleteAttachment?: (attachmentId: string) => Promise<boolean>
  readonly onLoadAttachmentPreview?: (attachmentId: string) => Promise<AttachmentPreview | undefined>
  readonly onRecognizeAttachment?: RecognizeAttachment
}

interface StreamMessage {
  readonly id: string
  readonly role: 'ai' | 'user'
  readonly text: string
  readonly attachments?: readonly PrevisitAttachmentRef[]
  readonly sourceAttachment?: string
  readonly recognized?: boolean
  readonly report?: PrevisitReport
  readonly previewed?: boolean
  readonly badge?: string
  readonly capturedNote?: boolean
}

type AgentPhase = 'opening' | 'active' | 'ready'

function readRespondentReply(text: string): PrevisitRespondent | null {
  const reply = text.trim().replace(/[。.!！]+$/u, '')
  if (/^(?:我是)?(?:患者)?本人(?:填写)?$/u.test(reply)) return 'self'
  if (/^(?:我是)?(?:患者)?家属(?:代填)?$/u.test(reply)) return 'family'
  return null
}

function IntakeProgress({ needsRespondent, phase, turnNumber }: {
  needsRespondent: boolean
  phase: AgentPhase
  turnNumber: number
}) {
  const progress = needsRespondent ? 0 : phase === 'ready' ? 100 : Math.min(80, 20 + Math.ceil(turnNumber / 2) * 20)
  const stage = needsRespondent ? '确认填写人' : phase === 'ready' ? '核对摘要'
    : turnNumber === 0 ? '描述病情' : `第 ${turnNumber} 轮追问`
  return (
    <div className="cm-intake-progress" role="progressbar" aria-label="问诊进度" aria-valuenow={progress} aria-valuetext={stage}>
      <span>问诊进度</span>
      <span className="cm-progress-segments" aria-hidden="true">
        {[20, 40, 60, 80, 100].map(step => <span key={step} data-filled={step <= progress} />)}
      </span>
      <span>{stage}</span>
    </div>
  )
}

interface SpeechRecognitionAlternativeLike {
  readonly transcript?: string
}

interface SpeechRecognitionResultLike {
  readonly isFinal?: boolean
  readonly [index: number]: SpeechRecognitionAlternativeLike | undefined
}

interface SpeechRecognitionEventLike {
  readonly resultIndex?: number
  readonly results: ArrayLike<SpeechRecognitionResultLike>
}

interface SpeechRecognitionErrorEventLike {
  readonly error?: string
}

interface SpeechRecognitionLike {
  lang: string
  continuous: boolean
  interimResults: boolean
  maxAlternatives: number
  onresult: ((event: SpeechRecognitionEventLike) => void) | null
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
  abort?: () => void
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionLike

function resolveSpeechRecognitionConstructor(): SpeechRecognitionConstructor | undefined {
  const host = globalThis as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructor
    webkitSpeechRecognition?: SpeechRecognitionConstructor
  }
  return host.SpeechRecognition ?? host.webkitSpeechRecognition
}

interface VisualDraftState {
  readonly respondent: PrevisitRespondent | null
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
    respondent,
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
    respondent,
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
  voicePage,
  view,
  busy,
  error,
  onSubmit,
  onAssist,
  onRefreshQueue,
  onBackToHome,
  onRestartTrial,
  onUploadAttachment,
  onDeleteAttachment,
  onLoadAttachmentPreview,
  onRecognizeAttachment,
}: PrevisitContentProps) {
  const blueprint = useMemo(
    () => resolvePrevisitDepartmentBlueprint(view.context.departmentId, view.context.departmentNameZh),
    [view.context.departmentId, view.context.departmentNameZh],
  )
  const starterComplaints = useMemo(
    () => (
      view.trial !== undefined && view.context.departmentId !== 'department-ent'
        ? blueprint.complaints.slice(0, 4)
        : STARTER_COMPLAINTS
    ),
    [blueprint, view.context.departmentId, view.trial],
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
  const visionRequest = useRef<AbortController | null>(null)
  const [recognizing, setRecognizing] = useState(false)
  const [previewModalRef, setPreviewModalRef] = useState<PrevisitAttachmentRef | null>(null)
  // When the view carries eligibility, fetch image bytes only on an explicit preview.
  const { previews, reloadPreview } = useAttachmentPreviews(
    view.attachments, onLoadAttachmentPreview, view.visionAllowedIds === undefined ? undefined : previewModalRef?.attachmentId ?? null,
  )
  const pendingAttachKindRef = useRef<PrevisitAttachmentKind>('lab-report')
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  // Dynamic Agent Conversation State (zero hardcoded 5-step sequence)
  const [phase, setPhase] = useState<AgentPhase>('opening')
  const [turnNumber, setTurnNumber] = useState(0)
  // Reopening a session must never send earlier uploads with the next message.
  const [messages, setMessages] = useState<readonly StreamMessage[]>(() =>
    view.attachments.length ? [{ id: 'restored', role: 'user', text: '', attachments: view.attachments }] : [],
  )
  const [activeWidgets, setActiveWidgets] = useState<readonly PrevisitWidget[]>([])
  const [deckKey, setDeckKey] = useState('deck-0')
  const [askedWidgetKinds, setAskedWidgetKinds] = useState<readonly PrevisitWidgetKind[]>([])
  const [agentThinking, setAgentThinking] = useState(false)
  const [previewText, setPreviewText] = useState('')
  const [hidingDeckForTurn, setHidingDeckForTurn] = useState(false)
  const [chatInput, setChatInput] = useState('')

  const [serverVoice, setServerVoice] = useState(false)
  const [voiceInputMode, setVoiceInputMode] = useState(false)
  const [voiceCaptureStyle, setVoiceCaptureStyle] = useState<'hold' | 'click'>('hold')
  const [voiceStatus, setVoiceStatus] = useState<'idle' | 'connecting' | 'listening' | 'holding' | 'committing'>('idle')
  const [voiceStage, setVoiceStage] = useState<
    'idle' | 'opening-mic' | 'prompting-permission' | 'buffering' | 'slow-1s' | 'slow-3s' | 'recording' | 'submitting'
  >('idle')
  const [voiceRecordingStarted, setVoiceRecordingStarted] = useState(false)
  const [voiceAudioLevels, setVoiceAudioLevels] = useState<readonly number[]>([0.2, 0.2, 0.2, 0.2, 0.2])
  const [voiceElapsedSec, setVoiceElapsedSec] = useState(0)
  const [voiceRemainingSec, setVoiceRemainingSec] = useState<number | null>(null)
  const [voiceMode, setVoiceMode] = useState<'click' | 'hold' | null>(null)
  const [interimTranscript, setInterimTranscript] = useState('')
  const [voiceNotice, setVoiceNotice] = useState('')
  const [pendingRetryClip, setPendingRetryClip] = useState<RecordedVoiceClip | null>(null)
  const [lastSpokenUndo, setLastSpokenUndo] = useState<{ readonly previousText: string; readonly addedText: string } | null>(null)
  const composerInputRef = useRef<HTMLInputElement | null>(null)
  const chatInputRef = useRef(chatInput)
  const dictationRef = useRef<Dictation | undefined>(undefined)
  const recognitionRef = useRef<SpeechRecognitionLike | undefined>(undefined)
  const voiceStatusRef = useRef<'idle' | 'connecting' | 'listening' | 'holding' | 'committing'>('idle')
  const voiceReadyRef = useRef(false)
  const voiceModeRef = useRef<'click' | 'hold' | null>(null)
  const voiceSessionTokenRef = useRef(0)
  const voiceProbe = useRef<AbortController | null>(null)
  const voiceElapsedTimerRef = useRef<number | null>(null)
  const retryClipExpireTimerRef = useRef<number | null>(null)
  const webSpeechFinalsRef = useRef<string[]>([])
  const webSpeechInterimRef = useRef('')
  const webSpeechCancelledRef = useRef(false)
  const webSpeechStopTimerRef = useRef<number | null>(null)

  chatInputRef.current = chatInput
  voiceStatusRef.current = voiceStatus
  voiceModeRef.current = voiceMode

  useEffect(() => {
    setServerVoice(false)
    if (!voicePage) return
    preloadPrevisitVoiceAssets()
    let controller: AbortController | undefined
    const refresh = () => {
      if (document.hidden || voiceStatusRef.current !== 'idle') return
      controller?.abort()
      const probe = new AbortController()
      controller = probe
      void supportsPrevisitVoice(voicePage, probe.signal)
        .then(available => {
          if (!probe.signal.aborted && voiceStatusRef.current === 'idle') setServerVoice(available)
        })
        .catch(() => { /* The next microphone gesture rechecks current availability. */ })
    }
    refresh()
    window.addEventListener('online', refresh)
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      controller?.abort()
      window.removeEventListener('online', refresh)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
      disposePrevisitVoiceResources(voicePage)
    }
  }, [voicePage])
  const speechCtor = useMemo(() => resolveSpeechRecognitionConstructor(), [])
  const voiceAvailable = serverVoice || speechCtor !== undefined

  useEffect(() => {
    if (!voiceAvailable) setVoiceInputMode(false)
  }, [voiceAvailable])

  const streamEndRef = useRef<HTMLDivElement | null>(null)
  const msgSeqRef = useRef(0)

  const needsRespondent = draft.respondent === null
  const subjectPronoun = draft.respondent === 'family' ? '患者' : '您'
  const showReceipt = view.status === 'submitted' && !editing

  useEffect(() => {
    if (showReceipt) return
    if (messages.length === 0 && !agentThinking && (needsRespondent || view.respondent !== null)) return
    const target = streamEndRef.current
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'smooth', block: 'end' })
    }
  }, [messages.length, agentThinking, previewText, activeWidgets, phase, showReceipt, needsRespondent, view.respondent])

  useEffect(() => {
    const cancel = () => {
      cancelActiveVoice(undefined, document.hidden ? 'PAGE_HIDDEN' : undefined)
      if (retryClipExpireTimerRef.current !== null) {
        window.clearTimeout(retryClipExpireTimerRef.current)
        retryClipExpireTimerRef.current = null
      }
      setPendingRetryClip(null)
    }
    const hide = () => { if (document.hidden) cancel() }
    if (showReceipt || agentThinking || busy) cancel()
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('pagehide', cancel)
    return () => {
      document.removeEventListener('visibilitychange', hide)
      window.removeEventListener('pagehide', cancel)
      cancel()
    }
  }, [voicePage, showReceipt, agentThinking, busy])

  useEffect(() => {
    const onWindowBlur = () => {
      if (dictationRef.current?.isAwaitingPermission?.()) {
        dictationRef.current.markPermissionInterrupted?.()
        return
      }
      if (voiceModeRef.current === 'hold' && voiceStatusRef.current !== 'idle' && voiceStatusRef.current !== 'committing') {
        if (dictationRef.current?.hasRecordedAudio?.()) {
          stopVoiceCapture()
        } else {
          cancelActiveVoice('页面失去焦点，已取消按住说话。')
        }
      }
    }
    window.addEventListener('blur', onWindowBlur)
    return () => window.removeEventListener('blur', onWindowBlur)
  }, [])

  useEffect(() => () => visionRequest.current?.abort(), [voicePage, view.revision])

  const sentIds = new Set(messages.flatMap(message => message.attachments?.map(item => item.attachmentId) ?? []))
  const pending = view.attachments.filter(item => !sentIds.has(item.attachmentId))
  const visionStatus = (item: PrevisitAttachmentRef) => {
    if (view.status !== 'active' || !onRecognizeAttachment || !canRecognize(item)) return false
    if (view.visionAllowedIds !== undefined) return view.visionAllowedIds.includes(item.attachmentId)
    const preview = previews[item.attachmentId]
    if (onLoadAttachmentPreview && preview === undefined) return undefined
    return preview?.visionAllowed === true
  }
  const checking = pending.some(item => visionStatus(item) === undefined)
  const allowed = pending.filter(visionStatus)
  const canSend = !busy && !agentThinking && !uploadingAttachment && !checking && !deletingAttachmentId
    && voiceStatus === 'idle' && (chatInput.trim().length > 0 || pending.length > 0)

  function buildWireVisualContent(submittedEarly: boolean): PrevisitVisualContent {
    const trimmedNote = draft.freeNote.trim()
    const trimmedMenstrual = draft.menstrualNote.trim()
    const trimmedObstetric = draft.obstetricNote.trim()
    const clampedStep = Math.max(1, Math.min(5, Math.ceil(((turnNumber || 1) * 5) / 8))) as 1 | 2 | 3 | 4 | 5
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
    if (draft.respondent === null) return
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
        setLocalError(`请先点选或告诉医助${subjectPronoun}的主要不适，也可以点右上角「先提交」。`)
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

  async function attachmentReply(
    file: PrevisitAttachmentRef, index: number, count: number, signal: AbortSignal,
  ): Promise<StreamMessage> {
    const title = PREVISIT_ATTACHMENT_KIND_META[file.kind].shortLabel
    let text = canRecognize(file)
      ? '当前未开启图片识别，附件仅供接诊医生查看。'
      : '该附件仅供接诊医生查看，不参与 AI 识别。'
    let recognized = false
    let report: PrevisitReport | undefined
    if (visionStatus(file) && onRecognizeAttachment) {
      const result = await onRecognizeAttachment({
        attachmentId: file.attachmentId, expectedRevision: view.revision,
      }, signal).catch(() => undefined)
      if (result?.status === 'recognized') {
        recognized = true
        report = result.report
        text = report
          ? '报告摘录：' + report.items.map(item => [item.name, item.value, item.flag].filter(Boolean).join(' ')).join('；')
          : result.text
      } else if (result?.reason === 'no-model') {
        text = '暂未连接可用的视觉模型，图片未发给 AI。附件已保留，可请工作人员检查模型设置。'
      } else if (result?.reason === 'model-not-found') {
        text = '模型服务商找不到所选模型，请工作人员核对模型设置。附件已保留。'
      } else if (result?.reason === 'length') {
        text = '模型回复被截断，未能完成识别。附件已保留，接诊医生可查看。'
      } else if (result?.reason === 'provider' || !result) {
        text = '识别服务暂时不可用。附件已保留，接诊医生可查看。'
      } else {
        text = '未能可靠识别此图。附件已保留，可点「重新识别」再试。'
      }
    } else if (view.visionAllowedIds === undefined && canRecognize(file) && previews[file.attachmentId] === null) {
      text = '未能加载图片，未发送给 AI。附件已保留，接诊医生可查看。'
    }
    return {
      id: `m-${++msgSeqRef.current}`, role: 'ai', text,
      badge: `${title}${count > 1 ? ` ${index + 1}` : ''} · ${recognized ? 'AI 摘录待核对' : '未识别'}`,
      sourceAttachment: file.attachmentId, recognized,
      ...(report ? { report } : {}),
    }
  }

  async function retryRecognition(file: PrevisitAttachmentRef) {
    if (busy || agentThinking || uploadingAttachment || deletingAttachmentId || visionRequest.current || !visionStatus(file)) return
    const controller = new AbortController()
    visionRequest.current = controller
    setAgentThinking(true)
    setRecognizing(true)
    try {
      const reply = await attachmentReply(file, 0, 1, controller.signal)
      if (controller.signal.aborted) return
      const previous = messages.find(entry => entry.sourceAttachment === file.attachmentId)
      if (previous?.recognized && !reply.recognized) {
        setLocalError('本次识别未成功，已保留上次的摘录。')
        return
      }
      setLocalError('')
      if (reply.recognized && previous?.text !== reply.text && !needsRespondent) {
        setRecognizing(false)
        await dispatchAgentTurn({
          retryReply: reply, userBubbleText: '', latestMessageForAgent: '', nextDraft: draft,
          currentAskedKinds: askedWidgetKinds,
        })
      } else {
        setMessages(history => [...history.filter(entry => entry.sourceAttachment !== file.attachmentId), reply])
      }
    } finally {
      visionRequest.current = null
      setRecognizing(false)
      setAgentThinking(false)
    }
  }

  async function dispatchAgentTurn(params: {
    readonly retryReply?: StreamMessage
    readonly fromComposer?: boolean
    readonly userBubbleText: string
    readonly latestMessageForAgent: string
    readonly nextDraft: VisualDraftState
    readonly currentAskedKinds: readonly PrevisitWidgetKind[]
  }) {
    if (params.nextDraft.respondent === null) return
    const nextTurnNumber = turnNumber + 1

    const files = params.fromComposer ? pending : []
    const userMsg: StreamMessage = {
      id: `m-${++msgSeqRef.current}`,
      role: 'user',
      text: params.userBubbleText,
      ...(files.length ? { attachments: files } : {}),
    }
    const retry = params.retryReply
    const imageExcerpts = retry ? [retry.text] : []
    const nextMessages = retry
      ? [...messages.filter(entry => entry.sourceAttachment !== retry.sourceAttachment), retry]
      : [...messages, userMsg]
    setMessages([...nextMessages])
    const shouldHideDeck = params.latestMessageForAgent.length > 0
    setLocalError('')
    setAgentThinking(true)
    if (shouldHideDeck) setHidingDeckForTurn(true)
    if (files.length) {
      const controller = new AbortController()
      visionRequest.current = controller
      setRecognizing(allowed.length > 0)
      try {
        for (const [index, file] of files.entries()) {
          if (controller.signal.aborted) return
          const reply = await attachmentReply(file, index, files.length, controller.signal)
          if (controller.signal.aborted) return
          if (reply.recognized) imageExcerpts.push(reply.text)
          nextMessages.push(reply)
          setMessages([...nextMessages])
        }
      } finally {
        visionRequest.current = null
        setRecognizing(false)
        if (controller.signal.aborted || (!params.latestMessageForAgent && !imageExcerpts.length)) {
          setAgentThinking(false)
          setHidingDeckForTurn(false)
        }
      }
      if (!params.latestMessageForAgent && !imageExcerpts.length) return
    }
    // Keep the deck mounted while waiting. Its local selections are the editable retry state.
    const imageOnly = !params.latestMessageForAgent && imageExcerpts.length > 0
    if (!imageOnly) setPhase('active')

    const transcript: PrevisitTranscriptEntry[] = nextMessages
      // Recognition replies are unconfirmed and must not be extracted as patient facts.
      .filter(entry => !entry.sourceAttachment && entry.text.length > 0)
      .slice(-24)
      .map(entry => ({
        role: entry.role === 'ai' ? 'assistant' : 'user',
        text: entry.text.slice(0, 480),
      }))

    let previewed = false
    try {
      const response = onAssist === undefined
        ? undefined
        : await Promise.resolve(onAssist({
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
          ...(imageExcerpts.length ? { imageExcerpts } : {}),
        }, text => {
          previewed = text.length > 0
          setPreviewText(text)
        })).catch(() => undefined)

      if (response === undefined) {
        if (imageOnly) {
          setMessages(history => [...history, {
            id: `m-${++msgSeqRef.current}`, role: 'ai', text: '资料已收到，接诊医生可查看原图。',
          }])
          return
        }
        if (params.fromComposer && /[？?]|什么叫|什么是|有哪些|是什么|什么意思|怎么选|怎么填/u.test(params.latestMessageForAgent)) {
          setPhase(phase)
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
          // Image processing is independent. A failed text request must not replay its pictures.
          setMessages(history => files.length
            ? history.map(msg => msg.id === userMsg.id ? { ...msg, text: '' } : msg)
            : history.filter(msg => msg.id !== userMsg.id))
          setDraft(draft)
          setPhase(phase)
          if (params.fromComposer) setChatInput(chatInput)
          setLocalError(params.fromComposer
            ? '刚才网络开小差，已恢复输入。请核对后重新发送。'
            : '刚才网络开小差，已回到上一问。请核对选择后重新发送。')
        }
        return
      }

      if (!response.keepCurrentWidgets) setTurnNumber(nextTurnNumber)
      // A clarification keeps the current question and records only a new patient fact.
      const keepQuestion = response.keepCurrentWidgets && params.fromComposer
      const base = keepQuestion ? draft : params.nextDraft
      const note = keepQuestion ? response.factPatch?.capturedNote?.trim() : undefined
      const appendNote = Boolean(note && !base.freeNote.includes(note))
      const recordedNote = appendNote || Boolean(params.fromComposer && response.factPatch?.capturedNote && base.freeNote !== draft.freeNote)
      const duration = imageExcerpts.length ? '' : response.factPatch?.inferredDuration?.trim()
      setDraft({
        ...base,
        freeNote: appendNote ? [base.freeNote.trim(), note].filter(Boolean).join('；') : base.freeNote,
        duration: base.duration || duration || '',
      })

      const badgeText = response.clinicalFocus
        ?? (response.source === 'llm' && !response.keepCurrentWidgets && response.action === 'ask' ? '动态追问' : undefined)

      setMessages(prev => [
        ...prev,
        {
          id: `m-${++msgSeqRef.current}`,
          role: 'ai',
          previewed,
          text: response.assistantMessage ?? response.explanation ?? '收到，我们继续。',
          ...(badgeText ? { badge: badgeText } : {}),
          ...(recordedNote ? { capturedNote: true } : {}),
        },
      ])

      if (response.action === 'complete') {
        setActiveWidgets([])
        setPhase('ready')
        return
      }

      if (response.keepCurrentWidgets) {
        setPhase(phase)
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
      setPreviewText('')
      setAgentThinking(false)
      setHidingDeckForTurn(false)
    }
  }

  function answerRespondent(respondent: PrevisitRespondent) {
    if (!needsRespondent || busy || agentThinking || voiceStatus !== 'idle') return
    setDraft(prev => ({ ...prev, respondent }))
    setLocalError('')
    setVoiceNotice('')
    if (readRespondentReply(chatInput)) {
      setChatInput('')
      setLastSpokenUndo(null)
    }
  }

  function handleQuickStarterComplaint(option: PrevisitOptionCard) {
    if (busy || agentThinking) return
    setLocalError('')
    const nextDraft: VisualDraftState = {
      ...draft,
      selectedComplaints: [option.id],
    }
    setDraft(nextDraft)
    const latestMessageForAgent = nextDraft.freeNote.trim().length > 0
      ? `${option.title}，${nextDraft.freeNote.trim()}`
      : option.title
    void dispatchAgentTurn({
      userBubbleText: option.title,
      latestMessageForAgent,
      nextDraft,
      currentAskedKinds: askedWidgetKinds,
    })
  }

  function handleQuickStarterRevisit(item: string) {
    if (busy || agentThinking) return
    setLocalError('')
    const nextDraft: VisualDraftState = {
      ...draft,
      revisitChange: item,
    }
    setDraft(nextDraft)
    const latestMessageForAgent = nextDraft.freeNote.trim().length > 0
      ? `${item}，${nextDraft.freeNote.trim()}`
      : item
    void dispatchAgentTurn({
      userBubbleText: item,
      latestMessageForAgent,
      nextDraft,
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
          item => !draft.dynamicFollowUpAnswers.some(existing => existing.id === item.id || (existing.label === item.label && Boolean(existing.familyHistory) === Boolean(item.familyHistory))),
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
      ...(submission.revisitAdherence !== undefined ? { revisitAdherence: submission.revisitAdherence } : {}),
      ...(submission.revisitNeeds !== undefined ? { revisitNeeds: submission.revisitNeeds } : {}),
    }
    setDraft(nextDraft)
    void dispatchAgentTurn({
      userBubbleText: submission.summaryText,
      latestMessageForAgent: submission.summaryText,
      nextDraft,
      currentAskedKinds: askedWidgetKinds,
    })
  }

  const available = Math.min(300, 1000 - draft.freeNote.trim().length - 1)

  function handleSendComposer() {
    const trimmed = chatInput.trim()
    if (!canSend || visionRequest.current) return
    if (needsRespondent) {
      const reply = readRespondentReply(trimmed)
      if (reply) answerRespondent(reply)
      else setLocalError('请先点选填写人，输入的内容会保留。')
      return
    }
    if (trimmed && trimmed.length > available) {
      setLocalError('自述已接近 1000 字，请精简补充内容，或先提交给医生。')
      return
    }
    setChatInput('')
    setLastSpokenUndo(null)
    setLocalError('')
    setVoiceNotice('')

    if (!trimmed) {
      void dispatchAgentTurn({
        fromComposer: true, userBubbleText: '', latestMessageForAgent: '', nextDraft: draft,
        currentAskedKinds: askedWidgetKinds,
      })
      return
    }

    const nextDraft = {
      ...draft,
      freeNote: [draft.freeNote.trim(), trimmed].filter(Boolean).join('；'),
    }
    const complaints = phase === 'opening' ? resolvePrevisitComplaintLabels(draft.selectedComplaints, blueprint) : []
    void dispatchAgentTurn({
      fromComposer: true,
      userBubbleText: [...complaints, trimmed].join('；'),
      latestMessageForAgent: [...complaints, trimmed].join('，'),
      nextDraft,
      currentAskedKinds: askedWidgetKinds,
    })
  }

  function triggerAttachmentPicker(kind: PrevisitAttachmentKind) {
    if (busy || agentThinking || uploadingAttachment || !onUploadAttachment) return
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
      await onUploadAttachment({
        file: prepared.file,
        kind,
        label,
      })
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
        if (previewModalRef?.attachmentId === attachmentId) setPreviewModalRef(null)
        setMessages(history => history.filter(msg => msg.sourceAttachment !== attachmentId)
          .map(msg => msg.attachments ? { ...msg, attachments: msg.attachments.filter(item => item.attachmentId !== attachmentId) } : msg)
          .filter(msg => msg.text || msg.attachments?.length))
      }
    } finally {
      setDeletingAttachmentId(null)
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
    if (phase === 'ready') {
      void submitVisual(false)
    }
  }

  function appendSpokenText(spoken: string) {
    const trimmed = spoken.trim()
    if (!trimmed) return
    const previousText = chatInputRef.current
    const nextText = (previousText.trim() ? `${previousText.trim()}，${trimmed}` : trimmed).slice(0, 300)
    setChatInput(nextText)
    setLastSpokenUndo({ previousText, addedText: nextText })
  }

  function clearPendingRetryClip() {
    if (retryClipExpireTimerRef.current !== null) {
      window.clearTimeout(retryClipExpireTimerRef.current)
      retryClipExpireTimerRef.current = null
    }
    setPendingRetryClip(null)
  }

  function retainPendingRetryClip(clip: RecordedVoiceClip) {
    clearPendingRetryClip()
    setPendingRetryClip(clip)
    retryClipExpireTimerRef.current = window.setTimeout(() => {
      retryClipExpireTimerRef.current = null
      setPendingRetryClip(null)
    }, 120_000)
  }

  function recoverDictation(partial: string, source: '院内' | '浏览器', hasRetryClip = false) {
    const text = partial.trim()
    if (text) {
      appendSpokenText(text)
      setVoiceInputMode(false)
    }
    setLocalError(text
      ? `${source}语音连接中断，已保留识别到的文字，请核对后再发送。`
      : hasRetryClip
        ? `${source}语音连接中断，本次录音已暂存，可点击「重新识别」或直接打字。`
        : source === '浏览器'
          ? '浏览器语音连接中断，请检查网络或确认工作台已保存百炼语音密钥，或直接打字。'
          : '院内语音连接中断，原有输入已保留。请检查网络后再次按住说话或直接打字。')
  }

  function resetVoiceUi(nextStatus: 'idle' | 'connecting' | 'listening' | 'holding' | 'committing' = 'idle') {
    voiceStatusRef.current = nextStatus
    setVoiceStatus(nextStatus)
    if (nextStatus === 'idle') {
      if (voiceElapsedTimerRef.current !== null) {
        window.clearInterval(voiceElapsedTimerRef.current)
        voiceElapsedTimerRef.current = null
      }
      voiceReadyRef.current = false
      voiceModeRef.current = null
      setVoiceMode(null)
      setVoiceStage('idle')
      setVoiceRecordingStarted(false)
      setVoiceAudioLevels([0.2, 0.2, 0.2, 0.2, 0.2])
      setVoiceElapsedSec(0)
      setVoiceRemainingSec(null)
    }
    setInterimTranscript('')
  }

  function cancelActiveVoice(notice?: string, closeReason?: VoiceCloseReason) {
    voiceProbe.current?.abort()
    voiceProbe.current = null
    voiceSessionTokenRef.current += 1
    if (webSpeechStopTimerRef.current !== null) {
      window.clearTimeout(webSpeechStopTimerRef.current)
      webSpeechStopTimerRef.current = null
    }
    dictationRef.current?.cancel(closeReason)
    dictationRef.current = undefined
    const recognition = recognitionRef.current
    if (recognition) {
      recognition.onresult = recognition.onerror = recognition.onend = null
      try {
        if (typeof recognition.abort === 'function') recognition.abort()
        else recognition.stop()
      } catch {
        /* ignore */
      }
      recognitionRef.current = undefined
    }
    webSpeechFinalsRef.current = []
    webSpeechInterimRef.current = ''
    webSpeechCancelledRef.current = true
    resetVoiceUi('idle')
    if (notice !== undefined) {
      setVoiceNotice(notice)
    }
  }

  function createServerVoiceCallbacks(token: number, mode: 'click' | 'hold') {
    let partial = ''
    const startElapsedClock = () => {
      if (voiceElapsedTimerRef.current !== null) return
      const startedAt = Date.now()
      voiceElapsedTimerRef.current = window.setInterval(() => {
        setVoiceElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1_000)))
      }, 250)
    }
    const stale = () => token !== voiceSessionTokenRef.current

    return {
      onPermissionState: (permState: 'prompt' | 'granted') => {
        if (stale() || voiceStatusRef.current === 'committing') return
        setVoiceStage(permState === 'prompt' ? 'prompting-permission' : 'opening-mic')
      },
      onPermissionGrantedOnly: () => {
        if (stale()) return
        dictationRef.current = undefined
        resetVoiceUi('idle')
        setVoiceNotice('麦克风已开启，请按住说话。')
      },
      onRecordingStarted: () => {
        if (stale() || voiceStatusRef.current === 'committing') return
        setVoiceRecordingStarted(true)
        setVoiceElapsedSec(0)
        startElapsedClock()
        try { navigator.vibrate?.(12) } catch { /* ignore */ }
        const activeState = mode === 'hold' ? 'holding' : 'listening'
        voiceStatusRef.current = activeState
        setVoiceStatus(activeState)
        setVoiceStage(voiceReadyRef.current ? 'recording' : 'buffering')
      },
      onAudioLevel: (rms: number) => {
        if (stale() || voiceStatusRef.current === 'committing') return
        const base = Math.max(0.14, Math.min(1, rms))
        setVoiceAudioLevels([
          Math.max(0.14, Math.min(1, base * 0.65)),
          Math.max(0.14, Math.min(1, base * 0.92)),
          base,
          Math.max(0.14, Math.min(1, base * 0.85)),
          Math.max(0.14, Math.min(1, base * 0.58)),
        ])
      },
      onRemainingSeconds: (secondsLeft: number) => {
        if (stale() || voiceStatusRef.current === 'committing') return
        setVoiceRemainingSec(secondsLeft)
      },
      onConnectionSlow: (tier: 'slow-1s' | 'slow-3s') => {
        if (stale() || voiceStatusRef.current === 'committing' || voiceReadyRef.current) return
        setVoiceStage(tier)
      },
      onMicInterrupted: () => {
        if (stale()) return
        setVoiceNotice('麦克风被系统或外部设备中断，正在识别已录内容…')
      },
      onReady: () => {
        if (stale()) return
        voiceReadyRef.current = true
        if (voiceStatusRef.current === 'committing') return
        const activeState = mode === 'hold' ? 'holding' : 'listening'
        voiceStatusRef.current = activeState
        setVoiceStatus(activeState)
        setVoiceStage('recording')
      },
      onInterim: (text: string) => {
        if (stale()) return
        partial = text
        setInterimTranscript(text)
      },
      onResult: (spoken: string) => {
        if (stale()) return
        dictationRef.current = undefined
        clearPendingRetryClip()
        resetVoiceUi('idle')
        if (spoken.trim().length > 0) {
          appendSpokenText(spoken)
          setVoiceInputMode(false)
        }
      },
      onEmpty: () => {
        if (stale()) return
        dictationRef.current = undefined
        const wasCommitting = voiceStatusRef.current === 'committing'
        resetVoiceUi('idle')
        if (wasCommitting) {
          setVoiceNotice('未识别到有效语音内容，请再试一次或直接输入文字。')
        }
      },
      onError: (reason: 'permission-denied' | 'no-device' | 'not-supported' | 'network' | 'service-error', message: string, retryClip?: RecordedVoiceClip) => {
        if (stale()) return
        dictationRef.current = undefined
        resetVoiceUi('idle')
        if (retryClip !== undefined) {
          retainPendingRetryClip(retryClip)
        }
        if (reason === 'network') recoverDictation(partial, '院内', retryClip !== undefined)
        else setLocalError(message)
      },
    }
  }

  function handleRetryPendingClip() {
    if (!voicePage || !pendingRetryClip || busy || agentThinking || voiceStatusRef.current !== 'idle') return
    const clip = pendingRetryClip
    clearPendingRetryClip()
    const token = ++voiceSessionTokenRef.current
    setLocalError('')
    setVoiceNotice('')
    setInterimTranscript('')
    voiceReadyRef.current = false
    voiceModeRef.current = 'click'
    setVoiceMode('click')
    voiceStatusRef.current = 'committing'
    setVoiceStatus('committing')
    setVoiceStage('submitting')
    dictationRef.current = replayPrevisitVoiceClip(voicePage, clip, createServerVoiceCallbacks(token, 'click'))
  }

  async function startVoiceCapture(mode: 'click' | 'hold') {
    if (busy || agentThinking || voiceStatusRef.current !== 'idle' || document.hidden) return

    setLocalError('')
    setVoiceNotice('')
    setLastSpokenUndo(null)
    clearPendingRetryClip()

    let useServer = serverVoice
    if (voicePage) {
      const cachedAvailable = getCachedPrevisitVoiceSupport(voicePage)
      if (cachedAvailable === true) {
        useServer = true
      } else {
        const probe = new AbortController()
        voiceProbe.current = probe
        voiceModeRef.current = mode
        setVoiceMode(mode)
        voiceStatusRef.current = 'connecting'
        setVoiceStatus('connecting')
        setVoiceStage('opening-mic')
        try {
          useServer = await supportsPrevisitVoice(voicePage, probe.signal)
        } catch {
          if (!probe.signal.aborted) {
            resetVoiceUi('idle')
            setLocalError('无法确认语音服务状态，未开始录音。请检查网络后再试。')
          }
          return
        } finally {
          if (voiceProbe.current === probe) voiceProbe.current = null
        }
        if (probe.signal.aborted || document.hidden) return
        setServerVoice(useServer)
      }
    }
    if (useServer && voicePage) {
      const token = ++voiceSessionTokenRef.current
      setLocalError('')
      setVoiceNotice('')
      setInterimTranscript('')
      voiceReadyRef.current = false
      voiceModeRef.current = mode
      setVoiceMode(mode)
      voiceStatusRef.current = 'connecting'
      setVoiceStatus('connecting')
      setVoiceStage('opening-mic')
      dictationRef.current = startPrevisitVoice(voicePage, createServerVoiceCallbacks(token, mode))
      return
    }

    if (!speechCtor) {
      resetVoiceUi('idle')
      setLocalError('当前语音服务不可用，可使用系统输入法听写或打字。')
      return
    }
    const token = ++voiceSessionTokenRef.current
    setLocalError('')
    setVoiceNotice('')
    setInterimTranscript('')
    webSpeechFinalsRef.current = []
    webSpeechInterimRef.current = ''
    webSpeechCancelledRef.current = false
    voiceModeRef.current = mode
    setVoiceMode(mode)
    const activeState = mode === 'hold' ? 'holding' : 'listening'
    voiceStatusRef.current = activeState
    setVoiceStatus(activeState)

    try {
      const recognition = new speechCtor()
      recognition.lang = 'zh-CN'
      recognition.continuous = true
      recognition.interimResults = true
      recognition.maxAlternatives = 1

      recognition.onresult = (event) => {
        if (token !== voiceSessionTokenRef.current) return
        let latestInterim = ''
        const startIndex = event.resultIndex ?? 0
        for (let i = startIndex; i < event.results.length; i += 1) {
          const result = event.results[i]
          const text = result?.[0]?.transcript?.trim() ?? ''
          if (!text) continue
          if (result?.isFinal !== false) {
            webSpeechFinalsRef.current.push(text)
          } else {
            latestInterim = latestInterim ? `${latestInterim}${text}` : text
          }
        }
        webSpeechInterimRef.current = latestInterim
        setInterimTranscript([...webSpeechFinalsRef.current, latestInterim].filter(Boolean).join('，'))
      }

      recognition.onerror = (event) => {
        if (token !== voiceSessionTokenRef.current) return
        const code = event?.error ?? 'unknown'
        if (code === 'aborted' || code === 'no-speech') return
        if (webSpeechStopTimerRef.current !== null) {
          window.clearTimeout(webSpeechStopTimerRef.current)
          webSpeechStopTimerRef.current = null
        }
        recognition.onresult = recognition.onerror = recognition.onend = null
        recognitionRef.current = undefined
        resetVoiceUi('idle')
        if (code === 'not-allowed' || code === 'service-not-allowed') {
          setLocalError('麦克风或语音识别权限未开启，请在浏览器设置中允许后重试，或直接打字输入。')
        } else if (code === 'audio-capture') {
          setLocalError('未检测到可用麦克风设备，请检查后重试，或直接打字输入。')
        } else if (code === 'network') {
          recoverDictation([...webSpeechFinalsRef.current, webSpeechInterimRef.current].filter(Boolean).join('，'), '浏览器')
        } else {
          setLocalError('浏览器语音识别暂不可用，请重试或直接输入文字。')
        }
      }

      recognition.onend = () => {
        if (token !== voiceSessionTokenRef.current) return
        if (webSpeechStopTimerRef.current !== null) {
          window.clearTimeout(webSpeechStopTimerRef.current)
          webSpeechStopTimerRef.current = null
        }
        recognitionRef.current = undefined
        if (webSpeechCancelledRef.current) {
          resetVoiceUi('idle')
          return
        }
        const combined = [...webSpeechFinalsRef.current, webSpeechInterimRef.current]
          .map(part => part.trim())
          .filter(Boolean)
          .join('，')
          .trim()
        resetVoiceUi('idle')
        if (combined.length > 0) {
          appendSpokenText(combined)
          setVoiceInputMode(false)
        } else {
          setVoiceNotice('未识别到有效语音内容，请再试一次或直接输入文字。')
        }
      }

      recognitionRef.current = recognition
      recognition.start()
    } catch {
      recognitionRef.current = undefined
      resetVoiceUi('idle')
      setLocalError('语音识别启动失败，请检查麦克风后重试，或直接输入文字。')
    }
  }

  function stopVoiceCapture() {
    if (voiceProbe.current) {
      cancelActiveVoice()
      return
    }
    const status = voiceStatusRef.current
    if (status !== 'connecting' && status !== 'listening' && status !== 'holding') return

    if (dictationRef.current) {
      if (voiceElapsedTimerRef.current !== null) {
        window.clearInterval(voiceElapsedTimerRef.current)
        voiceElapsedTimerRef.current = null
      }
      voiceStatusRef.current = 'committing'
      setVoiceStatus('committing')
      setVoiceStage('submitting')
      dictationRef.current.stop()
      return
    }

    const recognition = recognitionRef.current
    if (recognition) {
      const token = voiceSessionTokenRef.current
      voiceStatusRef.current = 'committing'
      setVoiceStatus('committing')
      webSpeechStopTimerRef.current = window.setTimeout(() => {
        if (token !== voiceSessionTokenRef.current) return
        webSpeechStopTimerRef.current = null
        recognition.onresult = recognition.onerror = recognition.onend = null
        recognitionRef.current = undefined
        const combined = [...webSpeechFinalsRef.current, webSpeechInterimRef.current]
          .map(part => part.trim())
          .filter(Boolean)
          .join('，')
          .trim()
        resetVoiceUi('idle')
        if (combined.length > 0) {
          appendSpokenText(combined)
          setVoiceInputMode(false)
        } else {
          setVoiceNotice('未识别到有效语音内容，请再试一次或直接输入文字。')
        }
      }, 1_500)
      try {
        recognition.stop()
      } catch {
        if (webSpeechStopTimerRef.current !== null) {
          window.clearTimeout(webSpeechStopTimerRef.current)
          webSpeechStopTimerRef.current = null
        }
        recognitionRef.current = undefined
        resetVoiceUi('idle')
      }
      return
    }

    resetVoiceUi('idle')
  }

  function handleVoiceHoldCancel(reason?: string, cause?: VoiceButtonCancelCause) {
    if ((cause === 'pointercancel' || cause === 'blur') && dictationRef.current?.isAwaitingPermission?.()) {
      dictationRef.current.markPermissionInterrupted?.()
      return
    }
    if (cause === 'pointercancel' && dictationRef.current?.hasRecordedAudio?.()) {
      stopVoiceCapture()
      return
    }
    cancelActiveVoice(reason, cause === 'pointercancel' ? 'POINTER_CANCELLED' : 'USER_CANCELLED')
  }

  const voiceActive = voiceStatus !== 'idle'
  const voiceButton = usePrevisitVoiceButton({
    active: voiceActive,
    disabled: busy || agentThinking || voiceStatus === 'committing',
    onBeginHold: () => { void startVoiceCapture('hold') },
    onCommitHold: stopVoiceCapture,
    onCancelHold: handleVoiceHoldCancel,
  })

  const queue = view.queue
  const queueStageLabel = queue === undefined
    ? ''
    : queue.priorityElevated
      ? '一级优先'
      : queue.stage === 'awaiting-triage'
        ? '待分诊'
        : '候诊中'
  const queueAheadPrimary = queue === undefined
    ? ''
    : queue.priorityElevated
      ? '优先排位'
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
      ? '一级分诊优先 · 请配合分诊引导'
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
      <div className="cm-head-bar">
        <div className="cm-brand-strip">
          {onBackToHome !== undefined ? (
            <button
              type="button"
              className="cm-head-back-btn"
              aria-label="返回院内助手首页"
              title="返回院内助手首页"
              disabled={busy || agentThinking}
              onClick={onBackToHome}
            >
              <ChevronLeftIcon />
            </button>
          ) : (
            <span className="cm-brand-ai-mark" aria-hidden="true">
              <SparklesIcon />
            </span>
          )}
          <span className="cm-brand-title">{PREVISIT_BRAND_TITLE}</span>
          <span className="cm-badge cm-badge-info">
            {view.trial !== undefined ? view.context.departmentNameZh : PREVISIT_DEPARTMENT_BADGE}
          </span>
        </div>
        <div className="cm-head-tools">
          <button
            type="button"
            className={`cm-scale-toggle${largeFont ? ' is-active' : ''}`}
            aria-pressed={largeFont}
            onClick={() => setLargeFont(prev => !prev)}
          >
            大字{largeFont && <span className="cm-scale-percent"> 125%</span>}
          </button>
          {!showReceipt && (
            <button
              type="button"
              className="cm-head-early-btn"
              aria-label="先提交，进诊室当面说"
              title="先提交，进诊室当面说"
              disabled={busy || needsRespondent}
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
              <span className="cm-queue-foot-priority">一级分诊优先排位，请配合分诊护士引导就诊</span>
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

  const renderAttachmentChips = (allowDelete: boolean, items: readonly PrevisitAttachmentRef[] = view.attachments, composing = false) => {
    if (items.length === 0) return null
    return (
      <div className="cm-attach-list" aria-label="已上传外院资料与照片">
        {items.map((att) => {
          const kindMeta = PREVISIT_ATTACHMENT_KIND_META[att.kind]
          const isPdf = att.mimeType === 'application/pdf'
          const sizeText = formatAttachmentSize(att.sizeBytes)
          return (
            <div key={att.attachmentId} className="cm-attach-chip">
              <button
                type="button"
                className="cm-attach-chip-main"
                aria-label={`预览附件 ${att.label}`}
                onClick={() => {
                  if (previews[att.attachmentId] === null) reloadPreview(att.attachmentId)
                  setPreviewModalRef(att)
                }}
              >
                <span className={`cm-attach-chip-icon${isPdf ? ' is-pdf' : ''}`} aria-hidden="true">
                  {isPdf ? <FileTextIcon /> : <CameraIcon />}
                </span>
                <span className="cm-attach-chip-meta">
                  <span className="cm-attach-chip-title">{att.label}</span>
                  <span className="cm-attach-chip-sub">
                    {kindMeta.shortLabel}{sizeText ? ` · ${sizeText}` : ''}
                    {composing && (visionStatus(att) === undefined
                      ? ' · 核验中' : allowed.includes(att) ? ' · AI 识别' : ' · 仅医生查看')}
                  </span>
                </span>
              </button>
              {!composing && sentIds.has(att.attachmentId) && visionStatus(att) && (
                <button
                  type="button"
                  className="cm-attach-retry"
                  disabled={busy || agentThinking || uploadingAttachment || deletingAttachmentId !== null || voiceStatus !== 'idle'}
                  onClick={() => { void retryRecognition(att) }}
                >
                  重新识别
                </button>
              )}
              {allowDelete && onDeleteAttachment && (
                <button
                  type="button"
                  className="cm-attach-chip-del"
                  aria-label={`移除附件 ${att.label}`}
                  disabled={busy || agentThinking || deletingAttachmentId !== null}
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
              {previews[previewModalRef.attachmentId] && (
                <a
                  className="cm-btn cm-btn-secondary"
                  href={previews[previewModalRef.attachmentId]?.url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  打开 PDF 预览
                </a>
              )}
            </div>
          ) : previews[previewModalRef.attachmentId] ? (
            <img
              className="cm-preview-img"
              src={previews[previewModalRef.attachmentId]?.url}
              alt={previewModalRef.label}
            />
          ) : (
            <p className="cm-hint">{previews[previewModalRef.attachmentId] === null ? '图片加载失败' : '正在安全加载图片预览…'}</p>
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
    const displayed = new Set(rows.map(row => row.value))
    const extra = [...new Set(draft.dynamicFollowUpAnswers.map(item => item.label))].filter(label => !displayed.has(label))
    if (extra.length > 0) rows.push({ label: '核对肯定项', value: extra.join('、') })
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

          <div className="cm-receipt-card">
            <div className="cm-receipt-row">
              <strong>填写人：</strong>
              <span>{view.respondent === null ? '未确认' : RESPONDENT_LABELS[view.respondent]}</span>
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
            {view.trial !== undefined && onRestartTrial !== undefined && (
              <button
                type="button"
                className="cm-btn cm-btn-primary"
                disabled={busy}
                onClick={() => { void onRestartTrial() }}
              >
                再试一轮
              </button>
            )}
            <button
              type="button"
              className="cm-btn cm-btn-secondary"
              disabled={busy}
              onClick={() => {
                setDraft(hydrateDraftFromContent(view.respondent, view.content))
                setPhase('opening')
                setTurnNumber(0)
                setMessages(view.attachments.length ? [{ id: 'restored', role: 'user', text: '', attachments: view.attachments }] : [])
                setActiveWidgets([])
                setHidingDeckForTurn(false)
                setAskedWidgetKinds([])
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
      ? '直接回复医助，或语音 / 拍照补充…'
      : '随时补充细节，或问医助（如“什么是压榨感？”）…'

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

        {/* The opening exchange sets respondent only. It is never a clinical answer. */}
        {view.respondent === null && (
          <div className="cm-msg-row cm-msg-ai">
            <div className="cm-ai-avatar" aria-hidden="true"><SparklesIcon /></div>
            <div className="cm-ai-bubble">
              <div className="cm-ai-text">
                你好，我是{PREVISIT_BRAND_TITLE}。<br />
                <strong>请问这次是患者本人填写，还是家属代填？</strong>
              </div>
            </div>
          </div>
        )}
        {draft.respondent === null ? (
          <div className="cm-quick-replies-slot cm-turn-enter" role="group" aria-label="确认填写人">
            <div className="cm-quick-replies cm-respondent-replies">
              {(['self', 'family'] as const).map(role => (
                <button
                  key={role}
                  type="button"
                  className="cm-quick-reply-btn"
                  disabled={busy || agentThinking || voiceActive}
                  onClick={() => answerRespondent(role)}
                >
                  {RESPONDENT_LABELS[role]}
                </button>
              ))}
            </div>
            {displayedError && <p className="cm-alert-error" role="alert">{displayedError}</p>}
          </div>
        ) : (
          <>
            {view.respondent === null && (
              <div className="cm-msg-row cm-msg-user cm-turn-enter">
                <div className="cm-user-bubble">{RESPONDENT_LABELS[draft.respondent]}</div>
              </div>
            )}
            <div className="cm-msg-row cm-msg-ai cm-turn-enter">
              <div className="cm-ai-avatar" aria-hidden="true"><SparklesIcon /></div>
              <div className="cm-ai-bubble">
                {isRevisit && <span className="cm-ai-tag">复诊极速</span>}
                <div className="cm-ai-text">
                  {isRevisit ? (
                    <strong>这次复诊，{subjectPronoun}最近的情况有什么变化？</strong>
                  ) : (
                    <strong>{subjectPronoun}今天最主要哪里不舒服？</strong>
                  )}
                  <br />
                  可以点选、打字或用语音回答，也可以发报告或药盒照片。
                </div>
              </div>
            </div>
          </>
        )}

        {/* Turn 0 Ultra-Compact Tap-to-Send Quick Replies Directly Below Opening Bubble */}
        {!needsRespondent && phase === 'opening' && (
          <div className="cm-quick-replies-slot cm-turn-enter" role="group" aria-label={isRevisit ? '复诊近期情况' : '常见主诉快捷选项'}>
            {isRevisit ? (
              <div className="cm-quick-replies">
                {PREVISIT_REVISIT_CHANGES.map(item => (
                  <button
                    key={item}
                    type="button"
                    className="cm-quick-reply-btn"
                    disabled={busy || agentThinking}
                    onClick={() => handleQuickStarterRevisit(item)}
                  >
                    {item}
                  </button>
                ))}
              </div>
            ) : (
              <div className="cm-quick-replies">
                {starterComplaints.map(option => (
                  <button
                    key={option.id}
                    type="button"
                    className="cm-quick-reply-btn"
                    disabled={busy || agentThinking}
                    title={option.desc}
                    onClick={() => handleQuickStarterComplaint(option)}
                  >
                    {option.title}
                  </button>
                ))}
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
          </div>
        )}

        {/* Dynamic Agent Conversation History */}
        {messages.map(msg => (
          msg.role === 'user' ? (
            <div key={msg.id} className="cm-msg-row cm-msg-user cm-turn-enter">
              <div className="cm-user-bubble">
                {msg.text && <span>{msg.text}</span>}
                {msg.attachments && renderAttachmentChips(!agentThinking, msg.attachments)}
              </div>
            </div>
          ) : (
            <div key={msg.id} className={`cm-msg-row cm-msg-ai${msg.previewed ? '' : ' cm-turn-enter'}`}>
              <div className="cm-ai-avatar" aria-hidden="true">
                <SparklesIcon />
              </div>
              {msg.recognized ? (
                <details className="cm-ai-bubble">
                  <summary>{msg.badge}</summary>
                  {msg.report ? (
                    <PrevisitReportCard
                      report={msg.report}
                      onPreview={() => {
                        const source = view.attachments.find(item => item.attachmentId === msg.sourceAttachment)
                        if (source) {
                          reloadPreview(source.attachmentId)
                          setPreviewModalRef(source)
                        }
                      }}
                    />
                  ) : <div className="cm-ai-text">{msg.text}</div>}
                </details>
              ) : (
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
              )}
            </div>
          )
        ))}

        {/* A preview stays outside the transcript and draft until the validated turn arrives. */}
        {agentThinking && (
          <div className="cm-msg-row cm-msg-ai cm-turn-enter">
            <div className="cm-ai-avatar" aria-hidden="true">
              <SparklesIcon />
            </div>
            {previewText ? (
              <div className="cm-ai-bubble" role="status" aria-busy="true">
                <div className="cm-ai-text">{previewText}<span className="cm-stream-cursor" aria-hidden="true" /></div>
              </div>
            ) : (
              <div className="cm-ai-bubble cm-thinking-bubble" role="status">
                <span>{recognizing ? '正在识别图片…' : '医助正在结合你的情况思考下一问'}</span>
                <span className="cm-dots" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </span>
              </div>
            )}
          </div>
        )}

        {/* Agent-Chosen Dynamic Widget Deck (0-1 widget, different per patient! Kept mounted for retry & across interjections) */}
        {phase === 'active' && activeWidgets.length > 0 && (
          <div className="cm-turn-enter" hidden={hidingDeckForTurn}>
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

        <div ref={streamEndRef} aria-hidden="true" />
      </div>

      <footer className="cm-composer">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp,application/pdf"
          className="cm-sr-file"
          aria-label="选择要上传的外院报告、化验单或药盒文件"
          disabled={needsRespondent}
          tabIndex={-1}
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
                    disabled={busy || agentThinking || uploadingAttachment}
                    onClick={() => triggerAttachmentPicker(kind)}
                  >
                    <span className="cm-attach-kind-title">{meta.title}</span>
                    <span className="cm-attach-kind-desc">{meta.desc}</span>
                  </button>
                )
              })}
            </div>
            <p className="cm-attach-sheet-note">
              仅上传合成或已脱敏资料，支持 JPG/PNG/WebP/PDF（≤5MB）。请先遮挡姓名、病历号、条码和水印。
            </p>
          </div>
        )}

        {pending.length > 0 && (
          <div className="cm-attach-tray">
            {renderAttachmentChips(true, pending, true)}
            {!checking && allowed.length > 0 && (
              <p className="cm-vision-notice">发送后将由 AI 识别 {allowed.length} 张图片，摘录用于本轮问诊。</p>
            )}
          </div>
        )}

        {phase !== 'opening' && phase !== 'ready' && displayedError && (
          <p className="cm-alert-error cm-composer-error" role="alert">{displayedError}</p>
        )}

        {(voiceStatus !== 'idle' || pendingRetryClip !== null || lastSpokenUndo !== null || voiceNotice.length > 0) && (() => {
          const isListeningState = voiceStatus === 'connecting' || voiceStatus === 'holding' || voiceStatus === 'listening'
          const elapsedText = `${String(Math.floor(voiceElapsedSec / 60)).padStart(2, '0')}:${String(voiceElapsedSec % 60).padStart(2, '0')}`
          if (voiceStatus === 'idle' && pendingRetryClip !== null) {
            return (
              <div className="cm-voice-live-bar is-retry" role="status" aria-live="polite">
                <span className="cm-voice-live-text">
                  已保留本次录音（{(pendingRetryClip.durationMs / 1_000).toFixed(1)} 秒）
                </span>
                <button
                  type="button"
                  className="cm-voice-retry-btn"
                  disabled={busy || agentThinking}
                  onClick={handleRetryPendingClip}
                >
                  重新识别
                </button>
                <button
                  type="button"
                  className="cm-voice-cancel-btn"
                  onClick={clearPendingRetryClip}
                >
                  丢弃
                </button>
              </div>
            )
          }
          if (voiceStatus === 'idle' && lastSpokenUndo !== null && voiceNotice.length === 0) {
            return (
              <div className="cm-voice-live-bar" role="status" aria-live="polite">
                <span className="cm-voice-live-text">已填入语音文字，可继续编辑</span>
                <button
                  type="button"
                  className="cm-voice-cancel-btn"
                  onClick={() => {
                    setChatInput(lastSpokenUndo.previousText)
                    setLastSpokenUndo(null)
                  }}
                >
                  撤回
                </button>
              </div>
            )
          }
          const activeStatusText = voiceStage === 'prompting-permission'
            ? '请允许使用麦克风…'
            : voiceStage === 'opening-mic'
              ? '正在开启麦克风…'
              : voiceStage === 'buffering'
                ? '已在录音，正在连接语音服务，可直接继续说话'
                : voiceStage === 'slow-1s'
                  ? '已开始录音，正在建立语音连接…'
                  : voiceStage === 'slow-3s'
                    ? '网络较慢，已在本地缓存录音，请继续说话'
                    : voiceStatus === 'holding'
                      ? '正在录音，松开结束（上滑取消）'
                      : voiceStatus === 'listening'
                        ? '正在听写，再次点击结束'
                        : '正在连接语音识别…'
          const voiceBarText = voiceButton.slideCancelling
            ? '松开取消本次语音输入'
            : interimTranscript.length > 0
              ? interimTranscript
              : voiceStatus === 'committing'
                ? (voiceReadyRef.current ? '正在整理语音转写…' : '正在提交语音…')
                : voiceStatus !== 'idle'
                  ? activeStatusText
                  : voiceNotice
          return (
            <div
              className={`cm-voice-live-bar${voiceButton.slideCancelling ? ' is-cancelling' : voiceStatus !== 'idle' ? ' is-active' : ''}`}
              role="status"
              aria-live="polite"
            >
              {voiceStatus !== 'idle' && voiceRecordingStarted && voiceStatus !== 'committing' && !voiceButton.slideCancelling ? (
                <span className="cm-voice-waveform" aria-hidden="true">
                  {voiceAudioLevels.map((level, idx) => (
                    <span
                      key={idx}
                      className="cm-voice-wave-bar"
                      style={{ transform: `scaleY(${level.toFixed(2)})` }}
                    />
                  ))}
                </span>
              ) : voiceStatus !== 'idle' ? (
                <span
                  className={`cm-voice-dot${voiceStatus === 'committing' ? ' is-committing' : voiceButton.slideCancelling ? ' is-cancelling' : ''}`}
                  aria-hidden="true"
                />
              ) : null}
              <span className="cm-voice-live-text">{voiceBarText}</span>
              {voiceRecordingStarted && isListeningState && (
                <span className="cm-voice-timer" aria-label={`已录音 ${voiceElapsedSec} 秒`}>
                  {voiceRemainingSec !== null && voiceRemainingSec <= 10 ? `剩 ${voiceRemainingSec}s` : elapsedText}
                </span>
              )}
              {voiceMode === 'click' && isListeningState && (
                <button
                  type="button"
                  className="cm-voice-cancel-btn"
                  onClick={() => cancelActiveVoice(undefined, 'USER_CANCELLED')}
                >
                  取消
                </button>
              )}
            </div>
          )
        })()}

        <IntakeProgress needsRespondent={needsRespondent} phase={phase} turnNumber={turnNumber} />
        <div className="cm-composer-inner">
          {voiceAvailable && (
            voiceInputMode ? (
              <button
                type="button"
                className="cm-composer-mic is-voice-mode"
                aria-label="切换回文字输入"
                aria-pressed="true"
                title="切回文字输入"
                disabled={busy || agentThinking || voiceStatus === 'committing'}
                onClick={() => {
                  cancelActiveVoice()
                  setLocalError('')
                  setVoiceNotice('')
                  setVoiceInputMode(false)
                  window.requestAnimationFrame?.(() => {
                    composerInputRef.current?.focus()
                  })
                }}
              >
                <KeyboardIcon />
              </button>
            ) : (
              <button
                type="button"
                className="cm-composer-mic"
                aria-label="语音输入"
                aria-pressed="false"
                title="切换到语音输入"
                disabled={busy || agentThinking}
                onClick={() => {
                  setLocalError('')
                  setVoiceNotice('')
                  setVoiceInputMode(true)
                }}
              >
                <MicIcon />
              </button>
            )
          )}
          {voiceAvailable && voiceInputMode ? (
            voiceCaptureStyle === 'click' ? (() => {
              const isClickActive = voiceStatus === 'connecting' || voiceStatus === 'listening'
              const isCommitting = voiceStatus === 'committing'
              const clickAriaLabel = isCommitting
                ? '正在转写语音'
                : isClickActive
                  ? '点击结束语音输入'
                  : '点击开始说话'
              const clickLabel = isCommitting
                ? '正在转写…'
                : isClickActive
                  ? '点击结束 识别'
                  : '点击 开始说话'
              const clickClassName = [
                'cm-voice-hold-bar',
                isClickActive ? 'is-holding' : '',
                isCommitting ? 'is-committing' : '',
              ].filter(Boolean).join(' ')
              return (
                <button
                  type="button"
                  className={clickClassName}
                  aria-label={clickAriaLabel}
                  aria-pressed={isClickActive}
                  disabled={busy || agentThinking || isCommitting}
                  onClick={() => {
                    if (isClickActive) stopVoiceCapture()
                    else void startVoiceCapture('click')
                  }}
                >
                  {clickLabel}
                </button>
              )
            })() : (() => {
              const isHolding = voiceStatus === 'connecting' || voiceStatus === 'holding'
              const isCommitting = voiceStatus === 'committing'
              const holdAriaLabel = isCommitting
                ? '正在转写语音'
                : voiceButton.slideCancelling
                  ? '松开取消语音输入'
                  : isHolding
                    ? '松开结束语音输入'
                    : '按住说话'
              const holdLabel = isCommitting
                ? '正在转写…'
                : voiceButton.slideCancelling
                  ? '松开 取消'
                  : voiceStatus === 'connecting'
                    ? (voiceRecordingStarted ? '松开 结束' : '正在连接…')
                    : voiceStatus === 'holding'
                      ? '松开 结束'
                      : '按住 说话'
              const holdBarClassName = [
                'cm-voice-hold-bar',
                isHolding ? 'is-holding' : '',
                voiceButton.slideCancelling ? 'is-cancelling' : '',
                isCommitting ? 'is-committing' : '',
              ].filter(Boolean).join(' ')
              return (
                <button
                  type="button"
                  className={holdBarClassName}
                  aria-label={holdAriaLabel}
                  aria-pressed={isHolding}
                  title="按住开始说话，松开转文字，上滑取消"
                  disabled={busy || agentThinking || isCommitting}
                  onBlur={voiceButton.onBlur}
                  onContextMenu={voiceButton.onContextMenu}
                  onKeyDown={voiceButton.onKeyDown}
                  onKeyUp={voiceButton.onKeyUp}
                  onLostPointerCapture={voiceButton.onLostPointerCapture}
                  onPointerCancel={voiceButton.onPointerCancel}
                  onPointerDown={voiceButton.onPointerDown}
                  onPointerMove={voiceButton.onPointerMove}
                  onPointerUp={voiceButton.onPointerUp}
                >
                  {holdLabel}
                </button>
              )
            })()
          ) : (
            <input
              ref={composerInputRef}
              type="text"
              maxLength={300}
              className="cm-composer-input"
              aria-label={needsRespondent ? '回复填写人' : '向医助补充病情或提问'}
              disabled={busy || agentThinking}
              placeholder={needsRespondent ? '回复“本人”或“家属”' : uploadingAttachment ? '正在压缩并安全上传资料…' : composerPlaceholder}
              value={chatInput}
              onChange={(event) => {
                setChatInput(event.currentTarget.value)
                setLastSpokenUndo(null)
                if (localError) setLocalError('')
                if (voiceNotice) setVoiceNotice('')
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                  event.preventDefault()
                  handleSendComposer()
                }
              }}
            />
          )}
          {voiceAvailable && voiceInputMode && voiceStatus === 'idle' && (
            <button
              type="button"
              className="cm-voice-mode-chip"
              aria-label={voiceCaptureStyle === 'click' ? '切换为按住说话' : '切换为点击录音'}
              title={voiceCaptureStyle === 'click' ? '切回按住说话' : '切为点击开始/点击结束'}
              disabled={busy || agentThinking}
              onClick={() => {
                setLocalError('')
                setVoiceNotice('')
                setVoiceCaptureStyle(prev => (prev === 'hold' ? 'click' : 'hold'))
              }}
            >
              {voiceCaptureStyle === 'click' ? '按住' : '点按'}
            </button>
          )}
          {!needsRespondent && onUploadAttachment && (
            <button
              type="button"
              className={`cm-composer-tool${attachSheetOpen ? ' is-active' : ''}`}
              aria-label="拍照或上传附件"
              aria-expanded={attachSheetOpen}
              disabled={busy || agentThinking || uploadingAttachment}
              onClick={() => setAttachSheetOpen(prev => !prev)}
            >
              <PaperclipIcon />
              {pending.length > 0 && (
                <span className="cm-composer-badge">{pending.length}</span>
              )}
            </button>
          )}
          <button
            type="button"
            className="cm-composer-send"
            disabled={!canSend}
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
