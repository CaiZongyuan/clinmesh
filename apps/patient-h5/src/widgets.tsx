import { Suspense, type ReactNode } from 'react'
import {
  LazyPatientOpenUiRenderer,
  PatientBodyAtlas,
  PatientChoiceCards,
  PatientConfirmCard,
  PatientConflictResolveCard,
  PatientDocumentUploadCard,
  PatientMedicationCheckCard,
  PatientNumberInputCard,
  PatientScaleSlider,
  PatientTimelinePills,
  type PatientChoiceCardsProps,
  type PatientMedicationCheckCardProps,
  type PrevisitIntakeAction,
} from '@clinmesh/openui/patient'
import type { PrevisitWidget } from './task.ts'

const REGION_PARTS = {
  ear: ['左耳', '右耳', '双耳', '耳周', '不确定位置'],
  head: ['前额', '左侧头部', '右侧头部', '头顶', '后枕部', '不确定位置'],
} as const

function buildRegionOptions(region: 'ear' | 'head'): PatientChoiceCardsProps['options'] {
  return REGION_PARTS[region].map((label, index) => ({
    id: `${region}-${index + 1}`,
    label,
    ...(label === '不确定位置' ? { exclusive: true, role: 'unknown' as const } : {}),
  }))
}

function mapMedicationRecords(
  records: Extract<PrevisitWidget, { kind: 'medication' }>['records'],
): PatientMedicationCheckCardProps['records'] {
  if (!records || records.length === 0) return undefined
  return records.map((record) => {
    if (record.type === 'prescription') {
      return {
        id: record.id,
        title: record.name,
        subtitle: `${record.alias} · ${record.dose}`,
        meta: `${record.date} · ${record.dept}`,
      }
    }
    if (record.type === 'metric') {
      return {
        id: record.id,
        title: `${record.name}：${record.value} ${record.unit}`,
        meta: `${record.source} · ${record.date}`,
      }
    }
    return {
      id: record.id,
      title: record.name,
      meta: `${record.source} · ${record.date}`,
    }
  })
}

export function buildPrevisitWidgetOpenUiProgram(widget: PrevisitWidget): string | null {
  switch (widget.kind) {
    case 'free_text':
      return null
    case 'single_choice':
      return `root = Col([node])\nnode = ChoiceCards(${JSON.stringify(widget.title)}, ${JSON.stringify(widget.options)}, false)`
    case 'multi_choice':
      return `root = Col([node])\nnode = ChoiceCards(${JSON.stringify(widget.title)}, ${JSON.stringify(widget.options)}, true)`
    case 'timeline':
      return `root = Col([node])\nnode = TimelinePills(${JSON.stringify(widget.title)}, ${JSON.stringify(widget.options)}, ${JSON.stringify(Boolean(widget.allowExactDate))})`
    case 'number': {
      const options = {
        ...(widget.min !== undefined ? { min: widget.min } : {}),
        ...(widget.max !== undefined ? { max: widget.max } : {}),
        ...(widget.step !== undefined ? { step: widget.step } : {}),
        ...(widget.placeholder !== undefined ? { placeholder: widget.placeholder } : {}),
      }
      return `root = Col([node])\nnode = NumberInputCard(${JSON.stringify(widget.title)}, ${JSON.stringify(widget.unit)}, ${JSON.stringify(options)})`
    }
    case 'scale': {
      const options = {
        step: widget.step,
        unit: widget.unit,
        scaleType: widget.scaleType,
        ...(widget.ticks && widget.ticks.length > 0 ? { ticks: widget.ticks } : {}),
      }
      return `root = Col([node])\nnode = ScaleSlider(${JSON.stringify(widget.title)}, ${JSON.stringify(widget.min)}, ${JSON.stringify(widget.max)}, ${JSON.stringify(options)})`
    }
    case 'body_atlas': {
      if (widget.region === 'front' || widget.region === 'back' || widget.region === 'abdomen') {
        return `root = Col([node])\nnode = BodyAtlas(${JSON.stringify(widget.title)}, ${JSON.stringify(widget.region)})`
      }
      const options = buildRegionOptions(widget.region)
      return `root = Col([node])\nnode = ChoiceCards(${JSON.stringify(widget.title)}, ${JSON.stringify(options)}, true, "发送")`
    }
    case 'medication': {
      const records = mapMedicationRecords(widget.records)
      const args: string[] = [JSON.stringify(widget.title)]
      if (widget.prompt !== undefined) {
        args.push(JSON.stringify(widget.prompt))
        if (records) args.push(JSON.stringify(records))
      } else if (records) {
        args.push(JSON.stringify('请核实目前是否仍在服用以下记录中的药物'))
        args.push(JSON.stringify(records))
      }
      return `root = Col([node])\nnode = MedicationCheckCard(${args.join(', ')})`
    }
    case 'document': {
      const args: string[] = [JSON.stringify(widget.title)]
      if (widget.prompt !== undefined) args.push(JSON.stringify(widget.prompt))
      return `root = Col([node])\nnode = DocumentUploadCard(${args.join(', ')})`
    }
    case 'conflict':
      return `root = Col([node])\nnode = ConflictResolveCard(${JSON.stringify(widget.title)}, ${JSON.stringify(widget.previousValue)}, ${JSON.stringify(widget.currentQuote)}, ${JSON.stringify(widget.options)})`
    case 'final_review': {
      const summary = widget.prompt ?? '请核对已整理的诊前记录，确认后交给接诊医生，也可以继续补充。'
      return `root = Col([node])\nnode = ConfirmCard(${JSON.stringify(widget.title)}, ${JSON.stringify(summary)}, "核对并交给医生", "我还有补充")`
    }
  }
}

