import type { PatientRoleCard } from '@clinmesh/contracts/patient-channel'

export function RoleCard({ card }: { card: PatientRoleCard | undefined }) {
  if (!card) return null
  return <details class="role-card">
    <summary>本次角色卡 · 仅供扮演参考</summary>
    <small>以患者的口吻回答。角色卡不会自动写入病历。</small>
    <p>{card.openingStatement}</p><p>{card.symptomExperience}</p>
    <p>{card.knownHistorySummary}</p><p>{card.medicationMemory}</p>
  </details>
}
