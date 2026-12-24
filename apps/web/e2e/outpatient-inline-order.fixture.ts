import { expect, type Locator, type Page } from '@playwright/test'
import { investigationCategoryTab, investigationLaboratoryPanel } from './workspace-tabs.fixture.ts'

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function waitForChangesetEdit<T>(page: Page, action: () => Promise<T>): Promise<T> {
  const responsePromise = page.waitForResponse(
    response => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/his/v1/clinical-changesets/actions/edit',
  )
  const result = await action()
  const response = await responsePromise
  expect(response.status(), await response.text()).toBe(200)
  return result
}

async function selectFromInlineCombobox(
  page: Page,
  combobox: Locator,
  listboxName: string,
  options: {
    readonly query?: string
    readonly optionMatcher: RegExp
    readonly waitForEdit?: boolean
  },
): Promise<void> {
  await combobox.click()
  if (options.query !== undefined) {
    await combobox.fill(options.query)
  }
  const listbox = page.getByRole('listbox', { name: listboxName, exact: true })
  await expect(listbox).toBeVisible()
  const option = listbox.getByRole('option', { name: options.optionMatcher }).first()
  await expect(option).toBeVisible()
  if (options.waitForEdit === false) {
    await option.click()
    return
  }
  await waitForChangesetEdit(page, () => option.click())
}

export async function addInlineDiagnosis(
  page: Page,
  options: {
    readonly query?: string
    readonly name: string
    readonly code?: string
    readonly status?: '疑似/待查' | '初步诊断' | '确诊' | '已排除'
    readonly note?: string
  },
): Promise<void> {
  const combobox = page.getByRole('combobox', { name: '添加诊断', exact: true })
  await expect(combobox).toBeVisible()
  const matcher = options.code
    ? new RegExp(`${escapeRegex(options.name)}.*${escapeRegex(options.code)}`)
    : new RegExp(escapeRegex(options.name))
  await selectFromInlineCombobox(page, combobox, '添加诊断', {
    ...(options.query !== undefined ? { query: options.query } : { query: options.name }),
    optionMatcher: matcher,
  })
  const pending = page.getByRole('region', { name: '待签批诊断清单', exact: true })
  await expect(pending).toContainText(options.name)
  if (options.status !== undefined && options.status !== '初步诊断') {
    await setInlineDiagnosisStatus(page, options.name, options.status)
  }
  if (options.note !== undefined) {
    await setInlineDiagnosisNote(page, options.name, options.note)
  }
}

export async function setInlineDiagnosisStatus(
  page: Page,
  diagnosisName: string,
  status: '疑似/待查' | '初步诊断' | '确诊' | '已排除',
): Promise<void> {
  const trigger = page.getByRole('button', { name: `诊断状态 ${diagnosisName}`, exact: true })
  await expect(trigger).toBeVisible()
  const popover = page.getByRole('dialog', { name: '切换诊断状态', exact: true })
  if (!(await popover.isVisible())) {
    await trigger.click()
  }
  await expect(popover).toBeVisible()
  const target = popover.getByRole('button', { name: status, exact: true })
  if (await target.getAttribute('aria-pressed') === 'true') {
    await page.keyboard.press('Escape')
    await expect(popover).toHaveCount(0)
    return
  }
  await waitForChangesetEdit(page, () => target.click())
  await expect(popover).toHaveCount(0)
}

export async function setInlineDiagnosisNote(
  page: Page,
  diagnosisName: string,
  note: string,
): Promise<void> {
  const input = page.getByRole('textbox', { name: `诊断备注 ${diagnosisName}`, exact: true })
  await expect(input).toBeVisible()
  const current = await input.inputValue()
  if (current.trim() === note.trim()) return
  await input.fill(note)
  await waitForChangesetEdit(page, () => input.press('Enter'))
}

export async function toggleInlineDiagnosisEvidence(
  page: Page,
  diagnosisName: string,
  evidenceMatcher: RegExp | string,
): Promise<void> {
  const trigger = page.getByRole('button', { name: `关联诊断依据 ${diagnosisName}`, exact: true })
  await expect(trigger).toBeVisible()
  await trigger.click()
  const popover = page.getByRole('dialog', { name: '勾选诊断依据', exact: true })
  await expect(popover).toBeVisible()
  await waitForChangesetEdit(page, () => popover.getByRole('button', { name: evidenceMatcher }).first().click())
  await page.keyboard.press('Escape')
  await expect(popover).toHaveCount(0)
}

export async function addInlineLaboratory(
  page: Page,
  options: {
    readonly query: string
    readonly name: string
    readonly code?: string
    readonly ensureLabTab?: boolean
  },
): Promise<void> {
  if (options.ensureLabTab !== false) {
    await investigationCategoryTab(page).click()
  }
  const laboratory = investigationLaboratoryPanel(page)
  const combobox = laboratory.getByRole('combobox', { name: '搜索并添加检验项目', exact: true })
  await expect(combobox).toBeVisible()
  const matcher = options.code
    ? new RegExp(`${escapeRegex(options.name)}.*${escapeRegex(options.code)}`)
    : new RegExp(escapeRegex(options.name))
  await selectFromInlineCombobox(page, combobox, '搜索并添加检验项目', {
    query: options.query,
    optionMatcher: matcher,
  })
}

export async function addInlineExamination(
  page: Page,
  options: {
    readonly name: string
    readonly query?: string
    readonly indication?: string
  },
): Promise<void> {
  const combobox = page.getByRole('combobox', { name: '搜索并添加功能检查', exact: true })
  await expect(combobox).toBeVisible()
  await selectFromInlineCombobox(page, combobox, '搜索并添加功能检查', {
    query: options.query ?? options.name,
    optionMatcher: new RegExp(escapeRegex(options.name)),
  })
  if (options.indication !== undefined) {
    await setInlineInvestigationIndication(page, options.name, options.indication)
  }
}

