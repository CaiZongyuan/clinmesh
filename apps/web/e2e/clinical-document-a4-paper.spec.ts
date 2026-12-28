import { randomUUID } from 'node:crypto'
import {
  editClinicalChangesetResponseSchema,
  proposeClinicalChangesetResponseSchema,
  readClinicalChangesetResponseSchema,
} from '@clinmesh/contracts/clinical-proposal'
import { clinicalCatalogSchema } from '@clinmesh/contracts/his'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { persona, startConsultationCase, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { expect, test } from './fixtures.ts'
import { issueClinicalAssistGrant } from './inpatient-changeset.fixture.ts'
import { signChangesetInWorkspace, stubOutpatientQualityChatPayload } from './outpatient-order-gate.fixture.ts'
import { closeQueue, expectConsultationStarted, openQueue } from './queue-overlay.fixture.ts'
import { currentRoleHeader } from './request-role.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'

test('#1079 A4 公文纸张编辑、字段内统一建议行与 SourceWindow 光标恢复、清洁预览／缩放／打印、签批预览、宽窄屏深浅色与完诊只读视图', async ({ page, webRoot }) => {
  const server = await startBrowserServer(webRoot, {
    extraEnabledModules: ['clinical-proposal', 'agent-runtime'],
    patientPersonaModel: 'synthetic-persona',
    syntheaProvider: new StubSyntheaProvider(),
    chatCompletionsProvider: {
      completeJson: async (input) => {
        const quality = stubOutpatientQualityChatPayload(input)
        if (quality !== undefined) return { model: input.model, content: JSON.stringify(quality) }
        return {
          model: input.model,
          content: JSON.stringify({
            ...persona,
            chiefComplaint: '活动后胸闷 2 周',
            symptomExperience: '近 2 周快走后胸骨后发闷，休息 5 分钟可缓解。',
            openingStatement: '医生，我最近快走就胸口发闷。',
          }),
        }
      },
    },
  })
  const pageErrors: string[] = []
  page.on('pageerror', error => pageErrors.push(error.message))

  try {
    const started = await startConsultationCase(server.runtime, server.password, server.origin, {
      chiefComplaint: '活动后胸闷 2 周',
      temperatureC: 36.7,
    })
    const subjectId = started.outpatientCaseId

    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${server.origin}/consultation`)
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(server.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await openQueue(page)
    await page.getByRole('tab', { name: '待诊', exact: true }).click()
    await page.getByRole('button', { name: /^选择病例 / }).click()
    await page.getByRole('button', { name: '开始首诊', exact: true }).click()
    await expectConsultationStarted(page)
    await closeQueue(page)
    await openWorkspaceTab(page, '病历')

    // 1) A4 纸张基础版式：医院抬头、患者就诊信息、体征去重、只读印象诊断（无插入诊断）与医生签字栏；表头透明且不吸顶
    const recordSection = page.locator('[data-changeset-section="record"]')
    const toolbar = recordSection.locator('#structured-clinical-document-heading').locator('xpath=ancestor::div[contains(@class,"cm-emr-print-hide")]')
    const toolbarStyle = await toolbar.evaluate(el => {
      const style = getComputedStyle(el)
      return { position: style.position, backgroundColor: style.backgroundColor }
    })
    expect(toolbarStyle.position).toBe('static')
    expect(toolbarStyle.backgroundColor).toBe('rgba(0, 0, 0, 0)')
    const paper = recordSection.getByRole('article')
    await expect(paper).toBeVisible()
    await expect(paper).toHaveAttribute('data-emr-paper-mode', 'edit')
    await expect(paper).toContainText('ClinMesh 医疗中心')
    const metaGroup = paper.getByRole('group', { name: '患者就诊信息' })
    await expect(metaGroup).toContainText('张琴')
    await expect(metaGroup).toContainText('门诊号：')
    await expect(metaGroup).toContainText('患者号：')
    await expect(paper.getByRole('group', { name: '医生签字栏' })).toContainText('待签署')
    await expect(paper.getByRole('button', { name: /插入诊断/ })).toHaveCount(0)

    // 预填体格检查已含「分诊生命体征：T ...」时不重复展示体征条；改写为纯查体结论后自动展示结构化生命体征条
    const examField = paper.getByLabel('体格检查', { exact: true })
    await expect(examField).toHaveValue(/^分诊生命体征：T /)
    await expect(paper.getByRole('group', { name: '生命体征' })).toHaveCount(0)
    await examField.fill('双肺呼吸音清，心律齐，未闻及病理性杂音。')
    await examField.blur()
    await expect(paper.getByRole('group', { name: '生命体征' })).toBeVisible()
    await expect(paper.getByRole('group', { name: '生命体征' })).toContainText('36.7')
    await expect.poll(async () => {
      const latest = readClinicalChangesetResponseSchema.parse(
        await (await page.request.get(
          `${server.origin}/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${encodeURIComponent(subjectId)}`,
        )).json(),
      )
      return latest.changeset?.groups.find(group => group.groupKind === 'clinical-note' && group.status === 'draft')?.payload.physicalExamination
    }).toBe('双肺呼吸音清，心律齐，未闻及病理性杂音。')

    // 2) 通过真实后端写入已采纳主诉与待签诊断草稿 + 助手提案（普通建议 + 冲突建议），核验填写岛内建议行与只读印象诊断同步
    const catalog = clinicalCatalogSchema.parse(
      await (await page.request.get(`${server.origin}/api/his/v1/catalogs/clinical`)).json(),
    )
    const firstDx = catalog.diagnoses.find(item => !item.code.startsWith('R07'))
    const secondDx = catalog.diagnoses.find(item => item.id !== firstDx?.id && !item.code.startsWith('R07'))
    expect(firstDx).toBeDefined()
    expect(secondDx).toBeDefined()

    const currentChangeset = readClinicalChangesetResponseSchema.parse(
      await (await page.request.get(
        `${server.origin}/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${encodeURIComponent(subjectId)}`,
      )).json(),
    )
    const baseRev = currentChangeset.changeset?.rev ?? 0
    const editRes = await page.request.post(`${server.origin}/api/his/v1/clinical-changesets/actions/edit`, {
      headers: {
        origin: server.origin,
        'idempotency-key': randomUUID(),
        ...(await currentRoleHeader(page, server.origin)),
      },
      data: {
        input: {
          subjectKind: 'outpatient',
          subjectId,
          expectedRev: baseRev,
          edits: [
            {
              groupKind: 'clinical-note',
              action: 'patch',
              operations: [
                { kind: 'set', fieldPath: 'clinicalNote.chiefComplaint', value: '医生已写主诉：活动后胸闷 2 周。' },
                { kind: 'set', fieldPath: 'clinicalNote.disposition', value: '暂无需用药，嘱避免剧烈运动并观察胸闷变化。' },
              ],
            },
            {
              groupKind: 'diagnosis-set',
              action: 'patch',
              operations: [
                { kind: 'upsert-row', fieldPath: 'diagnosis.items', rowId: 'dx-sec', value: { rowId: 'dx-sec', catalogItemId: secondDx!.id, role: 'secondary', verificationStatus: 'provisional' } },
                { kind: 'upsert-row', fieldPath: 'diagnosis.items', rowId: 'dx-pri', value: { rowId: 'dx-pri', catalogItemId: firstDx!.id, role: 'primary', verificationStatus: 'confirmed' } },
              ],
            },
          ],
        },
      },
    })
    expect(editRes.ok(), await editRes.text()).toBe(true)
    const revAfterEdit = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset.rev

    const token = await issueClinicalAssistGrant(server)
    const proposeRes = await page.request.post(`${server.origin}/api/his/v1/clinical-changesets/actions/propose`, {
      headers: { origin: server.origin, authorization: `Bearer ${token}`, 'idempotency-key': randomUUID() },
      data: {
        input: {
          subjectKind: 'outpatient',
          subjectId,
          expectedRev: revAfterEdit,
          turnId: randomUUID(),
          proposals: [{
            groupKind: 'clinical-note',
            entries: [
              {
                draftId: 'draft-cc-conflict',
                fieldPath: 'clinicalNote.chiefComplaint',
                operation: 'set',
                value: '助手整理主诉：快走后胸骨后发闷 2 周。',
                rationale: '患者自述快走后胸口发闷两周',
              },
              {
                draftId: 'draft-assessment-fill',
                fieldPath: 'clinicalNote.assessment',
                operation: 'set',
                value: '劳力性胸闷，考虑稳定型心绞痛可能。',
                rationale: '结合活动后胸闷与既往史初步评估',
              },
              {
                draftId: 'draft-followup-fill',
                fieldPath: 'clinicalNote.followUp',
                operation: 'set',
                value: '若出现静息胸痛立即急诊。',
                rationale: '心血管高危预警随访',
              },
            ],
          }],
        },
      },
    })
    expect(proposeRes.ok(), await proposeRes.text()).toBe(true)
    proposeClinicalChangesetResponseSchema.parse(await proposeRes.json())

    // 刷新同步后端最新变更，核验只读印象诊断主诊置顶 #1 与填写岛内建议行三态/差异
    await page.reload()
    await openWorkspaceTab(page, '病历')

    const impression = paper.locator('[data-clinical-document-section="impression-diagnosis"]')
    await expect(impression.getByRole('listitem')).toHaveCount(2)
    await expect(impression.getByRole('listitem').nth(0)).toContainText(`1. ${firstDx!.nameZh}`)
    await expect(impression.getByRole('listitem').nth(0)).toContainText('主诊断')
    await expect(impression.getByRole('listitem').nth(1)).toContainText(`2. ${secondDx!.nameZh}`)

    const conflictStrip = paper.getByTestId('draft-suggestion-strip-clinicalNote.chiefComplaint')
    await expect(conflictStrip).toBeVisible()
    await expect(conflictStrip.locator('del')).toBeVisible()
    await expect(conflictStrip.locator('ins')).toBeVisible()
    await expect(recordSection.getByRole('button', { name: '冲突 1' })).toBeVisible()
    await expect(recordSection.getByRole('button', { name: '全部采纳 2' })).toBeVisible()

    // 3) 点击填写岛内来源芯片打开 SourceWindow：右上角为纯图标 X 关闭按钮、点击非弹窗区域可关闭、按 Esc 关闭后无损恢复主诉输入框光标与选区
    const chiefInput = paper.getByLabel('主诉', { exact: true })
    await chiefInput.focus()
    await chiefInput.evaluate(el => (el as HTMLInputElement).setSelectionRange(2, 6))
    const ccActions = paper.getByTestId('draft-field-actions-clinicalNote.chiefComplaint')
    await ccActions.getByRole('button', { name: '助手' }).click()
    const sourceDialog = page.getByRole('dialog', { name: '来源' })
    await expect(sourceDialog).toBeVisible()
    await expect(sourceDialog).toContainText('患者自述快走后胸口发闷两周')
    const sourceCloseBtn = sourceDialog.getByRole('button', { name: '关闭', exact: true })
    await expect(sourceCloseBtn).toHaveText('')
    await expect(sourceCloseBtn.locator('svg')).toHaveCount(1)

    // 点击弹窗外部区域即可关闭来源弹窗
    await page.mouse.click(24, 24)
    await expect(sourceDialog).toHaveCount(0)

    // 再次从主诉输入框打开后按 Esc 关闭，无损恢复光标与选区
    await chiefInput.focus()
    await chiefInput.evaluate(el => (el as HTMLInputElement).setSelectionRange(2, 6))
    await ccActions.getByRole('button', { name: '助手' }).click()
    await expect(sourceDialog).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(sourceDialog).toHaveCount(0)
    const restored = await chiefInput.evaluate(el => ({
      focused: document.activeElement === el,
      start: (el as HTMLInputElement).selectionStart,
      end: (el as HTMLInputElement).selectionEnd,
    }))
    expect(restored).toEqual({ focused: true, start: 2, end: 6 })

    // 点击右上角「诊疗回顾」时患者头部不跳出占位骨架区块，浮窗右上角为图标 X 且点击窗外可关闭
    const patientBanner = page.getByRole('region', { name: '当前患者' })
    const bannerBoxBefore = await patientBanner.boundingBox()
    expect(bannerBoxBefore).not.toBeNull()
    await patientBanner.getByRole('button', { name: '诊疗回顾', exact: true }).click()
    expect(await patientBanner.locator('[data-slot="skeleton"]').count()).toBe(0)
    const reviewDialog = page.getByRole('dialog', { name: '诊疗回顾' })
    await expect(reviewDialog).toBeVisible()
    const bannerBoxAfter = await patientBanner.boundingBox()
    expect(Math.abs(bannerBoxAfter!.height - bannerBoxBefore!.height)).toBeLessThan(4)
    await expect(reviewDialog.getByRole('button', { name: '关闭', exact: true })).toHaveText('')
    await page.mouse.click(24, 24)
    await expect(reviewDialog).toHaveCount(0)

    // 4) 清洁预览切换、代表性比例缩放与 @media print 清洁打印（隐藏壳层与未采纳建议行控件）
    await recordSection.getByRole('button', { name: '预览', exact: true }).click()
    await expect(paper).toHaveAttribute('data-emr-paper-mode', 'clean')
    await recordSection.getByRole('button', { name: '编辑', exact: true }).click()
    await expect(paper).toHaveAttribute('data-emr-paper-mode', 'edit')

    const zoomCombo = recordSection.getByRole('combobox', { name: '病历缩放比例' })
    for (const percent of [125, 70, 100]) {
      await zoomCombo.click()
      await page.getByRole('option', { name: `${percent}%`, exact: true }).click()
      await expect.poll(() => paper.evaluate(node => Number(getComputedStyle(node).zoom))).toBe(percent / 100)
    }

    await page.emulateMedia({ media: 'print' })
    await page.evaluate(() => {
      window.print = () => {
        const target = document.querySelector<HTMLElement>('[data-print-record]')
        const header = document.querySelector<HTMLElement>('.clinmesh-web-root header')
        const conflictStripEl = target?.querySelector<HTMLElement>('[data-record-suggestion-strip]')
        const conflictActionsEl = target?.querySelector<HTMLElement>('[data-record-suggestion-actions]')
        const metaGrid = target?.querySelector<HTMLElement>('[aria-label="患者就诊信息"]')
        const signGrid = target?.querySelector<HTMLElement>('[aria-label="医生签字栏"]')
        const chiefPrintTarget = target?.querySelector<HTMLElement>('[data-clinical-document-field="chiefComplaint"] [data-print-value]')
        ;(window as unknown as { __printCheck?: unknown }).__printCheck = {
          hasTarget: Boolean(target),
          zoom: target ? getComputedStyle(target).zoom : null,
          headerDisplay: header ? getComputedStyle(header).display : null,
          stripDisplay: conflictStripEl ? getComputedStyle(conflictStripEl).display : null,
          actionsDisplay: conflictActionsEl ? getComputedStyle(conflictActionsEl).display : null,
          metaCols: metaGrid ? getComputedStyle(metaGrid).gridTemplateColumns.split(' ').length : 0,
          signCols: signGrid ? getComputedStyle(signGrid).gridTemplateColumns.split(' ').length : 0,
          chiefAfterContent: chiefPrintTarget ? getComputedStyle(chiefPrintTarget, '::after').content : null,
          bodyInnerText: document.body.innerText,
        }
      }
    })
    await recordSection.getByRole('button', { name: '打印病历', exact: true }).click()
    const printCheck = await page.evaluate(() => (window as unknown as { __printCheck?: Record<string, unknown> }).__printCheck)
    await page.emulateMedia({ media: 'screen' })

    expect(printCheck).toMatchObject({
      hasTarget: true,
      zoom: '1',
      headerDisplay: 'none',
      stripDisplay: 'none',
      actionsDisplay: 'none',
      metaCols: 3,
      signCols: 2,
    })
    expect(String(printCheck?.chiefAfterContent)).toContain('医生已写主诉：活动后胸闷 2 周。')
    expect(String(printCheck?.bodyInnerText)).toContain('ClinMesh 医疗中心')
    expect(String(printCheck?.bodyInnerText)).toContain(firstDx!.nameZh)
    expect(String(printCheck?.bodyInnerText)).not.toContain('全部采纳')

    // 5) 批量采纳安全项、解决冲突、通过头部「预览并签署」核对清洁 A4 签批弹窗
    await recordSection.getByRole('button', { name: '全部采纳 2' }).click()
    await expect(recordSection.getByRole('button', { name: /全部采纳/ })).toHaveCount(0)
    await ccActions.getByRole('button', { name: '保留' }).click()
    await expect(recordSection.getByRole('button', { name: /冲突/ })).toHaveCount(0)

    await recordSection.getByRole('button', { name: '预览并签署', exact: true }).click()
    const signDialog = page.getByRole('alertdialog', { name: '签署前核对' })
    await expect(signDialog).toBeVisible()
    const signPaper = signDialog.locator('[data-clinical-sign-paper="true"]')
    await expect(signPaper).toBeVisible()
    await expect(signPaper).toHaveAttribute('data-emr-paper-mode', 'clean')
    await expect(signPaper.getByRole('group', { name: '患者就诊信息' })).toContainText('张琴')
    await expect(signPaper.locator('[data-clinical-document-section="impression-diagnosis"]')).toContainText(firstDx!.nameZh)
    await expect(signPaper.getByRole('group', { name: '医生签字栏' })).toContainText('待签署')

    // 6) 核验 1030 风格左栏与顶栏右上角、宽屏深色模式及窄屏（< 768px）2 列回落无横向溢出
    await signDialog.getByRole('button', { name: '返回修改', exact: true }).click()
    await expect(signDialog).toHaveCount(0)

    const appRail = page.locator('[data-cm="app-rail"]')
    const globalHeader = page.locator('[data-cm="header"]')
    const appShellCard = page.locator('[data-cm="app-shell-card"]')
    const rightRail = page.getByRole('complementary', { name: '诊疗建议侧栏' })
    const queueCol = page.locator('[data-workspace-id="outpatient-doctor"] .clinmesh-card-queue')
    const mainCard = page.locator('[data-workspace-id="outpatient-doctor"] .clinmesh-card-main')
    await expect(appRail.locator('[data-cm="rail-user-menu"]')).toBeVisible()
    await expect(appRail.getByRole('button', { name: '设置中心' })).toHaveCount(0)
    await expect(globalHeader.locator('[data-cm="header-user-menu"]')).toHaveCount(0)
    await expect(globalHeader.locator('[data-cm="header-assistant-trigger"]')).toContainText('临床助手')
    await expect(patientBanner.getByTestId('expand-assistant-rail-btn')).toHaveCount(0)
    await appRail.getByRole('button', { name: '展开左侧主导航栏' }).click()
    await expect(appRail).toHaveAttribute('data-rail-mode', 'expanded')
    await appRail.getByRole('button', { name: '收起左侧主导航栏' }).click()
    await expect(appRail).toHaveAttribute('data-rail-mode', 'rail')

    // 核验右侧栏为通体高度（顶边与顶栏平齐、底边与队列及主卡平齐），各卡片保留紧凑 6px 灰缝层次
    await openQueue(page)
    if (!(await rightRail.isVisible())) {
      await globalHeader.locator('[data-cm="header-assistant-trigger"]').click()
      await expect(rightRail).toBeVisible()
    }
    const [shellBox, headerBox, rightRailBox, queueBox, mainBox] = await Promise.all([
      appShellCard.boundingBox(),
      globalHeader.boundingBox(),
      rightRail.boundingBox(),
      queueCol.boundingBox(),
      mainCard.boundingBox(),
    ])
    expect(shellBox).not.toBeNull()
    expect(headerBox).not.toBeNull()
    expect(rightRailBox).not.toBeNull()
    expect(queueBox).not.toBeNull()
    expect(mainBox).not.toBeNull()
    // 右侧栏通体高度：顶部与顶栏平齐，底部与候诊队列及中间主卡平齐
    expect(Math.abs(rightRailBox!.y - headerBox!.y)).toBeLessThanOrEqual(2)
    expect(Math.abs((rightRailBox!.y + rightRailBox!.height) - (mainBox!.y + mainBox!.height))).toBeLessThanOrEqual(2)
    expect(Math.abs((queueBox!.y + queueBox!.height) - (mainBox!.y + mainBox!.height))).toBeLessThanOrEqual(2)
    expect(Math.abs(queueBox!.y - mainBox!.y)).toBeLessThanOrEqual(2)
    // 各卡片之间与外缘保持紧凑 6px（4–8px）灰缝
    const headerToMainGap = mainBox!.y - (headerBox!.y + headerBox!.height)
    const queueToMainGap = mainBox!.x - (queueBox!.x + queueBox!.width)
    const mainToRightGap = rightRailBox!.x - (mainBox!.x + mainBox!.width)
    const rightEdgeGap = (shellBox!.x + shellBox!.width) - (rightRailBox!.x + rightRailBox!.width)
    expect(headerToMainGap).toBeGreaterThanOrEqual(4)
    expect(headerToMainGap).toBeLessThanOrEqual(8)
    expect(queueToMainGap).toBeGreaterThanOrEqual(4)
    expect(queueToMainGap).toBeLessThanOrEqual(8)
    expect(mainToRightGap).toBeGreaterThanOrEqual(4)
    expect(mainToRightGap).toBeLessThanOrEqual(8)
    expect(rightEdgeGap).toBeGreaterThanOrEqual(4)
    expect(rightEdgeGap).toBeLessThanOrEqual(8)
    await closeQueue(page)

    const lightBg = await paper.evaluate(el => getComputedStyle(el).backgroundColor)
    await appRail.locator('[data-cm="rail-user-menu"]').click()
    await page.getByRole('menuitemradio', { name: '暗色', exact: true }).click()
    await page.keyboard.press('Escape')
    await expect.poll(async () => paper.evaluate(el => getComputedStyle(el).backgroundColor)).not.toBe(lightBg)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    expect(await recordSection.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)

    await page.setViewportSize({ width: 640, height: 900 })
    await expect(globalHeader.locator('[data-cm="header-user-menu"]')).toBeVisible()
    await expect.poll(async () => paper.getByRole('group', { name: '患者就诊信息' }).evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length)).toBe(2)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    expect(await recordSection.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)

    await page.setViewportSize({ width: 1440, height: 900 })
    await appRail.locator('[data-cm="rail-user-menu"]').click()
    await page.getByRole('menuitemradio', { name: '亮色', exact: true }).click()
    await page.keyboard.press('Escape')
    await expect.poll(async () => paper.evaluate(el => getComputedStyle(el).backgroundColor)).toBe(lightBg)

    // 7) 签署病历、核验已签署只读清洁 A4 纸张，并完成接诊核验「已完诊」清洁 A4 只读视图
    await recordSection.getByRole('button', { name: '预览并签署', exact: true }).click()
    const finalDialog = page.getByRole('alertdialog', { name: '签署前核对' })
    await finalDialog.getByRole('button', { name: '签署门诊病历', exact: true }).click()
    await expect(finalDialog).toHaveCount(0)

    const signedPaper = recordSection.locator('[data-clinical-document-signed-paper]')
    await expect(signedPaper).toBeVisible()
    await expect(signedPaper).toHaveAttribute('data-emr-paper-mode', 'clean')
    await expect(signedPaper.locator('[data-clinical-document-section="impression-diagnosis"]')).toContainText(firstDx!.nameZh)
    await expect(signedPaper.getByRole('group', { name: '医生签字栏' })).toContainText('电子病历已签章生效')

    // 已签署态表头状态标题、缩放、打印与「修改病历」位于同一行，不串行且可切换修订表单
    const signedHeading = recordSection.getByRole('heading', { name: '门诊病历已签署', exact: true })
    const printBtn = recordSection.getByRole('button', { name: '打印病历', exact: true })
    const editBtn = recordSection.getByRole('button', { name: '修改病历', exact: true })
    await expect(signedHeading).toBeVisible()
    await expect(editBtn).toBeVisible()
    const [headingBox, printBox, editBox] = await Promise.all([
      signedHeading.boundingBox(),
      printBtn.boundingBox(),
      editBtn.boundingBox(),
    ])
    expect(headingBox).not.toBeNull()
    expect(printBox).not.toBeNull()
    expect(editBox).not.toBeNull()
    expect(Math.abs(headingBox!.y - editBox!.y)).toBeLessThan(12)
    expect(Math.abs(printBox!.y - editBox!.y)).toBeLessThan(4)

    await editBtn.click()
    await expect(recordSection.getByRole('heading', { name: '更新病历记录', exact: true })).toBeVisible()
    const collapseBtn = recordSection.getByRole('button', { name: '收起修订表单', exact: true })
    const [revisionPrintBox, collapseBox] = await Promise.all([
      printBtn.boundingBox(),
      collapseBtn.boundingBox(),
    ])
    expect(revisionPrintBox).not.toBeNull()
    expect(collapseBox).not.toBeNull()
    expect(collapseBox!.x).toBeGreaterThan(revisionPrintBox!.x)
    expect(Math.abs((collapseBox!.x + collapseBox!.width) - (editBox!.x + editBox!.width))).toBeLessThan(4)
    await collapseBtn.click()
    await expect(signedHeading).toBeVisible()

    // 签署已暂存诊断、确认无需用药并完诊，核验完诊病例列表中的清洁 A4 只读纸张
    await signChangesetInWorkspace(page, { expectedGroups: 1 })
    await openWorkspaceTab(page, '处方')
    await page.getByRole('button', { name: '无需用药', exact: true }).click()
    await signChangesetInWorkspace(page, { expectedGroups: 1 })
    await expect(page.getByText('已确认无需用药', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: /^完诊核对 \d+\/\d+$/ }).click()
    await page.getByRole('button', { name: '签署并完诊', exact: true }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)

    await openQueue(page)
    await page.getByRole('tab', { name: '完诊', exact: true }).click()
    await page.getByRole('button', { name: '查看病例 张琴', exact: true }).click()
    const completedRegion = page.getByRole('region', { name: '已完诊病例详情', exact: true })
    await completedRegion.getByRole('tab', { name: /正式病历/ }).click()
    const completedPaper = completedRegion.getByRole('article').first()
    await expect(completedPaper).toBeVisible()
    await expect(completedPaper).toHaveAttribute('data-emr-paper-mode', 'clean')
    await expect(completedPaper.getByRole('group', { name: '患者就诊信息' })).toContainText('张琴')
    await expect(completedPaper.locator('[data-clinical-document-section="impression-diagnosis"]')).toContainText(`1. ${firstDx!.nameZh}`)
    await expect(completedPaper.getByRole('group', { name: '医生签字栏' })).toContainText('电子病历已签章生效')

    expect(pageErrors).toEqual([])
  } finally {
    await server.close()
  }
})

test('核对弹窗关闭并同步切换页签后返回病历记录不残留 inert，滚轮滚动与页内交互正常', async ({ page, webRoot }) => {
  const server = await startBrowserServer(webRoot, {
    extraEnabledModules: ['clinical-proposal', 'agent-runtime'],
    patientPersonaModel: 'synthetic-persona',
    syntheaProvider: new StubSyntheaProvider(),
    chatCompletionsProvider: {
      completeJson: async (input) => {
        const quality = stubOutpatientQualityChatPayload(input)
        if (quality !== undefined) return { model: input.model, content: JSON.stringify(quality) }
        return {
          model: input.model,
          content: JSON.stringify({
            ...persona,
            chiefComplaint: '活动后胸闷 3 周',
            symptomExperience: '三个星期左右了，胸口发紧的时候没吃药，也没买过什么治心脏的药。',
            openingStatement: '三个星期左右了。',
          }),
        }
      },
    },
  })
  const pageErrors: string[] = []
  page.on('pageerror', error => pageErrors.push(error.message))

  try {
    const started = await startConsultationCase(server.runtime, server.password, server.origin, {
      chiefComplaint: '活动后胸闷 3 周',
      temperatureC: 36.7,
    })
    const subjectId = started.outpatientCaseId

    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${server.origin}/consultation`)
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(server.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await openQueue(page)
    await page.getByRole('tab', { name: '待诊', exact: true }).click()
    await page.getByRole('button', { name: /^选择病例 / }).click()
    await page.getByRole('button', { name: '开始首诊', exact: true }).click()
    await expectConsultationStarted(page)
    await closeQueue(page)
    await openWorkspaceTab(page, '病历')

    // 暂存一条非主诊断草稿，使底部「核对1 项诊断」弹窗出现「核对主诊断」跳转按钮
    const catalog = clinicalCatalogSchema.parse(
      await (await page.request.get(`${server.origin}/api/his/v1/catalogs/clinical`)).json(),
    )
    const secondaryDx = catalog.diagnoses[0]
    expect(secondaryDx).toBeDefined()
    const currentChangeset = readClinicalChangesetResponseSchema.parse(
      await (await page.request.get(
        `${server.origin}/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${encodeURIComponent(subjectId)}`,
      )).json(),
    )
    const editRes = await page.request.post(`${server.origin}/api/his/v1/clinical-changesets/actions/edit`, {
      headers: {
        origin: server.origin,
        'idempotency-key': randomUUID(),
        ...(await currentRoleHeader(page, server.origin)),
      },
      data: {
        input: {
          subjectKind: 'outpatient',
          subjectId,
          expectedRev: currentChangeset.changeset?.rev ?? 0,
          edits: [{
            groupKind: 'diagnosis-set',
            action: 'patch',
            operations: [{
              kind: 'upsert-row',
              fieldPath: 'diagnosis.items',
              rowId: 'dx-sec-only',
              value: {
                rowId: 'dx-sec-only',
                catalogItemId: secondaryDx!.id,
                role: 'secondary',
                verificationStatus: 'provisional',
              },
            }],
          }],
        },
      },
    })
    expect(editRes.ok(), await editRes.text()).toBe(true)

    await page.reload()
    await openWorkspaceTab(page, '病历')

    // 打开底部「核对1 项诊断」弹窗 -> 点击「前往修改 →」（同帧关闭弹窗并切到「诊断」页签）
    await page.getByRole('button', { name: '核对1 项诊断' }).click()
    const signDialog = page.getByRole('alertdialog', { name: '签署前核对' })
    await expect(signDialog).toBeVisible()
    await signDialog.getByRole('button', { name: '前往修改 →' }).click()
    await expect(signDialog).toHaveCount(0)
    await expect(page.getByRole('tab', { name: /^诊断/ })).toHaveAttribute('aria-selected', 'true')

    // 切回「病历记录」：keepMounted tabpanel 不得残留 inert，滚轮滚动与按钮交互必须立即可用
    await openWorkspaceTab(page, '病历')
    const recordPanel = page.getByRole('tabpanel', { name: '病历' })
    await expect(recordPanel).toBeVisible()
    await expect(recordPanel).not.toHaveAttribute('inert')
    expect(await recordPanel.evaluate(el => (el as HTMLElement).inert)).toBe(false)

    // 门诊 4 个主业务页签底部的滑块指示线保持恒定宽度且带 transform 平滑过渡动画
    const tabsList = page.locator('[data-doctor-region] .clinmesh-workspace-tabs-list')
    const indicator = tabsList.locator('[data-slot="tabs-indicator"]')
    await expect(indicator).toBeVisible()
    const indicatorMeta = await indicator.evaluate(el => {
      const style = getComputedStyle(el)
      return {
        display: style.display,
        transitionProperty: style.transitionProperty,
        height: Math.round(el.getBoundingClientRect().height),
      }
    })
    expect(indicatorMeta.display).not.toBe('none')
    expect(indicatorMeta.transitionProperty).toContain('transform')
    expect(indicatorMeta.height).toBe(2)

    const measuredCenters: number[] = []
    for (const tabLabel of ['病历', '诊断', '检验', '处方'] as const) {
      await openWorkspaceTab(page, tabLabel)
      const tabEl = tabsList.getByRole('tab', { name: new RegExp(`^${tabLabel}`) })
      await expect.poll(async () => {
        const [labelBox, indBox] = await Promise.all([
          tabEl.locator('[data-tab-label]').boundingBox(),
          indicator.boundingBox(),
        ])
        if (!labelBox || !indBox) return 999
        return Math.abs((indBox.x + indBox.width / 2) - (labelBox.x + labelBox.width / 2))
      }).toBeLessThan(2)
      const indBox = (await indicator.boundingBox())!
      expect(Math.abs(indBox.width - 24)).toBeLessThan(1)
      measuredCenters.push(indBox.x + indBox.width / 2)
    }
    expect(measuredCenters[0]!).toBeLessThan(measuredCenters[1]!)
    expect(measuredCenters[1]!).toBeLessThan(measuredCenters[2]!)
    expect(measuredCenters[2]!).toBeLessThan(measuredCenters[3]!)
    await openWorkspaceTab(page, '病历')

    // 真实鼠标滚轮向下滚动病历记录区
    const recordSection = page.locator('[data-changeset-section="record"]')
    const paper = recordSection.getByRole('article')
    const paperBox = await paper.boundingBox()
    expect(paperBox).not.toBeNull()
    const beforeScrollTop = await recordPanel.evaluate(el => el.scrollTop)
    await page.mouse.move(paperBox!.x + paperBox!.width / 2, paperBox!.y + 120)
    await page.mouse.wheel(0, 480)
    await expect.poll(() => recordPanel.evaluate(el => el.scrollTop)).toBeGreaterThan(beforeScrollTop)

    // 病历记录页内交互控件可正常点击生效
    await recordSection.getByRole('button', { name: '预览', exact: true }).click()
    await expect(paper).toHaveAttribute('data-emr-paper-mode', 'clean')
    await recordSection.getByRole('button', { name: '编辑', exact: true }).click()
    await expect(paper).toHaveAttribute('data-emr-paper-mode', 'edit')

    expect(pageErrors).toEqual([])
  } finally {
    await server.close()
  }
})
