import type { ClinicalDocumentContent, DoctorCaseDetail } from '@clinmesh/contracts/his'
import { Button } from '@clinmesh/ui/components/button'
import { PauseIcon, PlayIcon, Undo2Icon } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { SourceLink } from './source-window.tsx'

type Field = keyof ClinicalDocumentContent
type Turn = NonNullable<DoctorCaseDetail['consultation']>['turns'][number]

// 仅归类完整问答。保留患者限定词和否认语义，不把回答提升为查体、诊断或治疗事实。
function classify(question: string, reply: string): Field | undefined {
  if (/更正|说错|不是这个|记错|说反/.test(reply)) return
  if (/家族|家人|亲属|父母|家里/.test(question) && /父亲|母亲|爸爸|妈妈|兄弟|姐妹|哥哥|姐姐|爷爷|奶奶|家人|家族/.test(reply)) return 'familyHistory'
  if (/过敏/.test(question) && /过敏/.test(reply)) return 'allergyHistory'
  if (/既往|以前|过去|病史/.test(question) && /以前|既往|病史|曾经|确诊|服用/.test(reply)) return 'priorMedicalHistory'
  if (/发作|症状|不适|持续|多久|气短|出汗|缓解|哪里不舒服|胸/.test(question)
    && /分钟|小时|休息|气短|出汗|冷汗|恶心|胸|头晕|疼|痛|活动|呼吸|晕厥/.test(reply)) return 'historyOfPresentIllness'
  return
}

type Source = { question: Turn; answer: Turn; field: Field }
export function consultationPairs(turns: Turn[]): Source[] {
  return turns.flatMap((answer, index) => {
    const question = turns[index - 1]
    if (!question || question.speaker !== 'doctor' || question.kind !== 'text'
      || answer.speaker !== 'patient' || answer.kind !== 'text'
      || !['patient-agent', 'patient-channel'].includes(answer.source)
      || question.sequence + 1 !== answer.sequence) return []
    const field = classify(question.messageText, answer.messageText)
    return field ? [{ field, question, answer }] : []
  })
}

/** 问诊补充是当前就诊的可撤销草稿投影，不向服务端冒充医生发起编辑。 */
export function useConsultationRecord(turns: Turn[], initial: ClinicalDocumentContent, options: {
  enabled: boolean
  zh: boolean
  protectedField: (field: Field) => boolean
  append: (field: Field, value: string) => void
}) {
  const { enabled, zh, protectedField, append } = options
  const [pauseAt, pause] = useState<number>()
  const [ignored, omit] = useState<string[]>([])
  const sources = enabled ? consultationPairs(turns).filter(item => !ignored.includes(item.answer.id) && (pauseAt === undefined || item.answer.sequence <= pauseAt)) : []
  const content = { ...initial }
  const projected: Source[] = []
  const pending: Source[] = []
  for (const entry of sources) {
    const { field, answer } = entry
    const text = answer.messageText.trim()
    const previous = content[field] ?? ''
    if (!text) continue
    const addition = (zh ? '患者补述：' : 'Patient reports: ') + text
    if (previous.split('\n').some(line => line.trim() === addition)) continue
    const next = [previous, addition].filter(Boolean).join('\n')
    const changedPolarity = ['气短', '出汗', '恶心', '头晕', '胸痛', '胸闷', '晕厥'].some(term =>
      text.includes(term) && previous.includes(term) && /没有|否认|无|不伴/.test(text) !== /没有|否认|无|不伴/.test(previous))
    if (changedPolarity || protectedField(field) || next.length > (field === 'historyOfPresentIllness' ? 5000 : 4000)
      || (field !== 'historyOfPresentIllness' && previous.trim() !== '')) {
      pending.push(entry)
    } else {
      content[field] = next
      projected.push(entry)
    }
  }
  const latest = projected.at(-1)
  const toolbar = enabled && <div className="ml-auto flex items-center gap-1">
    {latest && <Button agentResponsibility variant="ghost" size="xs" onClick={() => omit(ids => [...ids, latest.answer.id])}>
      <Undo2Icon aria-hidden="true" />{zh ? '撤销更新' : 'Undo update'}
    </Button>}
    <Button agentResponsibility variant="ghost" size="xs" className="text-info" aria-pressed={pauseAt !== undefined}
      onClick={() => pause(pauseAt === undefined ? turns.at(-1)?.sequence ?? 0 : undefined)}>
      {pauseAt === undefined ? <PauseIcon aria-hidden="true" /> : <PlayIcon aria-hidden="true" />}
      {pauseAt === undefined ? (zh ? '暂停整理' : 'Pause notes') : (zh ? '继续整理' : 'Resume notes')}
    </Button>
  </div>
  function fieldSource(field: Field, label: string): ReactNode {
    const items = sources.filter(entry => entry.field === field)
    if (!items.length) return null
    const title = (zh ? '问诊依据 · ' : 'Consultation · ') + label
    return <div className="flex flex-wrap items-center gap-2 text-xs" data-agent-hidden="">
      <SourceLink title={title} label={title} zh={zh}>
        {items.map(({ question, answer }) => <div key={answer.id}>
          <p className="text-muted-foreground">{question.messageText}</p><p>{answer.messageText}</p>
        </div>)}
      </SourceLink>
      {pending.filter(entry => entry.field === field).map(({ answer }) => {
        const next = [content[field], (zh ? '患者补述：' : 'Patient reports: ') + answer.messageText.trim()].filter(Boolean).join('\n')
        return <div key={answer.id} className="flex w-full flex-wrap items-center gap-1 rounded-md bg-warning/10 px-2 py-1">
          <span className="min-w-24 flex-1">{zh ? '待核对 · ' : 'Review · '}{answer.messageText}</span>
          <Button agentResponsibility size="xs" variant="link" disabled={next.length > (field === 'historyOfPresentIllness' ? 5000 : 4000)}
            onClick={() => append(field, next)}>{zh ? '追加到' + label : 'Append to ' + label}</Button>
          <Button agentResponsibility size="xs" variant="ghost" onClick={() => omit(ids => [...ids, answer.id])}>{zh ? '保留原文' : 'Keep text'}</Button>
        </div>
      })}
    </div>
  }
  return { content, toolbar, fieldSource, protectField(field: Field) {
    const ids = projected.filter(entry => entry.field === field).map(entry => entry.answer.id)
    if (ids.length) omit(old => [...old, ...ids])
  } }
}
