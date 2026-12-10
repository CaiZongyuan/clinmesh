import { useRef } from 'react'
import type { ClinicalChangesetController } from './use-clinical-changeset.ts'

export function useClinicalEditRevision(controller: ClinicalChangesetController | undefined, editor: string | false): number {
  const subject = controller?.changeset?.subjectId
  const revision = controller?.changeset?.rev ?? 0
  const session = useRef({ subject, editor, revision })
  if (session.current.subject !== subject || session.current.editor !== editor || editor === false) {
    session.current = { subject, editor, revision }
  }
  return session.current.revision
}
