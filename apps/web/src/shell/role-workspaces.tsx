import { loadInpatientPharmacy, loadPharmacyWorkspace } from '../features/pharmacy/index.ts'
import { loadInpatientWorkspace } from '../features/inpatient/index.ts'
import { loadCareOperationsWorkspace } from '../features/longitudinal-care/index.ts'
import type { SessionContext } from '@clinmesh/contracts/his'
import { isDemoProfileCapabilityDisabled } from '@clinmesh/contracts/runtime-assembly'
import type { WorkspaceSection } from './workspace-shell.tsx'
import type { WorkspaceLocale } from './workspace-i18n.ts'
import { loadDoctorWorkspace, loadRegistrarWorkspace, loadTriageWorkspace } from '../features/outpatient/index.ts'
import { loadBillingWorkspace } from '../features/billing-drg/index.ts'
import { loadScenarioDataWorkspace } from '../features/simulation/index.ts'
import { lazyWorkspace } from './lazy-workspace.tsx'
import { WorkspaceModeProvider, workspaceModeScope } from './workspace-mode.tsx'

const DoctorWorkspace = lazyWorkspace(loadDoctorWorkspace)
const RegistrarWorkspace = lazyWorkspace(loadRegistrarWorkspace)
const TriageWorkspace = lazyWorkspace(loadTriageWorkspace)
const InpatientWorkspace = lazyWorkspace(loadInpatientWorkspace)
const BillingWorkspace = lazyWorkspace(loadBillingWorkspace)
const PharmacyWorkspace = lazyWorkspace(loadPharmacyWorkspace)
const InpatientPharmacy = lazyWorkspace(loadInpatientPharmacy)
const ScenarioDataWorkspace = lazyWorkspace(loadScenarioDataWorkspace)
const CareOperationsWorkspace = lazyWorkspace(loadCareOperationsWorkspace)

interface RoleWorkspaceProps {
  activeSection: WorkspaceSection
  locale: WorkspaceLocale
  onNavigate?: (path: string) => void
  session: SessionContext
}

export function RoleWorkspace({ activeSection, locale, onNavigate, session }: RoleWorkspaceProps): React.JSX.Element {
  const role = session.actor.roleCode
  const inpatientAllowed = !isDemoProfileCapabilityDisabled(session.demoProfile, 'inpatient')
  if (role === 'registrar' || role === 'cashier' || role === 'pharmacist') {
    const section = role === 'registrar' ? 'registration' : role === 'cashier' ? 'billing' : 'pharmacy'
    if (activeSection === section) {
      const Outpatient = role === 'registrar' ? RegistrarWorkspace : role === 'cashier' ? BillingWorkspace : PharmacyWorkspace
      const Inpatient = role === 'pharmacist' ? InpatientPharmacy : InpatientWorkspace
      return <WorkspaceModeProvider allowInpatient={inpatientAllowed} locale={locale} presentation={role === 'registrar' ? 'tabs' : 'select'} scope={workspaceModeScope(session)}>
        {mode => mode === 'outpatient' || !inpatientAllowed ? <Outpatient locale={locale} session={session} /> : <Inpatient locale={locale} session={session} />}
      </WorkspaceModeProvider>
    }
  }
  if (inpatientAllowed && ['inpatient-doctor', 'ward-nurse', 'medical-records', 'medical-insurance'].includes(session.actor.roleCode) && activeSection === 'inpatient') {
    return <InpatientWorkspace session={session} locale={locale} />
  }
  if (session.actor.roleCode === 'administrator' && activeSection === 'scenarioData') {
    if (session.worldMode === 'live') {
      return <div />
    }
    return <ScenarioDataWorkspace locale={locale} session={session} />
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
  if (
    !isDemoProfileCapabilityDisabled(session.demoProfile, 'followup-work-items')
    && (session.actor.roleCode === 'followup-nurse' || session.actor.roleCode === 'outpatient-doctor')
    && activeSection === 'careOperations'
  ) {
    return (
      <CareOperationsWorkspace
        locale={locale}
        onReturnToConsultation={session.actor.roleCode === 'outpatient-doctor' && onNavigate !== undefined
          ? () => onNavigate('/consultation')
          : undefined}
        session={session}
      />
    )
  }
  return <div />
}
