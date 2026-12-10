import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Button } from '@clinmesh/ui/components/button'
import { CircleAlertIcon } from 'lucide-react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export function PendingEditorChangesNotice({ disabled, items, kind, locale, onLocate, onSave }: {
  disabled: boolean
  items: { id: string; label: string }[]
  kind: 'diagnosis' | 'prescription'
  locale: WorkspaceLocale
  onLocate: (id: string) => void
  onSave: () => void
}) {
  if (items.length === 0) return null
  const zh = locale === 'zh-CN'
  return <section aria-label={kind === 'diagnosis'
    ? zh ? '未保存诊断编辑' : 'Unsaved diagnosis edits'
    : zh ? '未保存用药编辑' : 'Unsaved medicine edits'}>
    <Alert>
      <CircleAlertIcon aria-hidden="true" />
      <AlertTitle aria-live="polite">{zh ? `有 ${items.length} 项修改待保存` : `${items.length} edits to save`}</AlertTitle>
      <AlertDescription>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {items.map(item => <Button aria-label={zh ? `定位${item.label}` : `Locate ${item.label}`} className="h-auto max-w-full whitespace-normal break-words text-left" disabled={disabled}
            key={item.id} onClick={() => onLocate(item.id)} size="sm" type="button" variant="link">{item.label}</Button>)}
          <Button disabled={disabled} onClick={onSave} size="sm" type="button" variant="outline">{zh ? '保存全部修改' : 'Save all edits'}</Button>
        </div>
      </AlertDescription>
    </Alert>
  </section>
}
