/** 历史检验报告也保留原始结论，仅在临床展示时移除发布模板的免责句。 */
export function clinicalConclusion(conclusion: string) {
  return conclusion.replaceAll('本报告为 ClinMesh 合成检验结果，仅用于仿真。', '').trim()
}
