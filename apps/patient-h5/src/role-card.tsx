import type { PatientRoleCard } from '@clinmesh/contracts/patient-channel'
import { Badge } from '@clinmesh/ui/components/badge'

export function RoleCard({ card }: { card: PatientRoleCard | undefined }) {
  if (!card) return null
  return (
    <details className="role-card" data-slot="sandbox-role-card">
      <summary className="flex items-center gap-2">
        <span>本次角色卡</span>
        <Badge variant="secondary">仅供扮演参考</Badge>
      </summary>
      <small>以患者的口吻回答，仅含患者自知事实与随身资料。角色卡不会自动写入病历。</small>
      <div className="mt-2 space-y-2 text-sm">
        <div>
          <strong className="text-xs font-semibold">开场背景</strong>
          <p className="mt-0.5">{card.openingStatement}</p>
        </div>
        <div>
          <strong className="text-xs font-semibold">症状感受</strong>
          <p className="mt-0.5">{card.symptomExperience}</p>
        </div>
        <div>
          <strong className="text-xs font-semibold">自知既往史与随身资料</strong>
          <p className="mt-0.5">{card.knownHistorySummary}</p>
        </div>
        <div>
          <strong className="text-xs font-semibold">用药记忆</strong>
          <p className="mt-0.5">{card.medicationMemory}</p>
        </div>
      </div>
    </details>
  )
}
