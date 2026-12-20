// T18 按核实状态区分非主诊断。只有明确确认的非主诊断才是次诊断。
export function diagnosisRoleLabel(item: { role: 'primary' | 'secondary'; verificationStatus?: string | undefined }, zh: boolean) {
  if (item.role === 'primary') return zh ? '主诊断' : 'Primary'
  if (item.verificationStatus === 'confirmed') return zh ? '次诊断' : 'Secondary'
  return zh ? '鉴别' : 'Differential'
}