export function PrevisitWidgetCard({
  widget,
  disabled,
  answer,
  onUpload,
  onOpenReview,
  onFocusComposer,
}: {
  widget: PrevisitWidget
  disabled: boolean
  answer: (text: string) => void
  onUpload?: () => void
  onOpenReview?: () => void
  onFocusComposer?: () => void
}) {
  const program = buildPrevisitWidgetOpenUiProgram(widget)
  if (program === null) return null

  const handleAction = (action: PrevisitIntakeAction) => {
    switch (action.kind) {
      case 'message':
        answer(action.text)
        break
      case 'upload':
        onUpload?.()
        break
      case 'confirm':
        onOpenReview?.()
        break
      case 'edit':
        onFocusComposer?.()
        break
    }
  }

  let fallback: ReactNode
  switch (widget.kind) {
    case 'single_choice':
      fallback = (
        <PatientChoiceCards
          title={widget.title}
          options={widget.options}
          disabled={disabled}
          onMessage={answer}
        />
      )
      break
    case 'multi_choice':
      fallback = (
        <PatientChoiceCards
          title={widget.title}
          options={widget.options}
          multi
          disabled={disabled}
          onMessage={answer}
        />
      )
      break
    case 'timeline':
      fallback = (
        <PatientTimelinePills
          title={widget.title}
          options={widget.options}
          allowExactDate={widget.allowExactDate}
          disabled={disabled}
          onMessage={answer}
        />
      )
      break
    case 'number':
      fallback = (
        <PatientNumberInputCard
          title={widget.title}
          unit={widget.unit}
          options={{
            min: widget.min,
            max: widget.max,
            step: widget.step,
            placeholder: widget.placeholder,
          }}
          disabled={disabled}
          onMessage={answer}
        />
      )
      break
    case 'scale':
      fallback = (
        <PatientScaleSlider
          title={widget.title}
          min={widget.min}
          max={widget.max}
          options={{
            step: widget.step,
            unit: widget.unit,
            scaleType: widget.scaleType,
            ticks: widget.ticks,
          }}
          disabled={disabled}
          onMessage={answer}
        />
      )
      break
    case 'body_atlas':
      fallback = widget.region === 'front' || widget.region === 'back' || widget.region === 'abdomen'
        ? (
            <div role="group" aria-label={widget.title} className="cm-openui-card cm-openui-card-atlas">
              <div className="cm-openui-sec-head">
                <span className="cm-openui-sec-title">{widget.title}</span>
              </div>
              <PatientBodyAtlas defaultView={widget.region} disabled={disabled} onSend={answer} />
            </div>
          )
        : (
            <PatientChoiceCards
              title={widget.title}
              options={buildRegionOptions(widget.region)}
              multi
              submitLabel="发送"
              disabled={disabled}
              onMessage={answer}
            />
          )
      break
    case 'medication':
      fallback = (
        <PatientMedicationCheckCard
          title={widget.title}
          prompt={widget.prompt}
          records={mapMedicationRecords(widget.records)}
          disabled={disabled}
          onMessage={answer}
        />
      )
      break
    case 'document':
      fallback = (
        <PatientDocumentUploadCard
          title={widget.title}
          prompt={widget.prompt}
          disabled={disabled}
          onUpload={onUpload}
          onMessage={answer}
        />
      )
      break
    case 'conflict':
      fallback = (
        <PatientConflictResolveCard
          title={widget.title}
          previousValue={widget.previousValue}
          currentQuote={widget.currentQuote}
          options={widget.options}
          disabled={disabled}
          onMessage={answer}
        />
      )
      break
    case 'final_review':
      fallback = (
        <PatientConfirmCard
          title={widget.title}
          summary={widget.prompt ?? '请核对已整理的诊前记录，确认后交给接诊医生，也可以继续补充。'}
          confirmLabel="核对并交给医生"
          editLabel="我还有补充"
          disabled={disabled}
          onConfirm={onOpenReview}
          onEdit={onFocusComposer}
        />
      )
      break
  }

  return (
    <div className="cm-openui-widget-slot">
      <Suspense fallback={fallback}>
        <LazyPatientOpenUiRenderer
          program={program}
          hidePrompt
          fallbackText={widget.title}
          onIntakeAction={disabled ? undefined : handleAction}
        />
      </Suspense>
    </div>
  )
}
