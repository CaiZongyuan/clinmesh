import type {
  AmbientTelemetryEntry,
  AmbientTriggerRunOutcome,
  AmbientTurnProgress,
} from '@clinmesh/contracts/encounter-review'

export interface ConsultationFactsCollectionResult {
  readonly totalTurns: number
  readonly completedTurns: number
  readonly pendingTurns: number
  readonly failedTurns: number
  readonly failedTurnIndices: readonly number[]
  readonly extractedTurnIds: readonly string[]
  readonly failedInThisRun: readonly {
    readonly turnId: string
    readonly turnIndex: number
    readonly code: string
    readonly summary: string
  }[]
  readonly telemetry: readonly AmbientTelemetryEntry[]
  readonly latestFactVersion: number
  readonly turnProgress: AmbientTurnProgress
}

export interface NormalizedAmbientError {
  readonly code: string
  readonly summary: string
  readonly errorMessage: string
  readonly outcome: AmbientTriggerRunOutcome
  readonly retryable: boolean
  readonly isRevisionRace: boolean
  readonly stopKind: 'timeout' | 'cancelled' | 'superseded' | 'invalid-output' | 'service-stopped' | 'failed'
}

const REVISION_RACE_CODES = new Set([
  'EXPECTED_VERSION_CONFLICT',
  'CHANGESET_REV_CONFLICT',
  'CHANGESET_REVISION_CONFLICT',
  'CHANGESET_PREVIEW_STALE',
  'CHANGESET_GROUP_MISMATCH',
])

const REVISION_RACE_PATTERN = /EXPECTED_VERSION_CONFLICT|CHANGESET_REV_CONFLICT|CHANGESET_REVISION_CONFLICT|CHANGESET_PREVIEW_STALE|CHANGESET_GROUP_MISMATCH|版本冲突|并发修订|版本已变化/

const REPRODUCTIVE_HISTORY_CUE_PATTERN = /月经|经期|经量|痛经|绝经|闭经|末次月经|LMP|初潮|周期|孕\s*\d|产\s*\d|怀孕|妊娠|分娩|流产|剖宫产|顺产|生育|绝育|G\d+P\d+/iu

// shortcut: 按关键词识别更正与指代，漏掉的说法会在前序缺口未补齐时按独立回答先行提取；需要更高召回时改由抽取模型标注依赖关系。
const DEPENDENT_CORRECTION_TURN_PATTERN = /错了|说错|搞错|记错|更正|纠正|改成|刚才|前面|上一|上面|不是我|其实是|应该是|补充一下|不对(?![劲称])|不是[^。！？!?]*[，,、；;\s](?:而)?是/u

function safeText(value: unknown, fallback: string, max: number): string {
  if (typeof value !== 'string') return fallback
  const cleaned = value
    .replace(/(?:Bearer\s+[\w.\-+/=]+|sk-[A-Za-z0-9_-]{8,})/gi, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
  return (cleaned.length > 0 ? cleaned : fallback).slice(0, max)
}

function readErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return ''
  if ('code' in error && typeof error.code === 'string' && error.code.trim().length > 0) {
    return error.code.trim().slice(0, 128)
  }
  if ('name' in error && typeof error.name === 'string' && error.name === 'InvalidVisitFactSource') {
    return 'INVALID_VISIT_FACT_SOURCE'
  }
  return ''
}

function readAbortReasonTag(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  if ('abortReason' in error && typeof error.abortReason === 'string' && error.abortReason.trim().length > 0) {
    return error.abortReason.trim()
  }
  return undefined
}

function readRawMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    return error.message
  }
  return ''
}

