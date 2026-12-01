import { useMemo, type ReactNode } from 'react'
import type { ClinMeshBusinessObjectProjection } from '@clinmesh/ontology/projection'
import { Button } from '@clinmesh/ui/components/button'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@clinmesh/ui/components/select'
import ArrowLeftIcon from 'kubai-icons-react/line/icons/arrow-left'
import ArrowRightIcon from 'kubai-icons-react/line/icons/arrow-right'
import BoxIcon from 'kubai-icons-react/line/icons/package'
import HistoryIcon from 'kubai-icons-react/line/icons/history'
import { orderObjectsForQuickSwitch } from './model-helpers.ts'

export interface ObjectSwitcherBarProps {
  readonly objects: readonly ClinMeshBusinessObjectProjection[]
  readonly selected: ClinMeshBusinessObjectProjection
  readonly onSelect: (idOrName: string) => void
  readonly onStep: (delta: -1 | 1) => void
  readonly history: readonly ClinMeshBusinessObjectProjection[]
  readonly trailing?: ReactNode
}

export function ObjectSwitcherBar({
  objects,
  selected,
  onSelect,
  onStep,
  history,
  trailing,
}: ObjectSwitcherBarProps): React.JSX.Element {
  const orderedObjects = useMemo(() => orderObjectsForQuickSwitch(objects), [objects])

  const selectItems = useMemo(
    () =>
      orderedObjects.map(obj => ({
        value: obj.id,
        label: `${obj.alias} (${obj.name})`,
      })),
    [orderedObjects],
  )

  const fhirNativeObjects = useMemo(
    () => orderedObjects.filter(obj => obj.fhirOwnership !== 'domain-native'),
    [orderedObjects],
  )
  const domainNativeObjects = useMemo(
    () => orderedObjects.filter(obj => obj.fhirOwnership === 'domain-native'),
    [orderedObjects],
  )

  const currentIdx = orderedObjects.findIndex(obj => obj.id === selected.id)

  return (
    <div className="rounded-xl border border-border bg-card p-3 shadow-2xs">
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <BoxIcon aria-hidden="true" className="size-4 text-info" />
          <span>业务对象</span>
          <span className="font-mono text-[11px] font-normal text-muted-foreground">
            {currentIdx >= 0 ? currentIdx + 1 : 1}/{orderedObjects.length}
          </span>
        </div>

        <Select
          items={selectItems}
          onValueChange={val => {
            if (val !== null) onSelect(val)
          }}
          value={selected.id}
        >
          <SelectTrigger aria-label="切换业务对象" className="min-w-[260px] bg-background" size="sm">
            <SelectValue placeholder="选择门诊业务对象…" />
          </SelectTrigger>
          <SelectContent align="start" className="min-w-[330px]">
            <SelectGroup>
              <SelectLabel>FHIR R5 映射对象（{fhirNativeObjects.length}）</SelectLabel>
              {fhirNativeObjects.map(obj => (
                <SelectItem key={obj.id} label={`${obj.alias} (${obj.name})`} value={obj.id}>
                  <span className="flex w-full items-center justify-between gap-3">
                    <span className="truncate font-medium text-foreground">
                      {obj.alias}
                      <span className="ml-1.5 font-mono text-xs font-normal text-muted-foreground">
                        {obj.name}
                      </span>
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-info">
                      {obj.fhirResourceType}
                    </span>
                  </span>
                </SelectItem>
              ))}
            </SelectGroup>
            <SelectGroup>
              <SelectLabel>领域原生对象 · 非 FHIR（{domainNativeObjects.length}）</SelectLabel>
              {domainNativeObjects.map(obj => (
                <SelectItem key={obj.id} label={`${obj.alias} (${obj.name})`} value={obj.id}>
                  <span className="flex w-full items-center justify-between gap-3">
                    <span className="truncate font-medium text-foreground">
                      {obj.alias}
                      <span className="ml-1.5 font-mono text-xs font-normal text-muted-foreground">
                        {obj.name}
                      </span>
                    </span>
                    <span className="shrink-0 text-[10px] text-muted-foreground">
                      领域原生
                    </span>
                  </span>
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>

        <div className="inline-flex items-center gap-1">
          <Button
            aria-label="上一个业务对象"
            onClick={() => { onStep(-1) }}
            size="icon-sm"
            title="上一个业务对象"
            type="button"
            variant="outline"
          >
            <ArrowLeftIcon aria-hidden="true" className="size-3.5" />
          </Button>
          <Button
            aria-label="下一个业务对象"
            onClick={() => { onStep(1) }}
            size="icon-sm"
            title="下一个业务对象"
            type="button"
            variant="outline"
          >
            <ArrowRightIcon aria-hidden="true" className="size-3.5" />
          </Button>
        </div>

        {trailing !== undefined ? (
          <div className="ml-auto flex flex-wrap items-center gap-2">{trailing}</div>
        ) : null}
      </div>

      {/* Quick-jump pills covering all business objects */}
      <div
        aria-label={`全部 ${orderedObjects.length} 个业务对象快捷切换`}
        className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2.5"
        role="group"
      >
        <span className="mr-1 text-[11px] font-medium text-muted-foreground">
          全部对象（{orderedObjects.length}）：
        </span>
        {orderedObjects.map(obj => {
          const isActive = obj.id === selected.id
          return (
            <button
              aria-label={`切换到业务对象 ${obj.name}（${obj.alias}）`}
              aria-pressed={isActive}
              className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${
                isActive
                  ? 'border-info bg-info/15 font-semibold text-info'
                  : 'border-border bg-muted/40 text-muted-foreground hover:border-info/50 hover:text-foreground'
              }`}
              key={obj.id}
              onClick={() => { onSelect(obj.id) }}
              type="button"
            >
              <span>{obj.name}</span>
              <span className="hidden text-[11px] opacity-80 xl:inline">{obj.alias}</span>
            </button>
          )
        })}
      </div>

      {/* Roaming breadcrumb trail when user has navigated across objects */}
      {history.length > 1 ? (
        <div
          aria-label="业务对象漫游足迹"
          className="mt-2 flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground"
        >
          <HistoryIcon aria-hidden="true" className="mr-0.5 size-3 shrink-0" />
          <span>漫游足迹：</span>
          {history.map((item, idx) => (
            <span className="inline-flex items-center gap-1" key={item.id}>
              <button
                aria-label={`返回足迹对象 ${item.name}`}
                className={`cursor-pointer rounded px-1.5 py-0.5 transition-colors hover:bg-muted ${
                  item.id === selected.id
                    ? 'bg-accent font-medium text-accent-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
                onClick={() => { onSelect(item.id) }}
                type="button"
              >
                {item.name}
              </button>
              {idx < history.length - 1 ? <span aria-hidden="true">→</span> : null}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  )
}
