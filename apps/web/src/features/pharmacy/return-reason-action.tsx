import { Button } from '@clinmesh/ui/components/button'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@clinmesh/ui/components/dialog'
import { Field, FieldError, FieldGroup, FieldLabel } from '@clinmesh/ui/components/field'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { useId, useState } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export function ReturnReasonAction({ locale, label, disabled, onConfirm }: {
  readonly locale: WorkspaceLocale
  readonly label: string
  readonly disabled: boolean
  readonly onConfirm: (reason: string) => Promise<unknown>
}) {
  const [open, setOpen] = useState(false), [reason, setReason] = useState(''), [pending, setPending] = useState(false), [error, setError] = useState('')
  const reasonId = useId(), errorId = `${reasonId}-error`
  const zh = locale === 'zh-CN'
  return <Dialog open={open} pending={pending} onOpenChange={setOpen}>
    <DialogTrigger render={<Button size="sm" variant="outline" disabled={disabled} />}>{label}</DialogTrigger>
    <DialogContent><DialogHeader><DialogTitle>{label}</DialogTitle><DialogDescription>{zh ? '退回后由医生修改重签或放弃；请填写本岗位核对发现的问题。' : 'Describe the issue for the doctor to revise or abandon.'}</DialogDescription></DialogHeader>
      <FieldGroup className="p-4"><Field data-invalid={!!error}>
        <FieldLabel htmlFor={reasonId}>{zh ? '退回理由' : 'Return reason'}</FieldLabel>
        <Textarea id={reasonId} required aria-invalid={!!error} aria-describedby={error ? errorId : undefined} value={reason} maxLength={2000} disabled={pending} onChange={event => { setReason(event.currentTarget.value); setError('') }} />
        {error ? <FieldError id={errorId}>{error}</FieldError> : null}
      </Field></FieldGroup>
      <DialogFooter><DialogClose render={<Button variant="outline" />}>{zh ? '取消' : 'Cancel'}</DialogClose>
        <Button disabled={disabled || pending || !reason.trim()} data-agent-confirm={zh ? '确认退回医生' : 'Confirm return to doctor'} onClick={() => {
          setPending(true); setError('')
          void onConfirm(reason.trim()).then(() => { setOpen(false); setReason('') }).catch(error => setError(error instanceof Error ? error.message : String(error))).finally(() => setPending(false))
        }}>{zh ? '确认退回' : 'Confirm return'}</Button></DialogFooter>
    </DialogContent>
  </Dialog>
}
