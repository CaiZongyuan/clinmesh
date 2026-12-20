import type { ClinicalCatalog } from '@clinmesh/contracts/his'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { Button } from '@clinmesh/ui/components/button'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { ListPlusIcon, PencilIcon, PlusIcon } from 'lucide-react'
import { useState } from 'react'
import { DiagnosisCatalogPicker, LaboratoryCatalogPicker, MedicationCatalogPicker, type DiagnosisCatalogSelection, type LaboratoryCatalogSelection, type MedicationCatalogSelection, type ReferenceCatalogSearches } from './catalog-picker-dialogs.tsx'

type TriggerMode = 'add' | 'replace' | 'select'
type PrescriptionMedication = Extract<ClinicalCatalog, { prescriptionConclusionSupported: true }>['medications'][number]
function medicationComposerSelectionId(selection: MedicationCatalogSelection) { return selection.kind === 'local' ? selection.medication.id : selection.product.id }

const copy = {
  'en-US': {
    addDiagnosis: 'Add diagnosis',
    addMedication: 'Add medication',
    chooseDiagnosis: 'Select diagnosis',
    chooseLaboratory: 'Select laboratory item',
    chooseMedication: 'Select medication',
    close: 'Cancel',
    confirmDiagnosis: 'Add diagnosis',
    confirmLaboratory: 'Select',
    confirmMedication: 'Add to prescription',
    diagnosisDescription: 'Current diagnosis catalog',
    laboratoryDescription: 'Current laboratory catalog',
    medicationDescription: 'Current medication product catalog',
    replaceDiagnosis: 'Replace diagnosis',
    replaceMedication: 'Replace medication',
    selectLaboratory: 'Select laboratory item',
  },
  'zh-CN': {
    addDiagnosis: '添加诊断',
    addMedication: '添加药品',
    chooseDiagnosis: '选择诊断',
    chooseLaboratory: '选择检验项目',
    chooseMedication: '选择药品',
    close: '取消',
    confirmDiagnosis: '加入诊断',
    confirmLaboratory: '确定选择',
    confirmMedication: '加入处方',
    diagnosisDescription: '当前疾病诊断目录',
    laboratoryDescription: '当前检验目录',
    medicationDescription: '当前药品产品目录',
    replaceDiagnosis: '更换诊断',
    replaceMedication: '更换药品',
    selectLaboratory: '选择检验项目',
  },
}

function CatalogTriggerButton({
  catalog,
  disabled,
  label,
  mode,
  onClick,
}: {
  catalog: 'diagnosis' | 'laboratory' | 'medication'
  disabled?: boolean
  label: string
  mode: TriggerMode
  onClick: () => void
}) {
  if (mode === 'replace') {
    return (
      <Button
        data-agent-catalog-trigger={catalog}
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
        size="icon-sm"
        title={label}
        type="button"
        variant="ghost"
      >
        <PencilIcon />
      </Button>
    )
  }
  return (
    <Button data-agent-catalog-trigger={catalog} disabled={disabled} onClick={onClick} size="sm" type="button" variant="outline">
      {mode === 'add'
        ? <PlusIcon data-icon="inline-start" />
        : <ListPlusIcon data-icon="inline-start" />}
      {label}
    </Button>
  )
}


export function DiagnosisCatalogDialog({ disabled, excludedIds, localCatalog, locale, mode = 'add', onOpenChange, onSelect, search }: {
  disabled?: boolean
  excludedIds: ReadonlySet<string>
  localCatalog: ClinicalCatalog['diagnoses']
  locale: WorkspaceLocale
  mode?: TriggerMode
  onOpenChange?: (open: boolean) => void
  onSelect: (selection: DiagnosisCatalogSelection) => void
  search: ReferenceCatalogSearches['diagnoses']
}) {
  const messages = copy[locale]
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<DiagnosisCatalogSelection>()
  const changeOpen = (next: boolean) => {
    setOpen(next)
    onOpenChange?.(next)
  }
  const confirm = (selection = selected) => {
    if (selection === undefined || search.isFetching || excludedIds.has(selection.catalogItemId)) return
    onSelect(selection)
    changeOpen(false)
  }
  return <Dialog onOpenChange={changeOpen} open={open}>
    <CatalogTriggerButton catalog="diagnosis" {...(disabled === undefined ? {} : { disabled })} label={mode === 'replace' ? messages.replaceDiagnosis : messages.addDiagnosis} mode={mode} onClick={() => { setSelected(undefined); changeOpen(true) }} />
    <DialogContent data-agent-catalog="diagnosis" className="h-[min(680px,calc(100svh-2rem))] sm:max-w-4xl">
      <DialogHeader><DialogTitle>{messages.chooseDiagnosis}</DialogTitle><DialogDescription>{messages.diagnosisDescription}</DialogDescription></DialogHeader>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-0">{open ? <DiagnosisCatalogPicker active={open} excludedIds={excludedIds} localCatalog={localCatalog} locale={locale} onConfirm={confirm} onSearchReset={() => setSelected(undefined)} onSelect={setSelected} search={search} selectedId={selected?.catalogItemId} /> : null}</div>
      <DialogFooter><DialogClose render={<Button type="button" variant="outline" />}>{messages.close}</DialogClose><Button agentResponsibility disabled={selected === undefined || search.isFetching} onClick={() => confirm()} type="button">{messages.confirmDiagnosis}</Button></DialogFooter>
    </DialogContent>
  </Dialog>
}

