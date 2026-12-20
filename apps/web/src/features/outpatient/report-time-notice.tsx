import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import { ClockIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'

export function ReportTimeNotice({ detail }: { detail: DoctorCaseDetail }) {
  const [notice, setNotice] = useState('')
  const events = detail.timeAdvances
  useEffect(() => {
    if (!events?.length) return
    const key = 'clinmesh:report-time:' + detail.caseId
    const seen = sessionStorage.getItem(key)
    const pending = events.slice(events.findIndex(event => event.occurredAt === seen) + 1).filter(event => !event.calibration)
    if (!pending.length) return
    sessionStorage.setItem(key, events.at(-1)!.occurredAt)
    const minutes = pending.reduce((sum, event) => sum + event.minutes, 0)
    const duration = minutes % 60 === 0 ? minutes / 60 + ' 小时' : minutes + ' 分钟'
    setNotice(`时间已快进约 ${duration} · ${pending.length} 份报告已回传`)
  }, [detail.caseId, events])
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(''), 4000)
    return () => window.clearTimeout(timer)
  }, [notice])
  if (!notice) return null
  return createPortal(
    <div role="status" className="fixed right-4 bottom-19 z-30 flex items-center gap-2.5 rounded-lg bg-foreground px-3.5 py-2.5 text-[13px] text-background shadow-lg xl:right-99">
      <ClockIcon className="size-4" aria-hidden="true" />
      {notice}
    </div>, document.body,
  )
}
