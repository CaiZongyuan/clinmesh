import { InpatientPharmacy } from '../features/pharmacy/index.ts'
import { InpatientWorkspace } from '../features/inpatient/index.ts'
import type { SessionContext } from '@clinmesh/contracts/his'
import type { WorkspaceSection } from './workspace-shell.tsx'
import type { WorkspaceLocale } from './workspace-i18n.ts'
import { RegistrarWorkspace } from '../features/outpatient/index.ts'
import { TriageWorkspace } from '../features/outpatient/index.ts'
import { DoctorWorkspace } from '../features/outpatient/index.ts'
import { BillingWorkspace } from '../features/billing-drg/index.ts'
import { PharmacyWorkspace } from '../features/pharmacy/index.ts'
import { ScenarioDataWorkspace } from '../features/simulation/index.ts'
import { DiseaseGovernancePage } from '../features/data-governance/index.ts'
import { hasGovernancePrivilege } from './department-portal.tsx'
import { WorkspaceModeProvider, workspaceModeScope } from './workspace-mode.tsx'

interface RoleWorkspaceProps {
  activeSection: WorkspaceSection
  locale: WorkspaceLocale
  session: SessionContext
}

export function RoleWorkspace({ activeSection, locale, session }: RoleWorkspaceProps): React.JSX.Element {
  const role = session.actor.roleCode
  if (role === 'registrar' || role === 'cashier' || role === 'pharmacist') {
    const section = role === 'registrar' ? 'registration' : role === 'cashier' ? 'billing' : 'pharmacy'
    if (activeSection === section) {
      const Outpatient = role === 'registrar' ? RegistrarWorkspace : role === 'cashier' ? BillingWorkspace : PharmacyWorkspace
      const Inpatient = role === 'pharmacist' ? InpatientPharmacy : InpatientWorkspace
      return <WorkspaceModeProvider locale={locale} presentation={role === 'registrar' ? 'tabs' : 'select'} scope={workspaceModeScope(session)}>
        {mode => mode === 'outpatient' ? <Outpatient locale={locale} session={session} /> : <Inpatient locale={locale} session={session} />}
      </WorkspaceModeProvider>
    }
  }
  if (['inpatient-doctor', 'ward-nurse', 'medical-records', 'medical-insurance'].includes(session.actor.roleCode) && activeSection === 'inpatient') {
    return <InpatientWorkspace session={session} locale={locale} />
  }
  if (session.actor.roleCode === 'administrator' && activeSection === 'scenarioData') {
    return <ScenarioDataWorkspace locale={locale} session={session} />
  }
  if (hasGovernancePrivilege(session) && activeSection === 'diseaseGovernance') {
    return <DiseaseGovernancePage locale={locale} session={session} />
  }
  if (
    session.actor.roleCode === 'triage-nurse'
    && activeSection === 'triage'
  ) {
    return <TriageWorkspace locale={locale} session={session} />
  }
  if (
    session.actor.roleCode === 'outpatient-doctor'
    && activeSection === 'consultation'
  ) {
    return <DoctorWorkspace locale={locale} session={session} />
  }
  return <div />
}
