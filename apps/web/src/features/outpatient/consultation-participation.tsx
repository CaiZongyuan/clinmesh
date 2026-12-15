import type { ClinicianParticipationInput } from '@clinmesh/contracts/patient-channel-issue'
import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import { Button } from '@clinmesh/ui/components/button'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from '@clinmesh/ui/components/input-group'
import { interruptClinicalCapture } from '../voice/index.ts'
import { useState } from 'react'

type Mode = ClinicianParticipationInput['mode']
type Answer = ClinicianParticipationInput['answer']
export type Participate = (mode: Mode, version: number, answer: Answer) => Promise<void>
const labels = { 'simulated-agent': 'AI 患者', 'face-to-face': '真人面对面', 'human-roleplay': '独立设备' } as const
const modes = Object.keys(labels) as Mode[]

export function ConsultationParticipation({ consultation, participate, interrupt }: {
  consultation: NonNullable<DoctorCaseDetail['consultation']>
  participate: Participate
  interrupt: () => void
}) {
  const [target, setTarget] = useState<Mode>()
  const [answer, setAnswer] = useState('')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const current = consultation.mode ?? 'simulated-agent'
  const last = consultation.turns.findLast(turn => turn.kind === 'text')
  const submit = async (mode: Mode, response?: Answer) => {
    setBusy(true)
    setFailed(false)
    try {
      if (!response) interruptClinicalCapture()
      interrupt()
      await participate(mode, consultation.version, response)
      setTarget(undefined)
      setAnswer('')
    } catch { setFailed(true) }
    finally { setBusy(false) }
  }
  return <div className="flex shrink-0 flex-col gap-1 text-xs" data-agent-hidden="">
    <div className="flex flex-wrap items-center gap-1" aria-label="当前应答方">
      {modes.map(mode => <Button type="button" size="xs" key={mode} aria-pressed={mode === current}
        variant={mode === current ? 'secondary' : 'outline'} disabled={busy || mode === current}
        onClick={() => setTarget(mode)}>{labels[mode]}</Button>)}
    </div>
    {current === 'human-roleplay' && <p>由管理员另行签发入口，未接入或失效时请核对，AI 不代答。</p>}
    {target ? <div className="flex flex-wrap items-center gap-1">
      <span>切换到{labels[target]}，丢弃未提交的录音尾段和回答，撤销旧入口。{last?.speaker === 'doctor' && '待答问题将移交。'}</span>
      <Button type="button" size="xs" data-agent-confirm="" disabled={busy} onClick={() => void submit(target)}>确认切换</Button>
      <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={() => setTarget(undefined)}>取消</Button>
    </div> : current === 'face-to-face' && last?.speaker === 'doctor' && <InputGroup>
      <InputGroupTextarea rows={1} aria-label="患者原话" placeholder="核对患者原话" maxLength={2000} disabled={busy}
        value={answer} onChange={event => setAnswer(event.target.value)} />
      <InputGroupAddon align="inline-end"><InputGroupButton type="button" data-agent-confirm="" disabled={busy || !answer.trim()}
        onClick={() => void submit(current, { doctorTurnId: last.id, message: answer.trim() })}>确认记录回答</InputGroupButton></InputGroupAddon>
    </InputGroup>}
    {failed && <p role="alert" className="text-destructive">未能确认提交，请核对当前应答方、问题和权限。</p>}
  </div>
}
