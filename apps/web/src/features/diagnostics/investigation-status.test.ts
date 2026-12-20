import { expect, it } from 'vitest'
import { investigationStatusLabels } from './investigation-status.ts'

it('门诊四类检查对外显示同一套六种状态词，受理前后均为待执行', () => {
  expect(investigationStatusLabels.issued[0]).toBe('待执行')
  expect(investigationStatusLabels.accepted[0]).toBe('待执行')
  expect(investigationStatusLabels['in-progress'][0]).toBe('检查中')
  expect(investigationStatusLabels.reported[0]).toBe('待查看')
  expect(investigationStatusLabels.acknowledged[0]).toBe('已复核')
  expect(investigationStatusLabels['generation-failed'][0]).toBe('未出结果')
  expect(investigationStatusLabels.cancelled[0]).toBe('已取消')
})
