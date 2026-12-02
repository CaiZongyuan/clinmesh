import { useState } from 'react'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { EncounterCompletionChecklist } from '@clinmesh/web/outpatient-completion-checklist'
import {
  OutpatientOrderGateGuidance,
  resolveOutpatientOrderPrerequisiteGate,
} from '@clinmesh/web/outpatient-order-gate'
import { PatientBanner, PatientVitals } from '@clinmesh/web/outpatient-patient-summary'
import { getWorkspaceMessages } from '@clinmesh/web/workspace-i18n'
import type { DoctorCaseDetail, EncounterCompletionPreview } from '@clinmesh/contracts/his'
import { Link } from '@rspress/core/runtime'
import RotateCcwIcon from 'kubai-icons-react/line/icons/rotate-ccw'
import SunMoonIcon from 'kubai-icons-react/line/icons/sun-moon'
import { SourceLink, type PortalBuildMeta } from './source-link.tsx'

type CompletionPreset = 'blocked' | 'ready' | 'empty-draft'
type GatePreset = 'unsigned-and-unconfirmed' | 'signed-only' | 'ready'

function makeCompletionFixture(preset: CompletionPreset): EncounterCompletionPreview {
  if (preset === 'ready') {
    return {
      canComplete: true,
      encounterId: 'enc-demo-001',
      encounterVersion: '3',
      items: [
        { code: 'clinical-document-signed', status: 'complete', target: 'clinical-document', statusText: '首版门诊病历已电子签名（v1）' },
        { code: 'primary-diagnosis-confirmed', status: 'complete', target: 'diagnosis', statusText: '主诊断已确认：I20.0 不稳定型心绞痛' },
        { code: 'required-reports-acknowledged', status: 'complete', target: 'laboratory', statusText: '全部 2 份检验与心电报告已查阅确认' },
        { code: 'medication-conclusion-recorded', status: 'complete', target: 'medication-conclusion', statusText: '已签发本院处方（阿司匹林肠溶片等）' },
        { code: 'no-pending-drafts', status: 'complete', target: 'diagnosis', statusText: '无待提交草稿' },
        { code: 'disposition-complete', status: 'complete', target: 'clinical-document', statusText: '门诊随访与急诊警示处置完整' },
        { code: 'follow-up-complete', status: 'complete', target: 'clinical-document', statusText: '3 日内门诊复查肌钙蛋白与心电图' },
      ],
    }
  }
  if (preset === 'empty-draft') {
    return {
      canComplete: false,
      encounterId: 'enc-demo-001',
      encounterVersion: '2',
      items: [
        { code: 'clinical-document-signed', status: 'incomplete', target: 'clinical-document', statusText: '尚无已签署门诊病历' },
        { code: 'primary-diagnosis-confirmed', status: 'incomplete', target: 'diagnosis', statusText: '尚未确认有效主诊断' },
        { code: 'required-reports-acknowledged', status: 'complete', target: 'laboratory', statusText: '当前无待查阅医技报告' },
        { code: 'medication-conclusion-recorded', status: 'incomplete', target: 'medication-conclusion', statusText: '尚未记录处方或无需用药结论' },
        { code: 'no-pending-drafts', status: 'incomplete', target: 'clinical-document', statusText: '存在未签署的 12 字段病历草稿' },
        { code: 'disposition-complete', status: 'incomplete', target: 'clinical-document', statusText: '尚未填写处置方案' },
        { code: 'follow-up-complete', status: 'incomplete', target: 'clinical-document', statusText: '尚未填写随访安排' },
      ],
    }
  }
  return {
    canComplete: false,
    encounterId: 'enc-demo-001',
    encounterVersion: '3',
    items: [
      { code: 'clinical-document-signed', status: 'complete', target: 'clinical-document', statusText: '首版门诊病历已电子签名（v1）' },
      { code: 'primary-diagnosis-confirmed', status: 'complete', target: 'diagnosis', statusText: '主诊断已确认：I20.0 不稳定型心绞痛' },
      { code: 'required-reports-acknowledged', status: 'incomplete', target: 'laboratory', statusText: '高敏肌钙蛋白 I 报告已签发，待负责医生点击已阅' },
      { code: 'medication-conclusion-recorded', status: 'incomplete', target: 'medication-conclusion', statusText: '尚未开立有效处方或确认无需用药结论' },
      { code: 'no-pending-drafts', status: 'complete', target: 'diagnosis', statusText: '无待提交草稿' },
      { code: 'disposition-complete', status: 'complete', target: 'clinical-document', statusText: '处置方案已填写' },
      { code: 'follow-up-complete', status: 'complete', target: 'clinical-document', statusText: '随访安排已填写' },
    ],
  }
}

