import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import {
  academicApiSourceKindSchema,
  createResearchTopicRequestSchema,
  listEvidenceRecordsResponseSchema,
  listLlmWikiResponseSchema,
  listResearchPapersResponseSchema,
  listResearchTopicsResponseSchema,
  llmWikiPageSchema,
  offlineKnowledgeCandidateDraftSchema,
  researchEvidenceReviewStatusSchema,
  researchPaperSchema,
  researchReadingStatusSchema,
  researchRefreshPolicySchema,
  researchSourceConfigSchema,
  researchSourceKindSchema,
  researchTopicSchema,
  saveResearchPaperRequestSchema,
  syncResearchTopicResponseSchema,
  unifiedResearchSearchResultSchema,
} from '@clinmesh/contracts/research'
import { Command, Option } from 'commander'
import { z } from 'zod'

type SuccessWriter = (data: unknown, metadata?: Record<string, unknown>) => void

export interface ResearchCommandBridge {
  readonly humanQuery: <Schema extends z.ZodType>(
    profileName: string,
    operationId: string,
    path: string,
    schema: Schema,
  ) => Promise<z.infer<Schema>>
  readonly humanMutation: <Schema extends z.ZodType>(
    profileName: string,
    operationId: string,
    path: string,
    body: unknown,
    schema: Schema,
  ) => Promise<z.infer<Schema>>
  readonly humanDelete: <Schema extends z.ZodType>(
    profileName: string,
    operationId: string,
    path: string,
    schema: Schema,
  ) => Promise<z.infer<Schema>>
  readonly readStructuredInput?: (source: string) => Promise<unknown>
  readonly readStdin?: () => Promise<string>
  readonly writeSuccess: SuccessWriter
  readonly cwd?: string
}

const MAX_STRUCTURED_INPUT_BYTES = 1_048_576

const saveResearchPaperResponseSchema = z.object({
  paper: researchPaperSchema,
  action: z.enum(['inserted', 'updated', 'deduplicated']),
}).strict()

const deleteResearchTopicResponseSchema = z.object({
  deleted: z.literal(true),
  topicId: z.string().min(1),
}).strict()

const wikiSlugSchema = z.string().trim().min(1).max(128).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
const safeIdSchema = z.string().trim().min(1).max(128)

function actionCommand(args: unknown[], name: string): Command {
  const command = args.at(-1)
  if (!(command instanceof Command)) {
    throw new Error(`Missing ${name} command context`)
  }
  return command
}

function collectRepeatable(value: string, previous: string[] = []): string[] {
  return [...previous, value]
}

function buildQueryPath(basePath: string, params: Record<string, string | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value.length > 0) {
      search.set(key, value)
    }
  }
  const query = search.toString()
  return query.length > 0 ? `${basePath}?${query}` : basePath
}

function parseCsvSources(raw: string | undefined): readonly z.infer<typeof academicApiSourceKindSchema>[] | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined
  const items = raw
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
  return z.array(academicApiSourceKindSchema).min(1).max(10).parse(items)
}

async function defaultReadStdin(): Promise<string> {
  let content = ''
  let bytes = 0
  for await (const chunk of process.stdin) {
    const text = String(chunk)
    bytes += Buffer.byteLength(text, 'utf8')
    if (bytes > MAX_STRUCTURED_INPUT_BYTES) {
      throw new Error('--input exceeds the 1 MiB limit')
    }
    content += text
  }
  return content
}

async function readResearchStructuredInput(
  source: string,
  bridge: ResearchCommandBridge,
): Promise<unknown> {
  if (bridge.readStructuredInput !== undefined) {
    return bridge.readStructuredInput(source)
  }

  let content: string
  if (source === '-') {
    content = await (bridge.readStdin ?? defaultReadStdin)()
  } else {
    if (!source.startsWith('@')) {
      throw new Error('--input must be @<workspace-path> or -')
    }
    const cwd = bridge.cwd ?? process.cwd()
    const targetPath = resolve(cwd, source.slice(1))
    const rel = relative(cwd, targetPath)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error('--input path must resolve to a file inside the current workspace')
    }
    const [realCwd, realTarget] = await Promise.all([realpath(cwd), realpath(targetPath)])
    const realRel = relative(realCwd, realTarget)
    if (realRel === '' || realRel.startsWith('..') || isAbsolute(realRel)) {
      throw new Error('--input path must resolve to a file inside the current workspace')
    }
    const info = await stat(realTarget)
    if (!info.isFile()) {
      throw new Error('--input must resolve to a regular file')
    }
    if (info.size > MAX_STRUCTURED_INPUT_BYTES) {
      throw new Error('--input exceeds the 1 MiB limit')
    }
    content = await readFile(realTarget, 'utf8')
  }

  if (Buffer.byteLength(content, 'utf8') > MAX_STRUCTURED_INPUT_BYTES) {
    throw new Error('--input exceeds the 1 MiB limit')
  }
  const parsed: unknown = JSON.parse(content)
  return parsed
}

