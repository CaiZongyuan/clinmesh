// 按 1030 模型仅展示主诊断 / 次诊断，不再将未确诊次诊断改口为“鉴别”。
export function diagnosisRoleLabel(item: { role: 'primary' | 'secondary'; verificationStatus?: string | undefined }, zh: boolean) {
  return item.role === 'primary' ? (zh ? '主诊断' : 'Primary') : (zh ? '次诊断' : 'Secondary')
}