export function normalizeAmbientError(error: unknown): NormalizedAmbientError {
  const rawMessage = readRawMessage(error)
  const code = readErrorCode(error)
  const abortReason = readAbortReasonTag(error)
  const cancelledFlag = Boolean(error && typeof error === 'object' && 'cancelled' in error && error.cancelled === true)

  if (REVISION_RACE_CODES.has(code) || REVISION_RACE_PATTERN.test(rawMessage)) {
    return {
      code: code || 'REVISION_CONFLICT',
      summary: '草稿已被医生或更新的临床事件修订，本次后台整理已让位',
      errorMessage: '草稿版本已更新，本次整理已让位',
      outcome: 'superseded',
      retryable: false,
      isRevisionRace: true,
      stopKind: 'superseded',
    }
  }

  if (code === 'INVALID_VISIT_FACT_SOURCE') {
    const safeMsg = safeText(rawMessage, '就诊事实出处不符', 200)
    return {
      code: 'INVALID_VISIT_FACT_SOURCE',
      summary: '就诊事实出处校验未通过，未写入异常内容，原始问答已保存',
      errorMessage: safeMsg,
      outcome: 'invalid-output',
      retryable: true,
      isRevisionRace: false,
      stopKind: 'invalid-output',
    }
  }

  if (code === 'AI_TIMEOUT' || code === 'LLM_TIMEOUT' || /timeout|timed out|超时/i.test(rawMessage)) {
    if (abortReason === 'superseded') {
      return {
        code: 'AMBIENT_SUPERSEDED',
        summary: '已被更新的临床事件替代',
        errorMessage: '已被更新的临床事件替代',
        outcome: 'superseded',
        retryable: false,
        isRevisionRace: false,
        stopKind: 'superseded',
      }
    }
    if (abortReason === 'paused') {
      return {
        code: 'AMBIENT_PAUSED',
        summary: '已暂停后台整理',
        errorMessage: '已暂停后台整理',
        outcome: 'paused',
        retryable: true,
        isRevisionRace: false,
        stopKind: 'cancelled',
      }
    }
    if (abortReason === 'service-stop') {
      return {
        code: 'SERVICE_STOPPED',
        summary: '后台整理未完成',
        errorMessage: '后台整理服务已停止',
        outcome: 'service-stopped',
        retryable: true,
        isRevisionRace: false,
        stopKind: 'service-stopped',
      }
    }
    if (cancelledFlag) {
      return {
        code: 'AI_CANCELLED',
        summary: '后台整理已取消，原始问答已保存，可点击重试',
        errorMessage: '后台整理请求已取消',
        outcome: 'superseded',
        retryable: true,
        isRevisionRace: false,
        stopKind: 'cancelled',
      }
    }
    return {
      code: 'AI_TIMEOUT',
      summary: '后台整理响应超时，原始问答已保存，可点击重试',
      errorMessage: '模型响应超时',
      outcome: 'timeout',
      retryable: true,
      isRevisionRace: false,
      stopKind: 'timeout',
    }
  }

  if (code === 'AI_RESPONSE_INVALID' || code === 'AMBIENT_OUTPUT_INVALID') {
    return {
      code: 'AI_RESPONSE_INVALID',
      summary: '本轮模型输出未通过原话或结构校验，未写入异常内容，原始问答已保存',
      errorMessage: '本轮输出未通过结构化或原话校验，原始问答已保存',
      outcome: 'invalid-output',
      retryable: true,
      isRevisionRace: false,
      stopKind: 'invalid-output',
    }
  }

  if (
    code === 'MODEL_DISABLED'
    || code === 'MODEL_REQUEST_LIMIT'
    || code === 'MODEL_TOKEN_LIMIT'
    || code === 'MODEL_CNY_LIMIT'
    || code === 'MODEL_METERING_UNAVAILABLE'
    || code === 'MODEL_RETRY_DISABLED'
    || code === 'MODEL_LEDGER_UNAVAILABLE'
    || code === 'MODEL_CONCURRENCY_LIMIT'
    || code === 'MODEL_BACKGROUND_SHARE_LIMIT'
  ) {
    return {
      code,
      summary: '模型配额或策略暂不允许后台整理，不影响人工正常书写病历',
      errorMessage: `模型执行受限（${code}）`,
      outcome: 'failed',
      retryable: true,
      isRevisionRace: false,
      stopKind: 'failed',
    }
  }

  if (code === 'AI_AUTH_FAILED' || code === 'LLM_AUTH_FAILED') {
    return {
      code: 'AI_AUTH_FAILED',
      summary: '模型服务鉴权失败，不影响人工正常书写病历',
      errorMessage: '模型服务鉴权失败',
      outcome: 'failed',
      retryable: true,
      isRevisionRace: false,
      stopKind: 'failed',
    }
  }

  if (code === 'AI_REQUEST_TOO_LARGE' || code === 'AI_RESPONSE_TOO_LARGE') {
    return {
      code,
      summary: '本轮病历上下文超出模型单次处理上限，请点击重试或分步整理',
      errorMessage: '模型请求或响应超出大小上限',
      outcome: 'failed',
      retryable: true,
      isRevisionRace: false,
      stopKind: 'failed',
    }
  }

  const normalizedCode = code || 'AMBIENT_RUN_FAILED'
  return {
    code: normalizedCode,
    summary: '后台病历整理暂未完成，原始问答已保存，可继续手动编辑或点击重试',
    errorMessage: safeText(
      normalizedCode === 'AMBIENT_RUN_FAILED' ? undefined : `后台整理异常（${normalizedCode}）`,
      '后台病历整理异常中断，可点击重试',
      500,
    ),
    outcome: 'failed',
    retryable: true,
    isRevisionRace: false,
    stopKind: 'failed',
  }
}