/**
 * Registers the `clinmesh research` subcommand group on the root Commander program:
 * - `clinmesh research literature search|list|save`
 * - `clinmesh research topic list|create|sync|delete`
 * - `clinmesh research evidence list|export-draft`
 * - `clinmesh research wiki list|get`
 * - `clinmesh research sources get`
 */
export function registerResearchCommands(
  program: Command,
  deps: ResearchCommandBridge,
): void {
  const researchCmd = program
    .command('research')
    .description('Search academic literature & offline guidelines, manage research topics, PICO evidence, and LLM Wiki')

  // ── clinmesh research literature ───────────────────────────────────────────

  const literatureCmd = researchCmd
    .command('literature')
    .description('Search external academic APIs + offline guidelines and manage saved workspace papers')

  literatureCmd
    .command('search')
    .description('Run unified search across academic APIs, saved paper library, and offline clinical guidelines')
    .argument('[query]', 'Search query string')
    .option('--profile <name>', 'Human authentication profile', 'default')
    .option('--query <q>', 'Search query string (alternative to positional argument)')
    .option('--sources <csv>', 'Comma-separated academic API sources (pubmed,europe-pmc,openalex,clinicaltrials,preprints,zotero-local)')
    .option('--no-external', 'Skip external academic API connectors')
    .option('--no-saved', 'Skip workspace saved paper library')
    .option('--no-guidelines', 'Skip offline clinical guideline corpus')
    .option('--population <population>', 'Guideline population filter (adult|pediatric|all-only)')
    .option('--limit <n>', 'Maximum results per source (1..100)')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'research literature search')
      const positionalQuery = typeof args[0] === 'string' ? args[0] : undefined
      const rawOpts = invoked.opts()
      const opts = z.object({
        profile: z.string().min(1),
        query: z.string().max(512).optional(),
        sources: z.string().optional(),
        external: z.boolean().optional(),
        saved: z.boolean().optional(),
        guidelines: z.boolean().optional(),
        population: z.enum(['adult', 'pediatric', 'all-only']).optional(),
        limit: z.coerce.number().int().min(1).max(100).optional(),
      }).parse(rawOpts)

      const q = z.string().trim().min(1).max(512).parse(opts.query ?? positionalQuery ?? '')
      const parsedSources = parseCsvSources(opts.sources)
      const path = buildQueryPath('/api/research/v1/search', {
        q,
        sources: parsedSources ? parsedSources.join(',') : undefined,
        includeExternal: opts.external === false ? 'false' : undefined,
        includeSaved: opts.saved === false ? 'false' : undefined,
        includeGuidelines: opts.guidelines === false ? 'false' : undefined,
        population: opts.population,
        limit: opts.limit !== undefined ? String(opts.limit) : undefined,
      })

      const result = await deps.humanQuery(
        opts.profile,
        'research.literature.search',
        path,
        unifiedResearchSearchResultSchema,
      )
      deps.writeSuccess(result)
    })

  literatureCmd
    .command('list')
    .description('List papers saved in the workspace research library')
    .option('--profile <name>', 'Human authentication profile', 'default')
    .option('--topic-id <id>', 'Filter by research topic ID')
    .option('--status <status>', 'Filter by reading status (unread|starred|read|ignored)')
    .option('--query <q>', 'Filter by title/abstract/journal/identifier substring')
    .option('--limit <n>', 'Maximum papers to return (1..100)')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'research literature list')
      const opts = z.object({
        profile: z.string().min(1),
        topicId: safeIdSchema.optional(),
        status: researchReadingStatusSchema.optional(),
        query: z.string().max(512).optional(),
        limit: z.coerce.number().int().min(1).max(100).optional(),
      }).parse(invoked.opts())

      const path = buildQueryPath('/api/research/v1/papers', {
        topicId: opts.topicId,
        readingStatus: opts.status,
        q: opts.query,
        limit: opts.limit !== undefined ? String(opts.limit) : undefined,
      })
      const result = await deps.humanQuery(
        opts.profile,
        'research.literature.list',
        path,
        listResearchPapersResponseSchema,
      )
      deps.writeSuccess(result)
    })

  literatureCmd
    .command('save')
    .description('Save a paper into the deduplicated workspace library (from --input JSON or inline flags)')
    .option('--profile <name>', 'Human authentication profile', 'default')
    .option('--input <source>', 'SaveResearchPaperRequest JSON source (@<file> or -)')
    .option('--title <title>', 'Paper title (when not using --input)')
    .option('--source-kind <kind>', 'Source kind (pubmed|europe-pmc|openalex|clinicaltrials|preprints|zotero-local|web-firecrawl|manual)', 'manual')
    .option('--doi <doi>', 'DOI identifier')
    .option('--pmid <pmid>', 'PubMed ID')
    .option('--pmcid <pmcid>', 'PMC ID')
    .option('--arxiv-id <id>', 'arXiv ID')
    .option('--nct-id <id>', 'ClinicalTrials.gov NCT ID')
    .option('--url <url>', 'Paper URL')
    .option('--abstract <text>', 'Paper abstract', '')
    .option('--journal <name>', 'Journal or venue name')
    .option('--published-date <date>', 'Publication date')
    .option('--topic-id <id>', 'Optional topic ID to link')
    .option('--status <status>', 'Initial reading status (unread|starred|read|ignored)')
    .option('--notes <text>', 'Initial feedback notes')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'research literature save')
      const opts = z.object({
        profile: z.string().min(1),
        input: z.string().min(1).optional(),
        title: z.string().trim().min(1).max(1_000).optional(),
        sourceKind: researchSourceKindSchema.optional(),
        doi: z.string().trim().min(1).max(256).optional(),
        pmid: z.string().trim().min(1).max(256).optional(),
        pmcid: z.string().trim().min(1).max(256).optional(),
        arxivId: z.string().trim().min(1).max(256).optional(),
        nctId: z.string().trim().min(1).max(256).optional(),
        url: z.string().trim().url().optional(),
        abstract: z.string().max(32_000).optional(),
        journal: z.string().trim().min(1).max(256).optional(),
        publishedDate: z.string().trim().max(64).optional(),
        topicId: safeIdSchema.optional(),
        status: researchReadingStatusSchema.optional(),
        notes: z.string().trim().max(2_000).optional(),
      }).parse(invoked.opts())

      const body = opts.input !== undefined
        ? saveResearchPaperRequestSchema.parse(await readResearchStructuredInput(opts.input, deps))
        : saveResearchPaperRequestSchema.parse({
            ...(opts.topicId ? { topicId: opts.topicId } : {}),
            ...(opts.status ? { readingStatus: opts.status } : {}),
            ...(opts.notes ? { feedbackNotes: opts.notes } : {}),
            paper: {
              pmid: opts.pmid ?? null,
              doi: opts.doi ?? null,
              pmcid: opts.pmcid ?? null,
              arxivId: opts.arxivId ?? null,
              nctId: opts.nctId ?? null,
              sourceKind: opts.sourceKind ?? 'manual',
              title: z.string().trim().min(1).max(1_000).parse(opts.title),
              abstract: opts.abstract ?? '',
              authors: [],
              journal: opts.journal ?? null,
              publishedDate: opts.publishedDate ?? null,
              url: opts.url ?? null,
              versionLabel: null,
              isPreprint: opts.sourceKind === 'preprints',
              retractionStatus: 'active',
              citationCount: null,
              fullTextLicense: null,
              fullTextAvailable: false,
              fullTextSections: [],
            },
          })

      const result = await deps.humanMutation(
        opts.profile,
        'research.literature.save',
        '/api/research/v1/papers',
        body,
        saveResearchPaperResponseSchema,
      )
      deps.writeSuccess(result)
    })

  // ── clinmesh research topic ────────────────────────────────────────────────

  const topicCmd = researchCmd
    .command('topic')
    .description('Manage specialty research topics and trigger multi-source incremental sync')

  topicCmd
    .command('list')
    .description('List workspace research topics')
    .option('--profile <name>', 'Human authentication profile', 'default')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'research topic list')
      const opts = z.object({ profile: z.string().min(1) }).parse(invoked.opts())
      const result = await deps.humanQuery(
        opts.profile,
        'research.topic.list',
        '/api/research/v1/topics',
        listResearchTopicsResponseSchema,
      )
      deps.writeSuccess(result)
    })

  topicCmd
    .command('create')
    .description('Create a specialty research topic (from inline flags or --input JSON)')
    .option('--profile <name>', 'Human authentication profile', 'default')
    .option('--input <source>', 'CreateResearchTopicRequest JSON source (@<file> or -)')
    .option('--title <title>', 'Topic title')
    .option('--description <text>', 'Topic description', '')
    .addOption(
      new Option('--query <q>', 'Search query (repeatable)')
        .argParser(collectRepeatable)
        .default([]),
    )
    .addOption(
      new Option('--mesh <term>', 'MeSH term (repeatable)')
        .argParser(collectRepeatable)
        .default([]),
    )
    .addOption(
      new Option('--journal <name>', 'Preferred journal (repeatable)')
        .argParser(collectRepeatable)
        .default([]),
    )
    .option('--sources <csv>', 'Comma-separated enabled sources')
    .option('--refresh-policy <policy>', 'Refresh policy (manual|daily|weekly)', 'manual')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'research topic create')
      const opts = z.object({
        profile: z.string().min(1),
        input: z.string().min(1).optional(),
        title: z.string().trim().min(1).max(256).optional(),
        description: z.string().trim().max(2_000).optional(),
        query: z.array(z.string()).default([]),
        mesh: z.array(z.string()).default([]),
        journal: z.array(z.string()).default([]),
        sources: z.string().optional(),
        refreshPolicy: researchRefreshPolicySchema.default('manual'),
      }).parse(invoked.opts())

      const parsedSources = parseCsvSources(opts.sources)
      const body = opts.input !== undefined
        ? createResearchTopicRequestSchema.parse(await readResearchStructuredInput(opts.input, deps))
        : createResearchTopicRequestSchema.parse({
            title: z.string().trim().min(1).max(256).parse(opts.title),
            description: opts.description ?? '',
            queries: opts.query,
            meshTerms: opts.mesh,
            preferredJournals: opts.journal,
            relatedDatasetIds: [],
            ...(parsedSources ? { enabledSources: [...parsedSources] } : {}),
            refreshPolicy: opts.refreshPolicy,
          })

      const result = await deps.humanMutation(
        opts.profile,
        'research.topic.create',
        '/api/research/v1/topics',
        body,
        researchTopicSchema,
      )
      deps.writeSuccess(result)
    })

  topicCmd
    .command('sync')
    .description('Run one-click deduplicated multi-source sync for a research topic')
    .argument('<topicId>', 'Research topic ID')
    .option('--profile <name>', 'Human authentication profile', 'default')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'research topic sync')
      const topicId = safeIdSchema.parse(args[0])
      const opts = z.object({ profile: z.string().min(1) }).parse(invoked.opts())
      const result = await deps.humanMutation(
        opts.profile,
        'research.topic.sync',
        `/api/research/v1/topics/${encodeURIComponent(topicId)}/sync`,
        {},
        syncResearchTopicResponseSchema,
      )
      deps.writeSuccess(result)
    })

  topicCmd
    .command('delete')
    .description('Soft-delete a research topic')
    .argument('<topicId>', 'Research topic ID')
    .option('--profile <name>', 'Human authentication profile', 'default')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'research topic delete')
      const topicId = safeIdSchema.parse(args[0])
      const opts = z.object({ profile: z.string().min(1) }).parse(invoked.opts())
      const result = await deps.humanDelete(
        opts.profile,
        'research.topic.delete',
        `/api/research/v1/topics/${encodeURIComponent(topicId)}`,
        deleteResearchTopicResponseSchema,
      )
      deps.writeSuccess(result)
    })

  // ── clinmesh research evidence ─────────────────────────────────────────────

  const evidenceCmd = researchCmd
    .command('evidence')
    .description('List PICO Evidence Records and export read-only offline Knowledge Pipeline candidate drafts')

  evidenceCmd
    .command('list')
    .description('List workspace PICO Evidence Records (isolated by Clinical Knowledge Firewall)')
    .option('--profile <name>', 'Human authentication profile', 'default')
    .option('--paper-id <id>', 'Filter by linked paper ID')
    .option('--review-status <status>', 'Filter by review status (draft|reviewed|rejected)')
    .option('--query <q>', 'Filter by claim/PICO/locator substring')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'research evidence list')
      const opts = z.object({
        profile: z.string().min(1),
        paperId: safeIdSchema.optional(),
        reviewStatus: researchEvidenceReviewStatusSchema.optional(),
        query: z.string().max(512).optional(),
      }).parse(invoked.opts())

      const path = buildQueryPath('/api/research/v1/evidence', {
        paperId: opts.paperId,
        reviewStatus: opts.reviewStatus,
        q: opts.query,
      })
      const result = await deps.humanQuery(
        opts.profile,
        'research.evidence.list',
        path,
        listEvidenceRecordsResponseSchema,
      )
      deps.writeSuccess(result)
    })

  evidenceCmd
    .command('export-draft')
    .description('Export a read-only offline Knowledge Pipeline candidate draft JSON for clinician sign-off')
    .argument('<evidenceId>', 'Evidence Record ID')
    .option('--profile <name>', 'Human authentication profile', 'default')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'research evidence export-draft')
      const evidenceId = safeIdSchema.parse(args[0])
      const opts = z.object({ profile: z.string().min(1) }).parse(invoked.opts())
      const result = await deps.humanQuery(
        opts.profile,
        'research.evidence.export-draft',
        `/api/research/v1/evidence/${encodeURIComponent(evidenceId)}/offline-candidate-draft`,
        offlineKnowledgeCandidateDraftSchema,
      )
      deps.writeSuccess(result)
    })

  // ── clinmesh research wiki ─────────────────────────────────────────────────

  const wikiCmd = researchCmd
    .command('wiki')
    .description('List, search, and read exploratory research LLM Wiki pages')

  wikiCmd
    .command('list')
    .description('List or search workspace LLM Wiki pages')
    .option('--profile <name>', 'Human authentication profile', 'default')
    .option('--query <q>', 'Optional bilingual ranked search query')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'research wiki list')
      const opts = z.object({
        profile: z.string().min(1),
        query: z.string().max(512).optional(),
      }).parse(invoked.opts())
      const path = buildQueryPath('/api/research/v1/wiki', { q: opts.query })
      const result = await deps.humanQuery(
        opts.profile,
        'research.wiki.list',
        path,
        listLlmWikiResponseSchema,
      )
      deps.writeSuccess(result)
    })

  wikiCmd
    .command('get')
    .description('Get a single LLM Wiki page by slug')
    .argument('<slug>', 'LLM Wiki page slug')
    .option('--profile <name>', 'Human authentication profile', 'default')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'research wiki get')
      const slug = wikiSlugSchema.parse(args[0])
      const opts = z.object({ profile: z.string().min(1) }).parse(invoked.opts())
      const result = await deps.humanQuery(
        opts.profile,
        'research.wiki.get',
        `/api/research/v1/wiki/${encodeURIComponent(slug)}`,
        llmWikiPageSchema,
      )
      deps.writeSuccess(result)
    })

  // ── clinmesh research sources ──────────────────────────────────────────────

  const sourcesCmd = researchCmd
    .command('sources')
    .description('Inspect redacted workspace research connector configuration')

  sourcesCmd
    .command('get')
    .description('Get redacted research connector configuration (API keys are never returned)')
    .option('--profile <name>', 'Human authentication profile', 'default')
    .action(async (...args: unknown[]) => {
      const invoked = actionCommand(args, 'research sources get')
      const opts = z.object({ profile: z.string().min(1) }).parse(invoked.opts())
      const result = await deps.humanQuery(
        opts.profile,
        'research.sources.get',
        '/api/research/v1/sources/config',
        researchSourceConfigSchema,
      )
      deps.writeSuccess(result)
    })
}