function makeBannerDetail(gatePreset: GatePreset): DoctorCaseDetail {
  const signed = gatePreset === 'unsigned-and-unconfirmed'
    ? []
    : [{
        compositionId: 'comp-demo-v1',
        versionId: '1',
        revisionNumber: 1,
        status: 'final',
        signedAt: '2026-11-29T09:20:00Z',
        signedBy: { practitionerId: 'prac-doc-01', practitionerRoleId: 'role-doc-01', display: '陈明 副主任医师' },
        title: '普通门诊首诊病历',
        content: {
          chiefComplaint: '阵发性胸闷伴胸骨后压榨感 2 小时',
          historyOfPresentIllness: '患者 2 小时前活动后出现胸骨后压榨样不适，休息 10 分钟后稍缓解，无明显放射痛。',
          priorMedicalHistory: '高血压病史 6 年，规律口服氨氯地平。',
          menstrualHistory: '',
          obstetricHistory: '',
          familyHistory: '父亲 58 岁时有冠心病史。',
          allergyHistory: '青霉素类药物皮疹史。',
          physicalExamination: '神志清，双肺呼吸音清，心律齐，未闻及明显病理性杂音。',
          auxiliaryExamination: '床旁 12 导联心电图及高敏肌钙蛋白 I 已开立。',
          assessment: '考虑不稳定型心绞痛可能，待回报心肌损伤标志物进一步分层。',
          disposition: '完善心肌损伤标志物与心电图复查，必要时转心内科进一步诊治。',
          followUp: '报告回报后立即复诊，如胸痛加重立即急诊就诊。',
        },
      }]

  const confirmation = gatePreset === 'ready'
    ? {
        confirmationId: 'diag-conf-1',
        revision: 1,
        confirmedAt: '2026-11-29T09:24:00Z',
        confirmedBy: { practitionerId: 'prac-doc-01', practitionerRoleId: 'role-doc-01', display: '陈明 副主任医师' },
        entries: [
          { code: 'I20.0', display: '不稳定型心绞痛', role: 'primary' as const, clinicalNote: '结合典型症状与高危因素' },
          { code: 'I10', display: '原发性高血压', role: 'secondary' as const },
        ],
      }
    : undefined

  return {
    caseId: 'case-demo-001',
    registrationNumber: 'GH-20261129-0018',
    allergies: [
      { code: 'PENICILLIN', display: '青霉素过敏' },
    ],
    priorFacts: [
      { code: 'I10', display: '原发性高血压（既往 6 年）' },
    ],
    encounter: {
      id: 'enc-demo-001',
      versionId: '3',
      status: 'in-progress',
      identifier: 'OP-20261129-0018',
      startedAt: '2026-11-29T09:05:00Z',
      departmentName: '心内科普通门诊',
      roomName: '心内科 2 诊室',
      serviceName: '普通门诊号',
    },
    patient: {
      id: 'pat-demo-001',
      identifier: 'P-SYN-00018',
      name: '林建国（合成样例）',
      gender: 'male',
      birthDate: '1968-05-14',
    },
    triage: {
      recordedAt: '2026-11-29T08:58:00Z',
      acuityCode: 'level-3',
    },
    presentation: {
      chiefComplaint: '阵发性胸闷伴胸骨后压榨感 2 小时',
      summary: '患者 2 小时前活动后出现胸骨后压榨样不适。',
      vitalSigns: {
        temperatureC: 36.6,
        pulseBpm: 84,
        respirationBpm: 18,
        bloodPressure: { systolicMmHg: 146, diastolicMmHg: 88 },
        oxygenSaturationPct: 98,
        weightKg: 74,
        heightCm: 173,
      },
    },
    consultation: {
      id: 'cons-demo-001',
      status: 'active',
      turns: [],
    },
    clinicalDocument: {
      draft: undefined,
      signed,
    },
    diagnosis: {
      draft: undefined,
      confirmation,
    },
  } as unknown as DoctorCaseDetail
}

