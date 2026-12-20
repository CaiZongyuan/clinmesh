import { Button } from '@clinmesh/ui/components/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@clinmesh/ui/components/select'
import { PrinterIcon } from 'lucide-react'
import { useRef, useState, type ReactNode } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

const zoomLevels = [70, 80, 90, 100, 110, 125, 150]

export function ClinicalDocumentPaper({ children, locale, printable = true }: { printable?: boolean; children: ReactNode; locale: WorkspaceLocale }) {
  const [percent, setPercent] = useState(100)
  const paper = useRef<HTMLElement>(null)
  const zh = locale === 'zh-CN'
  function print() {
    const body = paper.current
    if (!body) return
    body.dataset.printRecord = ''
    try {
      window.print()
    } finally {
      delete body.dataset.printRecord
    }
  }
  return <div className="min-w-0 space-y-2">
    <div className="flex flex-wrap items-center justify-end gap-2">
      <Select value={String(percent)} onValueChange={value => { if (value) setPercent(Number(value)) }}>
        <SelectTrigger className="w-24" aria-label={zh ? '病历缩放比例' : 'Document zoom'}>
          <SelectValue>{percent}%</SelectValue>
        </SelectTrigger>
        <SelectContent>{zoomLevels.map(level => <SelectItem key={level} value={String(level)}>{level}%</SelectItem>)}</SelectContent>
      </Select>
      {printable && <Button type="button" size="sm" variant="outline" onClick={print}>
        <PrinterIcon data-icon="inline-start" />{zh ? '打印病历' : 'Print record'}
      </Button>}
    </div>
    <article className="min-w-0 rounded-lg border bg-card p-4 break-words shadow-xs" ref={paper}
      data-clinical-document-signed-paper="" style={{ zoom: percent / 100 }}>
      {children}
    </article>
  </div>
}
