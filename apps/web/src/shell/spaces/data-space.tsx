import type { SessionContext } from '@clinmesh/contracts/his'
import { DataStudioWorkspace } from '../../features/data-studio/index.ts'
import { VirtualPatientStudio } from '../../features/simulation/index.ts'
import type { WorkspaceLocale } from '../workspace-i18n.ts'

export interface DataSpaceProps {
  readonly locale: WorkspaceLocale
  readonly session: SessionContext
  readonly onNavigate: (path: string) => void
}

export function DataSpace({
  locale,
  onNavigate,
  session,
}: DataSpaceProps): React.JSX.Element {
  return (
    <DataStudioWorkspace
      locale={locale}
      onNavigate={onNavigate}
      session={session}
      virtualPatientsSlot={<VirtualPatientStudio locale={locale} session={session} />}
    />
  )
}

export default DataSpace