export function ComponentPreviewGallery({
  meta,
}: {
  meta: PortalBuildMeta
}): React.JSX.Element {
  const [previewDark, setPreviewDark] = useState(false)
  const [completionPreset, setCompletionPreset] = useState<CompletionPreset>('blocked')
  const [gatePreset, setGatePreset] = useState<GatePreset>('unsigned-and-unconfirmed')
  const [interactionLog, setInteractionLog] = useState<string>('等待交互（点击任意预览控件观察真实回调）')
  const [activeTab, setActiveTab] = useState('outpatient')

  const messages = getWorkspaceMessages('zh-CN')
  const completionFixture = makeCompletionFixture(completionPreset)
  const bannerDetail = makeBannerDetail(gatePreset)
  const resolvedGate = resolveOutpatientOrderPrerequisiteGate(bannerDetail, (section) => {
    setInteractionLog(`OutpatientOrderGateGuidance 回调 → 导航至医生工作台页签「${section}」`)
  })

  const handleReset = (): void => {
    setPreviewDark(false)
    setCompletionPreset('blocked')
    setGatePreset('unsigned-and-unconfirmed')
    setInteractionLog('已重置为初始合成状态')
  }

  return (
    <div className="clinmesh-portal-stage space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary">真实源码直接复用</Badge>
            <Badge variant="outline">无网络写入 · 合成 Fixture</Badge>
          </div>
          <p className="text-sm text-muted-foreground">
            本画廊直接导入 <code>@clinmesh/ui</code> 与 <code>@clinmesh/web</code> 真实导出组件，不复制源码、不依赖后端服务。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            onClick={() => { setPreviewDark(prev => !prev) }}
            size="sm"
            type="button"
            variant="outline"
          >
            <SunMoonIcon aria-hidden="true" className="mr-1.5 size-4" />
            舞台主题：{previewDark ? '暗色' : '亮色'}
          </Button>
          <Button onClick={handleReset} size="sm" type="button" variant="secondary">
            <RotateCcwIcon aria-hidden="true" className="mr-1.5 size-4" />
            重置状态
          </Button>
        </div>
      </div>

      <Tabs onValueChange={(next) => { if (next !== null) setActiveTab(next) }} value={activeTab}>
        <TabsList>
          <TabsTrigger value="outpatient">真实门诊业务组件（3 项）</TabsTrigger>
          <TabsTrigger value="primitives">基础 UI 原语（@clinmesh/ui）</TabsTrigger>
        </TabsList>

        <TabsContent className="mt-4 space-y-6" value="outpatient">
          <div
            className={`clinmesh-web-root space-y-6 rounded-xl border border-border bg-background p-5 text-foreground ${previewDark ? 'dark' : ''}`}
            data-clinmesh-app="web"
            data-preview-theme={previewDark ? 'dark' : 'light'}
          >
            {/* 1. PatientBanner */}
            <Card>
              <CardHeader className="pb-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <CardTitle className="text-base">1. PatientBanner（门诊患者状态与体征横幅）</CardTitle>
                    <CardDescription>展示患者身份、分诊分级、生命体征与当前工作病历主诉投影。</CardDescription>
                  </div>
                  <SourceLink meta={meta} path="apps/web/src/features/outpatient/patient-summary.tsx" />
                </div>
              </CardHeader>
              <CardContent className="space-y-3">
                <PatientBanner
                  detail={bannerDetail}
                  messages={messages}
                  statusText={gatePreset === 'ready' ? '接诊中 · 已签署首版病历并确认主诊断' : '接诊中 · 待完成病历签署与主诊断确认'}
                />
                <div className="rounded-md border border-border bg-muted/30 px-3 py-2">
                  <PatientVitals detail={bannerDetail} messages={messages} />
                </div>
              </CardContent>
            </Card>

            {/* 2. OutpatientOrderGateGuidance */}
            <Card>
              <CardHeader className="pb-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <CardTitle className="text-base">2. OutpatientOrderGateGuidance（开单前置门禁）</CardTitle>
                    <CardDescription>
                      直接运行 <code>resolveOutpatientOrderPrerequisiteGate</code> 纯函数，验证 <code>CLINICAL_DOCUMENT_UNSIGNED</code> 与 <code>DIAGNOSIS_UNCONFIRMED</code> 门禁状态。
                    </CardDescription>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Link className="text-xs font-medium text-info underline" to="/workflows/">查看对应门诊流程</Link>
                    <SourceLink meta={meta} path="apps/web/src/features/outpatient/outpatient-order-gate.tsx" />
                  </div>
                </div>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="flex flex-wrap gap-2">
                  <Button
                    onClick={() => { setGatePreset('unsigned-and-unconfirmed') }}
                    size="sm"
                    type="button"
                    variant={gatePreset === 'unsigned-and-unconfirmed' ? 'default' : 'outline'}
                  >
                    未签病历 + 未确诊断（阻断）
                  </Button>
                  <Button
                    onClick={() => { setGatePreset('signed-only') }}
                    size="sm"
                    type="button"
                    variant={gatePreset === 'signed-only' ? 'default' : 'outline'}
                  >
                    已签病历 · 缺主诊断（阻断）
                  </Button>
                  <Button
                    onClick={() => { setGatePreset('ready') }}
                    size="sm"
                    type="button"
                    variant={gatePreset === 'ready' ? 'default' : 'outline'}
                  >
                    门禁已满足（放行）
                  </Button>
                </div>
                <div className="rounded-md border border-border bg-muted/40 p-3">
                  {resolvedGate.blocked ? (
                    <OutpatientOrderGateGuidance gate={resolvedGate} locale="zh-CN" />
                  ) : (
                    <p className="text-xs font-medium text-success">
                      门禁已通过：首版病历已签署且存在有效主诊断，允许正式签发医技申请与处方。
                    </p>
                  )}
                </div>
              </CardContent>
            </Card>

            {/* 3. EncounterCompletionChecklist */}
            <Card>
              <CardHeader className="pb-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <CardTitle className="text-base">3. EncounterCompletionChecklist（七项完诊门禁检查单）</CardTitle>
                    <CardDescription>将未完项按服务端编码与状态展开并提供一键跳转，已完成项折叠归拢。</CardDescription>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Link className="text-xs font-medium text-info underline" to="/ontology/">查看 Encounter 生命周期</Link>
                    <SourceLink meta={meta} path="apps/web/src/features/outpatient/completion-checklist.tsx" />
                  </div>
                </div>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="flex flex-wrap gap-2">
                  <Button
                    onClick={() => { setCompletionPreset('blocked') }}
                    size="sm"
                    type="button"
                    variant={completionPreset === 'blocked' ? 'default' : 'outline'}
                  >
                    部分未完（缺报告已阅 &amp; 用药结论）
                  </Button>
                  <Button
                    onClick={() => { setCompletionPreset('empty-draft') }}
                    size="sm"
                    type="button"
                    variant={completionPreset === 'empty-draft' ? 'default' : 'outline'}
                  >
                    初诊草稿态（多项未完）
                  </Button>
                  <Button
                    onClick={() => { setCompletionPreset('ready') }}
                    size="sm"
                    type="button"
                    variant={completionPreset === 'ready' ? 'default' : 'outline'}
                  >
                    全部七项通过（可完诊）
                  </Button>
                </div>
                <EncounterCompletionChecklist
                  completion={completionFixture}
                  locale="zh-CN"
                  messages={messages}
                  onNavigate={(target) => {
                    setInteractionLog(`EncounterCompletionChecklist 回调 → 前往补齐「${target}」`)
                  }}
                />
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        <TabsContent className="mt-4 space-y-4" value="primitives">
          <div
            className={`clinmesh-web-root space-y-4 rounded-xl border border-border bg-background p-5 text-foreground ${previewDark ? 'dark' : ''}`}
            data-clinmesh-app="web"
            data-preview-theme={previewDark ? 'dark' : 'light'}
          >
            <Card>
              <CardHeader className="pb-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <CardTitle className="text-base">按钮、状态徽章与临床警示（@clinmesh/ui）</CardTitle>
                    <CardDescription>严格使用语义 CSS Token，支持键盘焦点环与暗色模式自动切换。</CardDescription>
                  </div>
                  <SourceLink meta={meta} path="packages/ui/src/components/button.tsx" />
                </div>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Button onClick={() => { setInteractionLog('点击 Primary 按钮') }} size="sm" type="button">确认提交</Button>
                  <Button onClick={() => { setInteractionLog('点击 Secondary 按钮') }} size="sm" type="button" variant="secondary">保存草稿</Button>
                  <Button onClick={() => { setInteractionLog('点击 Outline 按钮') }} size="sm" type="button" variant="outline">预览费用</Button>
                  <Button onClick={() => { setInteractionLog('点击 Destructive 按钮') }} size="sm" type="button" variant="destructive">撤回未调剂处方</Button>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge>已实现</Badge>
                  <Badge variant="secondary">普通门诊</Badge>
                  <Badge variant="outline">high-risk-write</Badge>
                  <Badge variant="destructive">门禁阻断</Badge>
                </div>
                <Alert>
                  <AlertTitle>临床语义提示</AlertTitle>
                  <AlertDescription>
                    检验真空采血管管帽色与高风险人工确认控件 <code>[data-agent-confirm]</code> 受医疗安全护栏锁定，任何主题不可覆盖隐藏。
                  </AlertDescription>
                </Alert>
              </CardContent>
            </Card>
          </div>
        </TabsContent>
      </Tabs>

      <div aria-live="polite" className="rounded-md border border-border bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">交互事件回显：</span>
        {interactionLog}
      </div>
    </div>
  )
}
