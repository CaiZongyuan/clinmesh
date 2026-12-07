import type {
  ApplicationsComputeReadBridge,
  ApplicationsResearchReadBridge,
  ApplicationsRetrievalReadBridge,
} from '../modules/applications/ports.ts'
import type { ComputePort } from '../modules/compute/ports.ts'
import type { ResearchPort } from '../modules/research/ports.ts'
import type { RetrievalPort } from '../modules/retrieval/ports.ts'

export function createApplicationsResearchReadBridge(port: ResearchPort): ApplicationsResearchReadBridge {
  return {
    listProjects: actor => port.listProjects(actor),
    getProjectDetail: (actor, projectId) => port.getProjectDetail(actor, projectId),
    getExperimentBundle: (actor, experimentId) => port.getExperimentBundle(actor, experimentId),
    listEvidence: (actor, filter) => port.listEvidence(actor, filter),
    listWikiPages: (actor, query) => port.listWikiPages(actor, query),
    getWikiPage: (actor, slug) => port.getWikiPage(actor, slug),
    ...(port.radar === undefined
      ? {}
      : {
          listRadarFeed: (actor, options) => port.radar!.listActorFeed(actor, options),
          listRadarDigests: actor => port.radar!.listDigests(actor),
        }),
  }
}

export function createApplicationsRetrievalReadBridge(port: RetrievalPort): ApplicationsRetrievalReadBridge {
  return {
    search: (actor, input) => port.search(actor, input as never),
    getItemSection: (actor, itemId, locator) => port.getItemSection(actor, itemId, locator),
  }
}

export function createApplicationsComputeReadBridge(port: ComputePort): ApplicationsComputeReadBridge {
  return {
    listJobs: (actor, query) => port.listJobs(actor, query as never),
    getJob: (actor, jobId) => port.getJob(actor, jobId),
    getJobLogs: (actor, jobId, options) => port.getJobLogs(
      actor,
      jobId,
      options === undefined
        ? undefined
        : {
            ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
            ...(options.limit !== undefined ? { limit: options.limit } : {}),
            ...(options.stream !== undefined ? { stream: options.stream } : {}),
          },
    ),
  }
}
