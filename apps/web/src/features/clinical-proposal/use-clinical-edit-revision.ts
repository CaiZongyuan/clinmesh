import { useRef } from 'react'
import type { ClinicalChangesetController } from './use-clinical-changeset.ts'

export function useClinicalEditRevision(controller: ClinicalChangesetController | undefined, editor: string | false) {
  const subject = controller?.changeset?.subjectId
  const revision = controller?.changeset?.rev ?? 0
  const session = useRef({ subject, revisions: new Map<string, number>() })
  if (session.current.subject !== subject) session.current = { subject, revisions: new Map() }
  if (editor !== false && !session.current.revisions.has(editor)) session.current.revisions.set(editor, revision)
  const resetRevision = () => {
    if (editor !== false && session.current.subject === subject) session.current.revisions.delete(editor)
  }
  return [editor === false ? revision : session.current.revisions.get(editor)!, resetRevision] as const
}
