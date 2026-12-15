import type { PatientRoleCard } from '@clinmesh/contracts/patient-channel'
import { Badge } from '@clinmesh/ui/components/badge'

export function RoleCard({ card }: { card: PatientRoleCard | undefined }) {
  if (!card) return null
  return <details className="role-card">
    <summary className="flex items-center gap-2">
      <span>本次角色卡</span>
      <Badge variant="secondary">仅供扮演参考</Badge>
    </summary>
    <small>以患者的口吻回答。角色卡不会自动写入病历。</small>
    <p>{card.openingStatement}</p>
    <p>{card.symptomExperience}</p>
    <p>{card.knownHistorySummary}</p>
    <p>{card.medicationMemory}</p>
  </details>
}
