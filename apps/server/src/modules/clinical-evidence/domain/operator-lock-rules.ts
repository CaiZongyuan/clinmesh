import { z } from 'zod'
import {
  diseasePackSlugSchema,
  formatOperatorVersionKey,
  isOperatorVersionLockCompatible,
  operatorVersionLockRecordSchema,
  type OperatorVersionLockRecord,
} from '@clinmesh/contracts/disease-pack'

export const OFFICIAL_OPERATOR_LOCK_FILENAME = 'disease-pack-operators.lock.json'

export const officialOperatorLockFileSchema = z.object({
  packs: z.record(diseasePackSlugSchema, z.array(operatorVersionLockRecordSchema)),
  schemaVersion: z.literal(1),
}).strict().superRefine((file, ctx) => {
  for (const [packId, records] of Object.entries(file.packs)) {
    const seen = new Set<string>()
    for (const record of records) {
      const key = formatOperatorVersionKey(record.id, record.version)
      if (seen.has(key)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate operator lock entry '${packId}:${key}'`,
          path: ['packs', packId],
        })
      }
      seen.add(key)
    }
  }
})
export type OfficialOperatorLockFile = z.infer<typeof officialOperatorLockFileSchema>

/** 校验单个专病包声明的算子列表与仓内只追加锁记录的一致性（无任何 Git 依赖）。 */
export function verifyDeclaredOperatorsAgainstLocks(
  packId: string,
  declaredOperators: readonly OperatorVersionLockRecord[],
  operatorLocks: readonly OperatorVersionLockRecord[],
  options?: { readonly requireLockedOperators?: boolean | undefined },
): string[] {
  const problems: string[] = []
  const locksByKey = new Map<string, OperatorVersionLockRecord>()
  for (const record of operatorLocks) {
    const key = formatOperatorVersionKey(record.id, record.version)
    const prev = locksByKey.get(key)
    if (prev !== undefined && !isOperatorVersionLockCompatible(prev, record)) {
      problems.push(`官方算子锁文件存在冲突记录 ${packId}:${key}`)
      continue
    }
    locksByKey.set(key, record)
  }
  for (const candidate of declaredOperators) {
    const key = formatOperatorVersionKey(candidate.id, candidate.version)
    const locked = locksByKey.get(key)
    if (locked !== undefined) {
      if (!isOperatorVersionLockCompatible(locked, candidate)) {
        problems.push(
          `算子 ${key} 实现哈希已变更但未升级版本号（锁定 ${locked.implementationSha256}，当前 ${candidate.implementationSha256}）`,
        )
      }
    } else if (options?.requireLockedOperators === true) {
      problems.push(
        `算子 ${key} 尚未登记到官方算子锁文件（data/manifests/${OFFICIAL_OPERATOR_LOCK_FILENAME}），请运行 pnpm disease-pack:check ${packId} --update-operator-lock 追加登记`,
      )
    }
  }
  return problems
}
