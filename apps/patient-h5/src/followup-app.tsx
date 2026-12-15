import * as z from 'zod/mini'
import {
  channelConsentSchema,
  patientFollowupHandoffResponseSchema,
  patientFollowupReplyResponseSchema,
  patientFollowupSchema,
  patientFollowupWithdrawPlanResponseSchema,
  patientSessionSchema,
  type PatientFollowup,
  type PatientFollowupCollectionItem,
  type PatientFollowupReplyAnswer,
} from '@clinmesh/contracts/patient-channel'
import { createCell, renderTree, unmountTree, useCell } from './store.ts'

interface DraftAnswer {
  answerKind: 'option' | 'measurement' | 'text' | 'unknown'
  presence: 'present' | 'absent' | 'unknown'
  numericText?: string
  noteText?: string
  adherenceStatus?: 'adherent' | 'non-adherent' | 'discontinuation-inquiry'
  unknownReason?: 'cant-remember' | 'not-checked'
  rawLabel?: string
}

type ConfirmAction = null | 'withdraw-plan' | 'opt-out-all'

export function createFollowupController(main: HTMLElement) {
  let entryToken = ''
  let page = ''
  let exchangeRequest: AbortController | undefined
  let request: AbortController | undefined
  let pendingReplyKey = ''
  let pendingHandoffKey = ''
  let pendingWithdrawKey = ''

  const busy = createCell(false)
  const submitting = createCell(false)
  const message = createCell('')
  const followup = createCell<PatientFollowup | undefined>(undefined)
  const answers = createCell<Record<string, DraftAnswer>>({})
  const menuOpen = createCell(false)
  const confirmAction = createCell<ConfirmAction>(null)
  const handoffNote = createCell('')
  const actionBanner = createCell('')

  const restoreKey = 'patient-followup-page'
  const bindingSchema = z.strictObject({ page: z.uuid(), nonce: z.string().check(z.minLength(1)) })
  const apiErrorSchema = z.object({
    error: z.object({
      code: z.string(),
      message: z.string(),
    }),
  })

  function restoredPage() {
    const binding = bindingSchema.safeParse(history.state)
    try {
      return binding.success && sessionStorage.getItem(restoreKey) === binding.data.nonce ? binding.data.page : ''
    } catch { return '' }
  }

  function bindPage() {
    const nonce = crypto.getRandomValues(new Uint32Array(4)).join('-')
    try { sessionStorage.setItem(restoreKey, nonce) } catch {
      history.replaceState(null, '', location.pathname)
      return
    }
    history.replaceState({ page, nonce }, '', location.pathname)
  }

  function clear() {
    request?.abort()
    request = undefined
    submitting.value = false
    menuOpen.value = false
    confirmAction.value = null
    const inputs = main.querySelectorAll('input, textarea')
    inputs.forEach(el => {
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) el.value = ''
    })
    followup.value = undefined
    main.hidden = true
  }

  async function refresh() {
    if (document.hidden || !page) return
    const controller = new AbortController()
    request = controller
    const deadline = setTimeout(() => controller.abort(), 5000)
    try {
      const response = await fetch('/api/patient-channel/followup', {
        cache: 'no-store',
        headers: { 'X-Patient-Page': page },
        signal: controller.signal,
      })
      if (response.status === 401 || response.status === 403) {
        if (controller === request) {
          page = ''
          history.replaceState(null, '', location.pathname)
        }
        throw new Error()
      }
      if (!response.ok) throw new Error()
      const data = patientFollowupSchema.parse(await response.json())
      if (controller !== request) return
      followup.value = data
      message.value = ''
    } catch {
      if (controller !== request) return
      followup.value = undefined
      message.value = page ? '暂时无法更新随访信息，请检查网络后重试。' : '请联系医院重新获取链接。'
    } finally {
      clearTimeout(deadline)
      if (controller === request) main.hidden = false
    }
  }

  async function exchange(birthDate: string) {
    if (!entryToken || busy.value || !z.iso.date().safeParse(birthDate).success) return
    const controller = new AbortController()
    exchangeRequest = controller
    busy.value = true
    message.value = ''
    const deadline = setTimeout(() => controller.abort(), 8000)
    try {
      const response = await fetch('/api/patient-channel/exchange', {
        signal: controller.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entryToken, birthDate }),
        cache: 'no-store',
      })
      if (controller !== exchangeRequest) return
      if (!response.ok) {
        const temporary = response.status >= 500 || response.status === 429
        message.value = temporary
          ? '无法完成核对，请检查网络或联系医院。'
          : '核对未通过，请检查出生日期。若链接过期或已锁定，请联系医院。'
        return
      }
      const session = patientSessionSchema.parse(await response.json())
      if (controller !== exchangeRequest) return
      entryToken = ''
      if (!session.verified || session.scopeKind !== 'followup') throw new Error()
      page = z.uuid().parse(response.headers.get('x-patient-page'))
      bindPage()
      message.value = ''
      await refresh()
    } catch {
      if (controller !== exchangeRequest) return
      message.value = '无法完成核对，请检查网络或联系医院。'
    } finally {
      clearTimeout(deadline)
      if (controller === exchangeRequest) {
        exchangeRequest = undefined
        busy.value = false
      }
    }
  }

  async function submitConsent() {
    if (!page || submitting.value) return
    submitting.value = true
    message.value = ''
    actionBanner.value = ''
    try {
      const response = await fetch('/api/patient-channel/followup/consent', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'X-Patient-Page': page, 'Content-Type': 'application/json' },
        body: JSON.stringify({ agree: true }),
      })
      if (!response.ok) {
        message.value = '未能记录同意，请稍后重试。'
        return
      }
      channelConsentSchema.parse(await response.json())
      actionBanner.value = '已记录您的随访同意，请填写本期随访卡。'
      await refresh()
    } catch {
      message.value = '网络异常，请稍后重试。'
    } finally {
      submitting.value = false
    }
  }

  function updateAnswer(itemId: string, next: DraftAnswer) {
    answers.value = { ...answers.value, [itemId]: next }
  }

  function buildPayloadItems(items: PatientFollowupCollectionItem[]): PatientFollowupReplyAnswer[] | string {
    const result: PatientFollowupReplyAnswer[] = []
    for (const item of items) {
      const draft = answers.value[item.id]
      if (!draft) {
        if (item.required) return `请先完成：${item.label}`
        continue
      }
      if (draft.presence === 'unknown') {
        result.push({
          collectionItemId: item.id,
          answerKind: 'unknown',
          presence: 'unknown',
          unknownReason: draft.unknownReason ?? 'cant-remember',
          rawAnswerText: draft.unknownReason === 'not-checked' ? '没查过' : '记不清',
        })
        continue
      }
      if (item.kind === 'measurement') {
        const trimmed = draft.numericText?.trim() ?? ''
        const parsed = Number(trimmed)
        if (!trimmed || !Number.isFinite(parsed)) {
          return `请填写有效数值，或选择“记不清”／“没查过”：${item.label}`
        }
        result.push({
          collectionItemId: item.id,
          answerKind: 'measurement',
          presence: 'present',
          numericValue: parsed,
          ...(item.unit ? { unit: item.unit } : {}),
          rawAnswerText: item.unit ? `${parsed} ${item.unit}` : String(parsed),
        })
        continue
      }
      const note = draft.noteText?.trim()
      const baseLabel = draft.rawLabel ?? (draft.presence === 'present' ? '有' : '没有')
      result.push({
        collectionItemId: item.id,
        answerKind: draft.answerKind,
        presence: draft.presence,
        ...(draft.adherenceStatus ? { adherenceStatus: draft.adherenceStatus } : {}),
        ...(note ? { textValue: note } : {}),
        rawAnswerText: note ? `${baseLabel}（${note}）` : baseLabel,
      })
    }
    if (result.length === 0) return '请至少填写一项随访内容'
    return result
  }

  function isSupplementalReply(data: PatientFollowup): boolean {
    return data.canSubmitReply && data.replySummary !== null
  }

  function editableCollectionItems(data: PatientFollowup): PatientFollowupCollectionItem[] {
    if (!data.card) return []
    if (!isSupplementalReply(data) || data.pendingCollectionItemIds.length === 0) {
      return data.card.collectionItems
    }
    const pendingSet = new Set(data.pendingCollectionItemIds)
    const filtered = data.card.collectionItems.filter(item => pendingSet.has(item.id))
    return filtered.length > 0 ? filtered : data.card.collectionItems
  }

  async function submitReply() {
    const data = followup.value
    if (!page || submitting.value || !data?.card) return
    const supplemental = isSupplementalReply(data)
    const itemsOrError = buildPayloadItems(editableCollectionItems(data))
    if (typeof itemsOrError === 'string') {
      message.value = itemsOrError
      return
    }
    if (!pendingReplyKey) pendingReplyKey = crypto.randomUUID()
    const previousReplyCount = data.history.filter(item => item.kind === 'reply').length
    const previousRepliedAt = data.replySummary?.repliedAt ?? null
    submitting.value = true
    message.value = ''
    actionBanner.value = ''
    try {
      const response = await fetch('/api/patient-channel/followup/reply', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'X-Patient-Page': page, 'Content-Type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: pendingReplyKey, items: itemsOrError }),
      })
      if (!response.ok) {
        if (response.status >= 400 && response.status < 500) {
          pendingReplyKey = ''
        }
        let serverError: { code: string; message: string } | undefined
        try {
          const parsed = apiErrorSchema.safeParse(await response.json())
          if (parsed.success) serverError = parsed.data.error
        } catch {
          // 非 JSON 错误体按通用提示兜底
        }
        if (serverError?.code === 'WORK_ITEM_INVALID_UNIT') {
          message.value = serverError.message || '填写的计量单位与随访卡要求不兼容，请核对随访卡单位后重新提交。'
        } else if (response.status === 422 && serverError?.message) {
          message.value = serverError.message
        } else {
          message.value = '未能提交随访回复，请稍后重试。'
        }
        return
      }
      const reply = patientFollowupReplyResponseSchema.parse(await response.json())
      pendingReplyKey = ''
      answers.value = {}
      actionBanner.value = reply.triageSeverity === 'urgent-red-flag'
        ? '已提交随访回复并触发紧急警示，请按上方提示立即就医。'
        : supplemental
          ? '已收到您的补充回复，医护团队将及时复核。'
          : '已收到您的随访回复，医护团队将及时复核。'
      await refresh()
    } catch {
      // 响应丢失时回读最新状态，不丢失幂等键
      await refresh()
      const refreshed = followup.value
      const replyRecorded = Boolean(
        refreshed?.replySummary
        && (
          refreshed.replySummary.repliedAt !== previousRepliedAt
          || refreshed.history.filter(item => item.kind === 'reply').length > previousReplyCount
        ),
      )
      if (replyRecorded) {
        pendingReplyKey = ''
        answers.value = {}
        actionBanner.value = supplemental ? '已收到您的补充回复。' : '已收到您的随访回复。'
      } else {
        message.value = '提交时网络中断，请点击重试。'
      }
    } finally {
      submitting.value = false
    }
  }

  async function submitHandoff() {
    if (!page || submitting.value) return
    if (!pendingHandoffKey) pendingHandoffKey = crypto.randomUUID()
    submitting.value = true
    message.value = ''
    actionBanner.value = ''
    try {
      const reason = handoffNote.value.trim()
      const response = await fetch('/api/patient-channel/followup/handoff', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'X-Patient-Page': page, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idempotencyKey: pendingHandoffKey,
          ...(reason ? { reason } : {}),
        }),
      })
      if (!response.ok) {
        message.value = '未能提交转人工请求，请稍后重试。'
        return
      }
      patientFollowupHandoffResponseSchema.parse(await response.json())
      pendingHandoffKey = ''
      handoffNote.value = ''
      actionBanner.value = '已为您转接人工随访，医护人员将尽快与您联系。'
      await refresh()
    } catch {
      message.value = '网络异常，请稍后重试转人工。'
    } finally {
      submitting.value = false
    }
  }

  async function confirmWithdrawPlan() {
    if (!page || submitting.value) return
    if (!pendingWithdrawKey) pendingWithdrawKey = crypto.randomUUID()
    submitting.value = true
    message.value = ''
    actionBanner.value = ''
    try {
      const response = await fetch('/api/patient-channel/followup/withdraw-plan', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'X-Patient-Page': page, 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmed: true, idempotencyKey: pendingWithdrawKey }),
      })
      if (!response.ok) {
        message.value = '未能退出本专病随访，请稍后重试。'
        return
      }
      patientFollowupWithdrawPlanResponseSchema.parse(await response.json())
      pendingWithdrawKey = ''
      confirmAction.value = null
      menuOpen.value = false
      actionBanner.value = '您已退出本专病随访计划，不影响其他随访计划与全院通知设置。'
      await refresh()
    } catch {
      message.value = '网络异常，请稍后重试。'
    } finally {
      submitting.value = false
    }
  }

  async function confirmOptOutAll() {
    if (!page || submitting.value) return
    submitting.value = true
    message.value = ''
    actionBanner.value = ''
    try {
      const response = await fetch('/api/patient-channel/consent/opt-out', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      if (!response.ok) {
        message.value = '未能关闭全部自动随访通知，请稍后重试。'
        return
      }
      channelConsentSchema.parse(await response.json())
      confirmAction.value = null
      menuOpen.value = false
      actionBanner.value = '您已关闭本院全部自动随访通知，当前随访计划仍保留。'
      await refresh()
    } catch {
      message.value = '网络异常，请稍后重试。'
    } finally {
      submitting.value = false
    }
  }

  function QuestionField({ item }: { item: PatientFollowupCollectionItem }) {
    const currentAnswers = useCell(answers)
    const current = currentAnswers[item.id]
    const setUnknown = (unknownReason: 'cant-remember' | 'not-checked') => updateAnswer(item.id, {
      answerKind: 'unknown',
      presence: 'unknown',
      unknownReason,
      rawLabel: unknownReason === 'not-checked' ? '没查过' : '记不清',
    })

    if (item.kind === 'measurement') {
      return <fieldset className="question">
        <legend>{item.label}{item.unit ? `（${item.unit}）` : ''}</legend>
        <input
          type="number"
          inputMode="decimal"
          step="any"
          aria-label={item.label}
          placeholder={item.unit ? `请输入数值（${item.unit}）` : '请输入数值'}
          value={current?.presence === 'present' ? (current.numericText ?? '') : ''}
          onChange={event => updateAnswer(item.id, {
            answerKind: 'measurement',
            presence: 'present',
            numericText: event.currentTarget.value,
          })}
        />
        <div className="options">
          <button
            type="button"
            className={current?.unknownReason === 'cant-remember' ? 'opt active' : 'opt'}
            aria-pressed={current?.unknownReason === 'cant-remember'}
            onClick={() => setUnknown('cant-remember')}
          >记不清</button>
          <button
            type="button"
            className={current?.unknownReason === 'not-checked' ? 'opt active' : 'opt'}
            aria-pressed={current?.unknownReason === 'not-checked'}
            onClick={() => setUnknown('not-checked')}
          >没查过</button>
        </div>
      </fieldset>
    }

    const choices: Array<{ key: string; label: string; draft: DraftAnswer }> = item.kind === 'medication-adherence'
      ? item.choiceMode === 'discontinuation-intent'
        ? [
            { key: 'no-discontinuation', label: '没有停药或减量想法', draft: { answerKind: 'option', presence: 'absent', rawLabel: '没有停药或减量想法' } },
            { key: 'discontinuation', label: '想咨询能否停药或减量', draft: { answerKind: 'option', presence: 'present', adherenceStatus: 'discontinuation-inquiry', rawLabel: '想咨询能否停药或减量' } },
          ]
        : [
            { key: 'adherent', label: '按医嘱规律服药', draft: { answerKind: 'option', presence: 'present', adherenceStatus: 'adherent', rawLabel: '按医嘱规律服药' } },
            { key: 'non-adherent', label: '存在漏服或未按医嘱', draft: { answerKind: 'option', presence: 'present', adherenceStatus: 'non-adherent', rawLabel: '存在漏服或未按医嘱' } },
            { key: 'discontinuation', label: '想咨询能否停药或减量', draft: { answerKind: 'option', presence: 'present', adherenceStatus: 'discontinuation-inquiry', rawLabel: '想咨询能否停药或减量' } },
          ]
      : item.kind === 'recheck-reminder'
        ? [
            { key: 'done', label: '已完成复查', draft: { answerKind: 'option', presence: 'present', rawLabel: '已完成复查' } },
            { key: 'not-done', label: '尚未复查', draft: { answerKind: 'option', presence: 'absent', rawLabel: '尚未复查' } },
          ]
        : [
            { key: 'yes', label: '有', draft: { answerKind: 'option', presence: 'present', rawLabel: '有' } },
            { key: 'no', label: '没有', draft: { answerKind: 'option', presence: 'absent', rawLabel: '没有' } },
          ]

    return <fieldset className="question">
      <legend>{item.label}</legend>
      <div className="options">
        {choices.map(choice => {
          const selected = current?.presence !== 'unknown'
            && current?.rawLabel === choice.draft.rawLabel
          return <button
            key={choice.key}
            type="button"
            className={selected ? 'opt active' : 'opt'}
            aria-pressed={selected}
            onClick={() => updateAnswer(item.id, { ...choice.draft, ...(current?.noteText ? { noteText: current.noteText } : {}) })}
          >{choice.label}</button>
        })}
        <button
          type="button"
          className={current?.unknownReason === 'cant-remember' ? 'opt active' : 'opt'}
          aria-pressed={current?.unknownReason === 'cant-remember'}
          onClick={() => setUnknown('cant-remember')}
        >记不清</button>
        <button
          type="button"
          className={current?.unknownReason === 'not-checked' ? 'opt active' : 'opt'}
          aria-pressed={current?.unknownReason === 'not-checked'}
          onClick={() => setUnknown('not-checked')}
        >没查过</button>
      </div>
      {current && current.presence !== 'unknown' && (
        <input
          type="text"
          aria-label={`${item.label}补充说明`}
          placeholder="如有补充情况可在此填写（选填）"
          value={current.noteText ?? ''}
          onChange={event => updateAnswer(item.id, { ...current, noteText: event.currentTarget.value })}
        />
      )}
    </fieldset>
  }

  function FollowupContent({ data }: { data: PatientFollowup }) {
    const currentBanner = useCell(actionBanner)
    const currentConfirm = useCell(confirmAction)
    const currentSubmitting = useCell(submitting)
    const currentHandoffNote = useCell(handoffNote)
    return <>
      {data.replySummary?.triageSeverity === 'urgent-red-flag' && data.replySummary.medicalGuidance && (
        <section className="alert-red" role="alert">
          <h2>紧急就医提示</h2>
          <p>{data.replySummary.medicalGuidance}</p>
          <small>系统已同步升级通知随访护士与责任医生。</small>
        </section>
      )}

      {currentBanner && <section className="banner" role="status">{currentBanner}</section>}

      {currentConfirm === 'withdraw-plan' && (
        <section className="confirm-box" role="dialog" aria-label="确认仅退出本专病随访">
          <h2>确认仅退出本专病随访？</h2>
          <p>确认后将退出“{data.planTitle}”随访计划，并取消本计划未完成的随访任务。不影响您的其他专病随访计划及医院通知授权。</p>
          <div className="actions-row">
            <button type="button" className="danger" disabled={currentSubmitting} onClick={() => void confirmWithdrawPlan()}>
              {currentSubmitting ? '处理中…' : '确认退出本专病随访'}
            </button>
            <button type="button" className="secondary" disabled={currentSubmitting} onClick={() => { confirmAction.value = null }}>
              取消
            </button>
          </div>
        </section>
      )}

      {currentConfirm === 'opt-out-all' && (
        <section className="confirm-box" role="dialog" aria-label="确认关闭本院全部自动随访通知">
          <h2>确认关闭本院全部自动随访通知？</h2>
          <p>关闭后本院将不再向您发送任何自动随访通知；您的随访计划仍会保留，如需帮助仍可随时联系医护人员。</p>
          <div className="actions-row">
            <button type="button" className="danger" disabled={currentSubmitting} onClick={() => void confirmOptOutAll()}>
              {currentSubmitting ? '处理中…' : '确认关闭全部自动通知'}
            </button>
            <button type="button" className="secondary" disabled={currentSubmitting} onClick={() => { confirmAction.value = null }}>
              取消
            </button>
          </div>
        </section>
      )}

      {data.planStatus === 'revoked' ? (
        <section>
          <h2>已退出本专病随访</h2>
          <p>您已确认退出“{data.planTitle}”专病随访计划。如需重新加入，请联系门诊医生。</p>
        </section>
      ) : data.consentStatus === 'opted-out' ? (
        <section>
          <h2>已关闭本院全部自动随访通知</h2>
          <p>您的随访计划“{data.planTitle}”仍保留，但本院已停止发送自动随访通知。</p>
        </section>
      ) : data.consentStatus !== 'consented' ? (
        <article>
          <h2>{data.aiDisclosure.assistantName}</h2>
          <p>{data.aiDisclosure.summary}</p>
          <aside><strong>随访计划</strong><br />{data.planTitle}</aside>
          <button type="button" disabled={currentSubmitting} onClick={() => void submitConsent()}>
            {currentSubmitting ? '正在提交…' : '同意并开始随访'}
          </button>
        </article>
      ) : (
        <>
          {data.goals.length > 0 && (
            <section>
              <h2>当前计划目标</h2>
              <ul className="goals">
                {data.goals.map(goal => <li key={goal}>{goal}</li>)}
              </ul>
            </section>
          )}

          {data.card && data.canSubmitReply && (() => {
            const supplemental = isSupplementalReply(data)
            const editableItems = editableCollectionItems(data)
            return <form onSubmit={event => {
              event.preventDefault()
              void submitReply()
            }}>
              <h2>{supplemental ? `补充待完成随访项 · ${data.card.timepointLabel}` : `${data.card.protocolTitle} · ${data.card.timepointLabel}`}</h2>
              {supplemental && (
                <p>您此前有必答项选择了“记不清”或“没查过”，拿到结果后可在此补充提交。</p>
              )}
              {!supplemental && data.card.educationNodes.map(node => (
                <aside key={node.title}><strong>{node.title}</strong><br />{node.summary}</aside>
              ))}
              {editableItems.map(item => <QuestionField key={item.id} item={item} />)}
              <button type="submit" disabled={currentSubmitting}>
                {currentSubmitting ? '正在提交…' : supplemental ? '提交补充回复' : '提交随访回复'}
              </button>
            </form>
          })()}

          {data.replySummary && (
            <section>
              <h2>本期随访回复已记录</h2>
              {data.replySummary.items.map(entry => (
                <p className="row" key={entry.collectionItemId}>
                  <span>{entry.label}</span>
                  <strong>{entry.answerText}</strong>
                </p>
              ))}
            </section>
          )}
        </>
      )}

      {data.canRequestHandoff && (
        <section>
          <h2>需要人工协助？</h2>
          {data.handoffRequested && <p role="status"><strong>已申请转人工随访，医护人员将尽快与您联系。</strong></p>}
          <label>
            转人工说明（选填）
            <input
              type="text"
              placeholder="例如：想咨询停药或约诊问题"
              value={currentHandoffNote}
              onChange={event => { handoffNote.value = event.currentTarget.value }}
            />
          </label>
          <button type="button" className="secondary" disabled={currentSubmitting} onClick={() => void submitHandoff()}>
            {currentSubmitting ? '处理中…' : '转人工'}
          </button>
        </section>
      )}

      {data.history.length > 0 && (
        <section>
          <h2>历史随访记录</h2>
          {data.history.map(item => (
            <div className="history-item" key={item.attemptId}>
              <p><strong>{item.summary}</strong></p>
              {item.items?.map(qa => <small key={qa.label}>{qa.label}：{qa.answerText}</small>)}
            </div>
          ))}
        </section>
      )}
    </>
  }

  function FollowupApp() {
    const data = useCell(followup)
    const currentMenuOpen = useCell(menuOpen)
    const currentBusy = useCell(busy)
    const currentMessage = useCell(message)
    return <>
      <header className="top-bar">
        <h1>院后随访</h1>
        {data && (data.canWithdrawPlan || data.canOptOutAll) && (
          <div className="menu-wrap">
            <button
              type="button"
              className="menu-btn"
              aria-expanded={currentMenuOpen}
              aria-haspopup="menu"
              onClick={() => { menuOpen.value = !menuOpen.value }}
            >退订设置</button>
            {currentMenuOpen && (
              <div className="menu-panel" role="menu" aria-label="退订选项">
                {data.canWithdrawPlan && (
                  <button
                    type="button"
                    role="menuitem"
                    className="menu-item"
                    onClick={() => { menuOpen.value = false; confirmAction.value = 'withdraw-plan' }}
                  >仅退出本专病随访</button>
                )}
                {data.canOptOutAll && (
                  <button
                    type="button"
                    role="menuitem"
                    className="menu-item"
                    onClick={() => { menuOpen.value = false; confirmAction.value = 'opt-out-all' }}
                  >关闭本院全部自动随访通知</button>
                )}
              </div>
            )}
          </div>
        )}
      </header>
      {data ? <FollowupContent data={data} /> : entryToken ? (
        <form autoComplete="off" onSubmit={event => {
          event.preventDefault()
          const input = event.currentTarget.querySelector('input')!
          void exchange(input.value)
          input.value = ''
        }}>
          <h2>请核对本人信息</h2>
          <label>出生日期<input required type="date" autoComplete="off" /></label>
          <button disabled={currentBusy}>{currentBusy ? '核对中…' : '核对并查看'}</button>
        </form>
      ) : page && !currentMessage && <p>正在加载随访信息…</p>}
      <p role="status">{currentMessage || (!page && !entryToken ? '请联系医院重新获取链接。' : '')}</p>
      {currentMessage && page && !data && (
        <button type="button" onClick={() => { message.value = ''; void refresh() }}>重新加载</button>
      )}
    </>
  }

  function restore(onMismatch: () => void) {
    if (document.hidden) return clear()
    if (page && history.state && restoredPage() !== page) return onMismatch()
    if (!page) {
      main.hidden = false
      return
    }
    clear()
    void refresh()
  }

  function mount(onMismatch: () => void) {
    clear()
    exchangeRequest?.abort()
    exchangeRequest = undefined
    renderTree(null, main)
    busy.value = false
    submitting.value = false
    message.value = ''
    actionBanner.value = ''
    answers.value = {}
    handoffNote.value = ''
    pendingReplyKey = ''
    pendingHandoffKey = ''
    pendingWithdrawKey = ''
    entryToken = location.hash.slice(1)
    if (entryToken) {
      try { sessionStorage.removeItem(restoreKey) } catch { /* Restoration is disabled without tab storage. */ }
    }
    page = entryToken ? '' : restoredPage()
    if (!page) history.replaceState(null, '', location.pathname)
    renderTree(<FollowupApp />, main)
    restore(onMismatch)
  }

  function unmount() {
    clear()
    exchangeRequest?.abort()
    exchangeRequest = undefined
    unmountTree(main)
  }

  return { mount, restore, clear, unmount }
}
