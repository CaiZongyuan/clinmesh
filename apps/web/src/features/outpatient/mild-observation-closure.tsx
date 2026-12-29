import { Button } from '@clinmesh/ui/components/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@clinmesh/ui/components/dialog'
import type { WorkspaceLocale, WorkspaceMessages } from '../../shell/workspace-i18n.ts'
import {
  MILD_OBSERVATION_CLOSURE_TEMPLATE,
  type MildObservationMergeMode,
} from './mild-observation-closure-model.ts'

export {
  MILD_OBSERVATION_CLOSURE_TEMPLATE,
  hasOpenPrescriptionChangesetDraft,
  resolveMildObservationFieldValue,
  type MildObservationMergeMode,
} from './mild-observation-closure-model.ts'

export function MildObservationClosureDialog({
  applying,
  locale,
  messages,
  onApply,
  onOpenChange,
  open,
}: {
  readonly applying: boolean
  readonly locale: WorkspaceLocale
  readonly messages: WorkspaceMessages
  readonly onApply: (mode: MildObservationMergeMode) => void
  readonly onOpenChange: (open: boolean) => void
  readonly open: boolean
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const template = MILD_OBSERVATION_CLOSURE_TEMPLATE[locale]
  return (
    <Dialog
      open={open}
      pending={applying}
      onOpenChange={nextOpen => { if (!nextOpen && !applying) onOpenChange(false) }}
    >
      <DialogContent className="sm:max-w-[32rem]">
        <DialogHeader>
          <DialogTitle>{zh ? '处置或随访已有手写内容' : 'Existing disposition or follow-up content'}</DialogTitle>
          <DialogDescription>
            {zh
              ? '为避免覆盖已有病历记录，请选择如何应用轻症居家观察与红旗预警模板（未记录用药结论时将同步起草无需用药）：'
              : 'Choose how to apply the mild-observation template without silently overwriting your existing notes (a no-medication draft will also be staged if not yet recorded):'}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2 rounded-md border bg-muted/20 p-3 text-xs">
          <div>
            <p className="font-medium text-foreground">{messages.disposition}</p>
            <p className="mt-0.5 whitespace-pre-wrap text-muted-foreground">{template.disposition}</p>
          </div>
          <div>
            <p className="font-medium text-foreground">{messages.followUp}</p>
            <p className="mt-0.5 whitespace-pre-wrap text-muted-foreground">{template.followUp}</p>
          </div>
        </div>
        <DialogFooter className="flex flex-wrap justify-end gap-2">
          <Button disabled={applying} onClick={() => onOpenChange(false)} size="sm" type="button" variant="ghost">
            {zh ? '取消' : 'Cancel'}
          </Button>
          <Button agentResponsibility disabled={applying} onClick={() => onApply('keep')} size="sm" type="button" variant="outline">
            {zh ? '保留现有内容' : 'Keep existing'}
          </Button>
          <Button agentResponsibility disabled={applying} onClick={() => onApply('append')} size="sm" type="button" variant="outline">
            {zh ? '追加模板' : 'Append template'}
          </Button>
          <Button agentResponsibility disabled={applying} onClick={() => onApply('replace')} size="sm" type="button">
            {zh ? '替换为模板' : 'Replace with template'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
