import type { Presentation } from '@clinmesh/contracts/patient-channel'
import { PatientBodyAtlas } from '@clinmesh/openui/patient'
import { Button } from '@clinmesh/ui/components/button'

const box = 'mt-2.5 rounded-[14px] border border-border bg-card px-4 py-3 text-foreground'
const badge = 'rounded-md bg-warning/10 px-2 py-1 text-xs font-semibold text-warning'

export function AssistantCard({ card, answer, disabled = false }: {
  card: Presentation
  answer?: (message: string) => void
  disabled?: boolean
}) {
  function content() {
    switch (card.type) {
      case 'location':
        return answer && <div className={box}><PatientBodyAtlas disabled={disabled} onSend={answer} /></div>
      case 'timeline':
        return <div className={box}>
          <ol className="pl-1">{card.items.map(({ id, time, quote }) => {
            const when = time && quote.startsWith(time) && time !== quote ? time : null
            return <li key={id} className="group relative pb-2.5 pl-6 pt-1 text-[15px] leading-normal">
              <span aria-hidden="true" className="absolute bottom-[-6px] left-2 top-5 w-px bg-border group-last:hidden" />
              <span aria-hidden="true" className="absolute left-[3px] top-2.5 size-[11px] rounded-full border-2 border-info bg-card group-last:bg-info" />
              {when && <span className="block text-[12.5px] text-muted-foreground">{when}</span>}
              {when ? quote.slice(when.length) : quote}
            </li>
          })}</ol>
          {answer && <div className="mt-2 flex gap-2">
            <Button type="button" className="flex-1" disabled={disabled} onClick={() => answer('对的')}>对的</Button>
            <Button type="button" className="flex-1" variant="outline" disabled={disabled} onClick={() => answer('有要改的')}>有要改的</Button>
          </div>}
        </div>
      case 'metric':
        return card.items.map(item => <div className={box} key={item.id}>
          <div className="text-sm text-muted-foreground">{item.name}</div>
          <div className="mt-1 flex items-baseline gap-2 text-sm">
            <b className="text-[28px] leading-normal tabular-nums">{item.value}</b>
            <span className="text-muted-foreground">{item.unit}</span>
            {item.interpretation && <span className={badge + ' ml-auto self-center'}>{item.interpretation}</span>}
          </div>
          <dl className="mt-2.5 grid grid-cols-[auto_1fr] gap-x-3.5 gap-y-1 border-t border-border pt-2.5 text-[13.5px]">
            <dt className="text-muted-foreground">参考范围</dt><dd>{item.ref}</dd>
            <dt className="text-muted-foreground">来源</dt><dd>{item.source} · {item.date}</dd>
          </dl>
        </div>)
      case 'document':
        return card.items.map(item => <div role="group" aria-label={item.name} className={box + ' flex items-center gap-3 px-3'} key={item.id}>
          <div aria-hidden="true" className="h-14 w-11 shrink-0 rounded-md border border-border bg-muted p-2">
            <div className="h-full bg-[repeating-linear-gradient(var(--border)_0_2px,transparent_2px_6px)]" />
          </div>
          <div className="min-w-0 flex-1"><strong className="text-[15px] text-foreground">{item.name}</strong>
            <div className="text-[13px] text-muted-foreground">{item.source} · {item.date}</div>
          </div>
          {item.origin === 'external' && <span className={badge}>待医生核对</span>}
        </div>)
      case 'prescription': {
        const groups = new Map<string, typeof card.items>()
        for (const item of card.items) {
          const header = item.date + ' · 本院' + item.dept
          groups.set(header, [...groups.get(header) ?? [], item])
        }
        return Array.from(groups, ([header, items]) =>
          <div className={box} key={header}>
            <div className="border-b border-border pb-2 text-[13px] text-muted-foreground">{header}</div>
            {items.map(item => <div key={item.id} className="pt-2.5">
              <strong className="flex flex-wrap text-foreground items-center gap-2 text-[15.5px]">{item.name}
                <span className="rounded-md bg-info/10 px-2 py-0.5 text-xs text-info">{item.alias}</span>
              </strong>
              <div className="mt-0.5 text-[13.5px] text-muted-foreground">{item.dose}</div>
            </div>)}
          </div>)
      }
    }
  }
  if (!answer && card.type === 'location') return null
  return <div role="group" aria-label="助手卡片" className="previsit-card mb-3 max-w-[340px] leading-normal">{content()}</div>
}