export async function addInlineImaging(
  page: Page,
  options: {
    readonly name: string
    readonly query?: string
    readonly indication?: string
  },
): Promise<void> {
  const combobox = page.getByRole('combobox', { name: '搜索并添加放射检查', exact: true })
  await expect(combobox).toBeVisible()
  await selectFromInlineCombobox(page, combobox, '搜索并添加放射检查', {
    query: options.query ?? options.name,
    optionMatcher: new RegExp(escapeRegex(options.name)),
  })
  if (options.indication !== undefined) {
    await setInlineInvestigationIndication(page, options.name, options.indication)
  }
}

export async function setInlineInvestigationIndication(
  page: Page,
  itemName: string,
  indication: string,
): Promise<void> {
  const input = page.getByRole('textbox', { name: `${itemName} 检查指征`, exact: true })
  await expect(input).toBeVisible()
  const current = await input.inputValue()
  if (current.trim() === indication.trim()) return
  await input.fill(indication)
  await waitForChangesetEdit(page, () => input.press('Enter'))
}

export async function addInlineMedication(
  page: Page,
  options: {
    readonly name: string
    readonly query?: string
    readonly optionMatcher?: RegExp
    readonly source?: 'local' | 'reference'
  },
): Promise<void> {
  if (options.source !== undefined) {
    await page.getByRole('button', {
      name: options.source === 'reference' ? '国家参考目录' : '本院药房',
      exact: true,
    }).click()
  }
  const combobox = page.getByRole('combobox', { name: '搜索并添加药品', exact: true })
  await expect(combobox).toBeVisible()
  await selectFromInlineCombobox(page, combobox, '搜索并添加药品', {
    query: options.query ?? options.name,
    optionMatcher: options.optionMatcher ?? new RegExp(escapeRegex(options.name)),
  })
}

export async function setInlineMedicationDose(
  page: Page,
  medicationName: string,
  dose: string,
  options?: { readonly waitForEdit?: boolean },
): Promise<void> {
  const trigger = page.getByRole('button', { name: `${medicationName} 单次剂量`, exact: true })
  await expect(trigger).toBeVisible()
  if ((await trigger.textContent())?.trim() === dose.trim()) return
  await trigger.click()
  const popover = page.getByRole('dialog', { name: '单次剂量', exact: true })
  await expect(popover).toBeVisible()
  const preset = popover.getByRole('button', { name: dose, exact: true })
  const run = async () => {
    if (await preset.count() > 0) {
      await preset.click()
    } else {
      await popover.getByLabel(`${medicationName} 自定义剂量`, { exact: true }).fill(dose)
      await popover.getByRole('button', { name: '应用', exact: true }).click()
    }
  }
  if (options?.waitForEdit === false) {
    await run()
    return
  }
  await waitForChangesetEdit(page, run)
  await expect(popover).toHaveCount(0)
}

export async function setInlineMedicationFrequency(
  page: Page,
  medicationName: string,
  matcher: RegExp | string,
): Promise<void> {
  const trigger = page.getByRole('button', { name: `${medicationName} 频次`, exact: true })
  await expect(trigger).toBeVisible()
  const current = (await trigger.textContent())?.trim() ?? ''
  if (typeof matcher === 'string' ? current.includes(matcher) : matcher.test(current)) return
  await trigger.click()
  const popover = page.getByRole('dialog', { name: '给药频次', exact: true })
  await expect(popover).toBeVisible()
  const preset = popover.getByRole('button', { name: matcher }).first()
  await waitForChangesetEdit(page, async () => {
    if (await preset.count() > 0) {
      await preset.click()
    } else if (typeof matcher === 'string') {
      await popover.getByLabel(`${medicationName} 自定义频次`, { exact: true }).fill(matcher)
      await popover.getByRole('button', { name: '应用', exact: true }).click()
    }
  })
  await expect(popover).toHaveCount(0)
}

export async function setInlineMedicationCourseDays(
  page: Page,
  medicationName: string,
  days: number,
): Promise<void> {
  const trigger = page.getByRole('button', { name: `${medicationName} 疗程`, exact: true })
  await expect(trigger).toBeVisible()
  const current = (await trigger.textContent())?.trim() ?? ''
  if (new RegExp(`^${days}\\s*天$`).test(current)) return
  await trigger.click()
  const popover = page.getByRole('dialog', { name: '疗程（天）', exact: true })
  await expect(popover).toBeVisible()
  const preset = popover.getByRole('button', { name: new RegExp(`^${days}\\s*天$`) }).first()
  await waitForChangesetEdit(page, async () => {
    if (await preset.count() > 0) {
      await preset.click()
    } else {
      await popover.getByLabel(`${medicationName} 自定义疗程`, { exact: true }).fill(String(days))
      await popover.getByRole('button', { name: '应用', exact: true }).click()
    }
  })
  await expect(popover).toHaveCount(0)
}

export async function setInlineMedicationQuantity(
  page: Page,
  medicationName: string,
  quantity: number,
  options?: { readonly waitForEdit?: boolean },
): Promise<void> {
  const input = page.getByLabel(`${medicationName} 数量`, { exact: true })
  await expect(input).toBeVisible()
  if ((await input.inputValue()).trim() === String(quantity)) return
  await input.fill(String(quantity))
  if (options?.waitForEdit === false) {
    await input.press('Enter')
    return
  }
  await waitForChangesetEdit(page, () => input.press('Enter'))
}