export function LaboratoryCatalogDialog({ locale, onSelect, search }: {
  locale: WorkspaceLocale
  onSelect: (selection: LaboratoryCatalogSelection) => void
  search: ReferenceCatalogSearches['laboratory']
}) {
  const messages = copy[locale]
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<LaboratoryCatalogSelection>()
  const confirm = (selection = selected) => {
    if (selection === undefined) return
    onSelect(selection)
    setOpen(false)
  }
  return (
    <Dialog onOpenChange={setOpen} open={open}>
      <CatalogTriggerButton catalog="laboratory" label={messages.selectLaboratory} mode="select"
        onClick={() => { setSelected(undefined); setOpen(true) }} />
      <DialogContent className="flex h-[min(720px,calc(100svh-2.5rem))] flex-col overflow-y-auto sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>{messages.chooseLaboratory}</DialogTitle>
          <DialogDescription>{messages.laboratoryDescription}</DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col p-0"><LaboratoryCatalogPicker active={open} locale={locale} onConfirm={confirm} onSearchReset={() => setSelected(undefined)} onSelect={setSelected}
          search={search} {...(selected === undefined ? {} : { selectedId: selected.catalogItemId })} /></div>
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" />}>{messages.close}</DialogClose>
          <Button disabled={selected === undefined} onClick={() => confirm()} type="button">
            {messages.confirmLaboratory}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function MedicationCatalogDialog({ disabled, excludedIds, localCatalog, locale, mode = 'add', onOpenChange, onSelect, search }: {
  disabled?: boolean
  excludedIds: ReadonlySet<string>
  localCatalog: PrescriptionMedication[]
  locale: WorkspaceLocale
  mode?: TriggerMode
  onOpenChange?: (open: boolean) => void
  onSelect: (selection: MedicationCatalogSelection) => void
  search: ReferenceCatalogSearches['medications']
}) {
  const messages = copy[locale]
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<MedicationCatalogSelection>()
  const changeOpen = (next: boolean) => {
    setOpen(next)
    onOpenChange?.(next)
  }
  const selectionId = selected === undefined ? undefined : medicationComposerSelectionId(selected)
  const fetchBusy = selected?.kind === 'reference' && search.isFetching
  const confirm = (selection = selected) => {
    if (selection === undefined || (selection.kind === 'reference' && search.isFetching)) return
    const id = medicationComposerSelectionId(selection)
    if (excludedIds.has(id)) return
    onSelect(selection)
    changeOpen(false)
  }
  return <Dialog onOpenChange={changeOpen} open={open}>
    <CatalogTriggerButton catalog="medication" {...(disabled === undefined ? {} : { disabled })} label={mode === 'replace' ? messages.replaceMedication : messages.addMedication} mode={mode} onClick={() => { setSelected(undefined); changeOpen(true) }} />
    <DialogContent data-agent-catalog="medication" className="h-[min(720px,calc(100svh-2rem))] sm:max-w-6xl">
      <DialogHeader><DialogTitle>{messages.chooseMedication}</DialogTitle><DialogDescription>{messages.medicationDescription}</DialogDescription></DialogHeader>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-0">{open ? <MedicationCatalogPicker active={open} excludedIds={excludedIds} localCatalog={localCatalog} locale={locale} onConfirm={confirm} onSearchReset={() => setSelected(undefined)} onSelect={setSelected} search={search} selectedId={selectionId} /> : null}</div>
      <DialogFooter><DialogClose render={<Button type="button" variant="outline" />}>{messages.close}</DialogClose><Button agentResponsibility disabled={selected === undefined || fetchBusy} onClick={() => confirm()} type="button">{messages.confirmMedication}</Button></DialogFooter>
    </DialogContent>
  </Dialog>
}