export function shortFailureReasonZh(code: string): string {
  if (code === 'AI_TIMEOUT' || code === 'LLM_TIMEOUT') return '超时'
  if (code === 'AI_RESPONSE_INVALID' || code === 'INVALID_VISIT_FACT_SOURCE') return '原话或结构校验未通过'
  if (code === 'AI_AUTH_FAILED' || code === 'LLM_AUTH_FAILED') return '鉴权失败'
  if (code.startsWith('MODEL_')) return '受模型策略限制'
  if (code === 'PRIOR_TURN_GAP') return '等待前序轮次补齐'
  return '暂未完成'
}

export function formatTurnProgressSummary(
  progress: AmbientTurnProgress,
  failureCode?: string,
): string {
  if (progress.total === 0) return '当前无待提取的问诊轮次'
  const base = `已提取 ${progress.completed}/${progress.total} 轮问诊信息`
  if (progress.failed > 0) {
    const which = progress.failedTurnIndices && progress.failedTurnIndices.length > 0
      ? `第 ${progress.failedTurnIndices.join('、')} 轮`
      : `${progress.failed} 轮`
    const reason = failureCode ? shortFailureReasonZh(failureCode) : '暂未完成'
    const pendingTail = progress.pending > 0 ? `，另有 ${progress.pending} 轮待按序核对` : ''
    return `${base}，${which}${reason}${pendingTail}，原始问答已保存`
  }
  if (progress.pending > 0) {
    return `${base}，尚有 ${progress.pending} 轮待处理或按序核对`
  }
  return `${base}`
}

export function hasExplicitReproductiveQuote(field: string, quote: string): boolean {
  if (field !== 'menstrualHistory' && field !== 'obstetricHistory') return true
  return REPRODUCTIVE_HISTORY_CUE_PATTERN.test(quote)
}

// shortcut: 按称谓识别，亲友先于线索出现即不采信，宁可漏写；称谓在前一句段时识别不到，需要时改由事实抽取的 subject 判定。
const FEMALE_RELATIVE = '女儿|闺女|孙女|(?<!姨)妈|母亲|姐|妹|姨(?!妈)|姑|嫂|婆|奶奶|姥姥|妻子|媳妇|爱人|太太|亲戚|朋友|同事|同学|邻居|她'
const FEMALE_RELATIVE_PATTERN = new RegExp(FEMALE_RELATIVE, 'u')
const RELATIVE_PATTERN = new RegExp(`${FEMALE_RELATIVE}|爸|父亲|儿子|孙子|哥|弟|丈夫|老公|爷|外公|叔|伯|舅|(?<!其)他(?!汀)`, 'u')

/** 听写原话说的是亲友而非患者本人的月经生育或过敏情况。 */
export function describesRelative(field: string, text: string): boolean {
  const allergy = field === 'allergyHistory'
  const relative = text.search(allergy ? RELATIVE_PATTERN : FEMALE_RELATIVE_PATTERN)
  return relative >= 0 && (allergy ? /过敏/u : REPRODUCTIVE_HISTORY_CUE_PATTERN).test(text.slice(relative))
}

export function isDependentOrCorrectionTurn(text: string): boolean {
  return DEPENDENT_CORRECTION_TURN_PATTERN.test(text)
}
