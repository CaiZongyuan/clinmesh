import { LEGACY_PLAYBOOK_SKILL_PROJECTIONS } from '@clinmesh/contracts/platform-skills'

/**
 * Legacy playbook identifiers preserved for 100% backward compatibility with
 * `read_clinical_playbook` and `/api/apps/v1/playbooks`.
 *
 * Single source of truth for playbook prose now lives in `apps/cli/skills/` and is projected
 * at runtime by `infra/platform-skill-loader.ts` via `PlatformSkillRegistry.projectLegacyPlaybooks()`.
 */
export const CLINICAL_PLAYBOOK_IDS: readonly string[] = LEGACY_PLAYBOOK_SKILL_PROJECTIONS.map(
  p => p.playbookId,
)
