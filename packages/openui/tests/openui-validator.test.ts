import { describe, expect, it } from 'vitest'
import {
  buildClinMeshOpenUiGuideline,
  checkOpenUiClientGuard,
  validateClinMeshOpenUiProgram,
} from '../src/validator/index.ts'

describe('@clinmesh/openui/validator', () => {
  it('validates clinical cm-openui-v2 programs and strips source-branch residues', () => {
    const guideline = buildClinMeshOpenUiGuideline('cm-openui-v2', 'clinical')
    expect(guideline).not.toContain('read_platform_skill')
    expect(guideline).toContain('load_ui_guidelines')

    const program = [
      'root = Col([title, card, ev, nav, ask], "md")',
      'title = Title("冠心病门诊风险速览", "md")',
      'card = Card("关键指标", [m1])',
      'm1 = Metric("LDL-C", 3.4, "mmol/L", "偏高", "warning")',
      'ev = EvidenceCard("慢性冠脉综合征指南", "ESC 2024", "劳力性胸痛优先结合冠脉 CTA 评估", "intl-guideline")',
      'nav = NavButton("查看门诊工作台", "/consultation")',
      'ask = AskAssistantButton("补充危险因素", "请补充评估该患者的吸烟史与家族史")',
    ].join('\n')

    const result = validateClinMeshOpenUiProgram(program, { mode: 'final', profile: 'clinical' })
    expect(result.ok).toBe(true)
    expect(result.issues).toEqual([])
    expect(checkOpenUiClientGuard(program, { mode: 'final', profile: 'clinical' }).ok).toBe(true)
  })

  it('rejects /apps/... nav paths, forbidden calls, external URLs, and never mentions read_platform_skill', () => {
    const badNav = [
      'root = Col([nav])',
      'nav = NavButton("旧应用路径", "/apps/app-builtin-cardiorenal")',
    ].join('\n')
    const navResult = validateClinMeshOpenUiProgram(badNav, { mode: 'final', profile: 'clinical' })
    expect(navResult.ok).toBe(false)
    expect(navResult.issues.some(i => i.code === 'invalid-nav-path')).toBe(true)
    expect(navResult.issues[0]?.suggestion ?? '').not.toContain('/apps/')

    const badComp = [
      'root = Col([x])',
      'x = UnknownClinicalWidget("test")',
    ].join('\n')
    const compResult = validateClinMeshOpenUiProgram(badComp, { mode: 'final', profile: 'clinical' })
    expect(compResult.ok).toBe(false)
    expect(JSON.stringify(compResult.issues)).not.toContain('read_platform_skill')
    expect(JSON.stringify(compResult.issues)).toContain('load_ui_guidelines')

    const badUrl = [
      'root = Col([t])',
      't = Text("参考 https://example.com/evil")',
    ].join('\n')
    const urlResult = validateClinMeshOpenUiProgram(badUrl, { mode: 'final', profile: 'clinical' })
    expect(urlResult.ok).toBe(false)
    expect(urlResult.issues.some(i => i.code === 'forbidden-external-url')).toBe(true)
  })

  it('enforces patient-previsit allowlist: accepts all 9 controlled intake widgets and blocks invalid view or staff-only nodes', () => {
    for (const validPatient of [
      [
        'root = Col([title, atlas])',
        'title = Title("请标记不适部位", "md")',
        'atlas = BodyAtlas("哪里最不舒服？")',
      ].join('\n'),
      [
        'root = Col([atlas])',
        'atlas = BodyAtlas("哪里最不舒服？", "back")',
      ].join('\n'),
      [
        'root = Col([atlas])',
        'atlas = BodyAtlas("请选腹部部位", "abdomen")',
      ].join('\n'),
      'root = Col([c])\nc = ChoiceCards("选择", [{"id":"a","label":"甲"},{"id":"b","label":"乙"}], false)',
      'root = Col([t])\nt = TimelinePills("时间", [{"id":"now","label":"今天"},{"id":"d3","label":"三天前"}], true)',
      'root = Col([s])\ns = ScaleSlider("程度", 0, 10, {"step":1,"unit":"分","scaleType":"pain","ticks":[{"value":0,"label":"无痛"},{"value":10,"label":"剧痛"}]})',
      'root = Col([n])\nn = NumberInputCard("体温", "℃", {"min":35,"max":42,"step":0.1})',
      'root = Col([m])\nm = MedicationCheckCard("用药核对", "请核实是否仍在服用", [{"id":"rx-1","title":"氨氯地平"}])',
      'root = Col([d])\nd = DocumentUploadCard("上传报告", "请拍照上传化验单")',
      'root = Col([cf])\ncf = ConflictResolveCard("核对差异", "三天", "其实是五天", [{"id":"keep","label":"按三天"},{"id":"new","label":"改为五天"}])',
      'root = Col([ok])\nok = ConfirmCard("核对预问诊", "胸闷三天", "确认交给医生", "继续补充")',
    ]) {
      const okResult = validateClinMeshOpenUiProgram(validPatient, { mode: 'final', profile: 'patient-previsit' })
      expect(okResult.ok, `${validPatient} => ${JSON.stringify(okResult.issues)}`).toBe(true)
      expect(checkOpenUiClientGuard(validPatient, { mode: 'final', profile: 'patient-previsit' }).ok, validPatient).toBe(true)
    }

    const badView = 'root = Col([a])\na = BodyAtlas("测试", "invalid")'
    expect(validateClinMeshOpenUiProgram(badView, { mode: 'final', profile: 'patient-previsit' }).ok).toBe(false)

    const badChoiceRole = 'root = Col([c])\nc = ChoiceCards("坏角色", [{"id":"a","label":"甲","role":"invalid"},{"id":"b","label":"乙"}])'
    expect(validateClinMeshOpenUiProgram(badChoiceRole, { mode: 'final', profile: 'patient-previsit' }).ok).toBe(false)

    const badChoiceMissing = 'root = Col([c])\nc = ChoiceCards("缺参数")'
    expect(validateClinMeshOpenUiProgram(badChoiceMissing, { mode: 'final', profile: 'patient-previsit' }).ok).toBe(false)

    for (const forbidden of [
      'root = Col([c])\nc = Chart("趋势", "line", ["D1"], [{name: "BP", values: [120]}])',
      'root = Col([n])\nn = NavButton("工作台", "/consultation")',
      'root = Col([e])\ne = EvidenceCard("指南", "ESC", "摘要")',
      'root = Col([a])\na = AskAssistantButton("追问", "请开立冠脉CTA")',
    ]) {
      const serverRes = validateClinMeshOpenUiProgram(forbidden, { mode: 'final', profile: 'patient-previsit' })
      expect(serverRes.ok, forbidden).toBe(false)
      const clientRes = checkOpenUiClientGuard(forbidden, { mode: 'final', profile: 'patient-previsit' })
      expect(clientRes.ok, forbidden).toBe(false)
    }
  })
})
