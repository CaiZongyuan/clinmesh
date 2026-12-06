import { execFile } from 'node:child_process'
import { basename, resolve } from 'node:path'
import {
  COMPUTE_JOB_SCHEMA_VERSION,
  computeJobSpecSchema,
  type ComputeJobSpec,
  type SubmitComputeJobResponse,
} from '@clinmesh/contracts/compute-job'
import {
  assetOriginSchema,
  dataClassificationSchema,
  deidentificationAttestationSchema,
  safeRelativePosixPathSchema,
  type AssetOrigin,
  type AssetVersionRef,
  type DataClassification,
  type DataNature,
  type DeidentificationAttestation,
} from '@clinmesh/contracts/data-foundation'
import { dataNatureSchema } from '@clinmesh/contracts/data-policy'
import {
  ComputeError,
  hasControlCharacters,
  validateUvBinary,
} from '../domain/compute-provider.ts'
import { resolveContainedPath } from '../infra/output-verifier.ts'
import type { ComputeActorContext, ComputePort, SubmitComputeJobOptions } from '../ports.ts'

export const DOCLING_PARSER_INLINE_SCRIPT = `
import hashlib
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

def resolve_source_pdf(params: dict) -> Path | None:
    inputs_file = os.environ.get("CLINMESH_INPUTS_FILE")
    if inputs_file and Path(inputs_file).exists():
        inputs_payload = json.loads(Path(inputs_file).read_text(encoding="utf-8"))
        staged = inputs_payload.get("inputs", [])
        if isinstance(staged, list) and len(staged) > 0:
            first = staged[0]
            if isinstance(first, dict) and isinstance(first.get("path"), str):
                return Path(first["path"])
    raw_pdf = params.get("pdfPath")
    if isinstance(raw_pdf, str) and len(raw_pdf.strip()) > 0:
        return Path(raw_pdf)
    return None

def main() -> int:
    params_path = Path(os.environ["CLINMESH_PARAMS_FILE"])
    output_dir = Path(os.environ["CLINMESH_OUTPUT_DIR"])
    output_dir.mkdir(parents=True, exist_ok=True)
    params = json.loads(params_path.read_text(encoding="utf-8"))

    pdf_path = resolve_source_pdf(params)
    if pdf_path is None or not pdf_path.exists():
        print(f"PDF file not found: {pdf_path}", file=sys.stderr)
        return 2

    rel_out = str(params.get("outputRelPath", "parsed-document.json"))
    output_root = output_dir.resolve()
    out_file = (output_dir / rel_out).resolve()
    if not out_file.is_relative_to(output_root) or out_file == output_root:
        print(f"OUTPUT_PATH_ESCAPE: outputRelPath {rel_out!r} escapes output directory", file=sys.stderr)
        return 2

    try:
        from docling.document_converter import DocumentConverter
    except ImportError as exc:
        print(
            "DOCLING_NOT_INSTALLED: IBM Docling (MIT) is not installed in the active uv environment. "
            "Run with 'uv run --with docling' or add 'docling' to your locked pyproject.toml.",
            file=sys.stderr,
        )
        print(str(exc), file=sys.stderr)
        return 3

    converter = DocumentConverter()
    conversion = converter.convert(str(pdf_path))
    doc = conversion.document

    sections = []
    for idx, text_item in enumerate(getattr(doc, "texts", [])):
        sections.append({
            "index": idx,
            "label": str(getattr(text_item, "label", "paragraph")),
            "text": str(getattr(text_item, "text", "")),
        })

    tables = []
    for idx, table_item in enumerate(getattr(doc, "tables", [])):
        rows = []
        if hasattr(table_item, "export_to_dataframe"):
            df = table_item.export_to_dataframe()
            rows = df.to_dict(orient="records")
        tables.append({
            "index": idx,
            "rowCount": len(rows),
            "rows": rows,
        })

    markdown = doc.export_to_markdown() if hasattr(doc, "export_to_markdown") else ""
    parsed_payload = {
        "schemaVersion": "clinmesh.docling-parsed.v1",
        "sourceFilename": pdf_path.name,
        "sectionCount": len(sections),
        "tableCount": len(tables),
        "sections": sections,
        "tables": tables,
        "markdown": markdown,
        "parsedAt": datetime.now(timezone.utc).isoformat(),
    }

    out_file.parent.mkdir(parents=True, exist_ok=True)
    encoded = (json.dumps(parsed_payload, ensure_ascii=False, indent=2) + "\\n").encode("utf-8")
    out_file.write_bytes(encoded)
    sha256 = hashlib.sha256(encoded).hexdigest()
    now_iso = datetime.now(timezone.utc).isoformat()
    asset_id = params.get("outputAssetId", "docling-parsed-pdf")
    asset_version = params.get("outputAssetVersion", "1.0.0")
    classification = params.get("classification", "synthetic")
    origin = params.get("origin", "authored-synthetic")
    nature = params.get("nature", "simulated")
    deidentification = params.get("deidentification")

    asset_manifest = {
        "schemaVersion": "clinmesh.asset.v1",
        "id": asset_id,
        "version": asset_version,
        "category": "evidence",
        "packKind": "dataset-package",
        "title": params.get("title", f"Docling parsed PDF: {pdf_path.name}"),
        "classification": classification,
        "origin": origin,
        "nature": nature,
        "source": {
            "publisher": "IBM Docling (MIT) via ClinMesh Compute",
            "sourceId": pdf_path.name,
            "retrievedAt": now_iso,
        },
        "license": {
            "id": "MIT",
            "redistribution": classification != "controlled-deidentified",
        },
        "storage": {
            "format": "json",
            "uri": rel_out,
            "sha256": sha256,
            "byteLength": len(encoded),
        },
        "createdAt": now_iso,
    }
    if isinstance(deidentification, dict):
        asset_manifest["deidentification"] = deidentification

    manifest = {
        "schemaVersion": "clinmesh.job-output.v1",
        "jobId": os.environ.get("CLINMESH_JOB_ID"),
        "assets": [asset_manifest],
        "files": [
            {
                "path": rel_out,
                "sha256": sha256,
                "byteLength": len(encoded),
                "layer": "silver",
                "mediaType": "application/json",
            }
        ],
        "lineageEdges": [],
        "qualitySummary": {
            "passed": len(sections) > 0 or len(tables) > 0 or len(markdown.strip()) > 0,
            "recordCount": len(sections) + len(tables),
            "errorCount": 0,
            "warningCount": 0,
            "notes": f"Parsed {len(sections)} section(s) and {len(tables)} table(s) via IBM Docling",
        },
    }
    (output_dir / "job-output.json").write_text(json.dumps(manifest, indent=2) + "\\n", encoding="utf-8")
    print(f"[docling] Parsed {pdf_path.name}: {len(sections)} sections, {len(tables)} tables")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
`.trimStart()

export interface DoclingAvailabilityResult {
  readonly uvAvailable: boolean
  readonly doclingAvailable: boolean
  readonly uvVersion?: string
  readonly reason?: string
}

export interface DoclingParseJobInput {
  readonly idempotencyKey: string
  readonly pdfPath?: string
  readonly title?: string
  readonly outputAssetId?: string
  readonly outputAssetVersion?: string
  readonly outputRelPath?: string
  readonly lockedEnvDir?: string
  readonly inputs?: readonly AssetVersionRef[]
  readonly classification?: DataClassification
  readonly nature?: DataNature
  readonly origin?: AssetOrigin
  readonly deidentification?: DeidentificationAttestation
  readonly timeoutMs?: number
  readonly allowPublishOnVerify?: boolean
}

function defaultOriginForClassification(classification: DataClassification): AssetOrigin {
  switch (classification) {
    case 'synthetic':
      return 'authored-synthetic'
    case 'public-deidentified':
      return 'open-dataset'
    case 'controlled-deidentified':
      return 'deidentified-real'
    case 'reference-licensed':
      return 'reference-standard'
  }
}

function execProbe(
  binary: string,
  args: readonly string[],
  timeoutMs = 5_000,
): Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolvePromise) => {
    execFile(
      binary,
      [...args],
      { timeout: timeoutMs, shell: false, windowsHide: true },
      (error, stdout, stderr) => {
        resolvePromise({
          ok: error === null,
          stdout: stdout ?? '',
          stderr: (stderr || error?.message || '').trim(),
        })
      },
    )
  })
}

/**
 * Checks whether `uv` and optional IBM Docling (MIT) are locally available without triggering
 * implicit network installs. Validates `uvBinary` against allowed basenames before probing.
 */
export async function checkDoclingAvailability(options?: {
  readonly uvBinary?: string
  readonly lockedEnvDir?: string
  readonly allowedRoots?: readonly string[]
  readonly probeFn?: typeof execProbe
}): Promise<DoclingAvailabilityResult> {
  const probe = options?.probeFn ?? execProbe
  const uvBinary = validateUvBinary(options?.uvBinary ?? 'uv')

  let resolvedLockedEnvDir: string | undefined
  if (options?.lockedEnvDir !== undefined) {
    if (options.allowedRoots !== undefined && options.allowedRoots.length > 0) {
      resolvedLockedEnvDir = resolveContainedPath(options.allowedRoots, options.lockedEnvDir, {
        expectedKind: 'directory',
        label: 'Docling lockedEnvDir',
        escapeErrorCode: 'COMPUTE_PATH_ESCAPE',
        missingErrorCode: 'COMPUTE_LOCKED_ENV_NOT_FOUND',
        escapeStatus: 403,
        missingStatus: 404,
      })
    } else {
      if (hasControlCharacters(options.lockedEnvDir)) {
        throw new ComputeError('COMPUTE_PATH_ESCAPE', 'lockedEnvDir must not contain control characters', 400)
      }
      resolvedLockedEnvDir = resolve(options.lockedEnvDir)
    }
  }

  const uvRes = await probe(uvBinary, ['--version'], 3_000)
  if (!uvRes.ok) {
    return {
      uvAvailable: false,
      doclingAvailable: false,
      reason: `uv binary "${uvBinary}" is not installed or not on PATH (${uvRes.stderr || 'not found'}). Install uv from https://docs.astral.sh/uv/ to enable Docling PDF parsing.`,
    }
  }
  const uvVersion = (uvRes.stdout || uvRes.stderr).trim().split(/\r?\n/)[0] ?? 'uv'

  const checkArgs = resolvedLockedEnvDir !== undefined
    ? ['run', '--offline', '--locked', '--project', resolvedLockedEnvDir, 'python', '-c', 'import docling']
    : ['run', '--offline', '--no-project', 'python', '-c', 'import docling']

  const doclingRes = await probe(uvBinary, checkArgs, 5_000)
  if (!doclingRes.ok) {
    return {
      uvAvailable: true,
      doclingAvailable: false,
      uvVersion,
      reason: 'Optional IBM Docling (MIT) package is not installed in the offline uv environment. Install with `uv add docling` (in a locked project) or run `uv run --with docling` when online.',
    }
  }

  return {
    uvAvailable: true,
    doclingAvailable: true,
    uvVersion,
  }
}

/**
 * Builds a `clinmesh.job.v1` Compute Job specification that invokes optional IBM Docling
 * via `uv` to parse a scientific PDF into structured sections & tables JSON.
 *
 * Security & Compliance:
 * - Prefers catalog-authorized `inputs` (staged safely by ComputeService) OR validates `pdfPath`
 *   containment inside `allowedRoots` (`dataDir`/`runtimeDataDir`).
 * - Never fabricates `public-deidentified` or `noDirectIdentifiers: true`: defaults to
 *   `classification: 'synthetic'` & `nature: 'simulated'` unless caller supplies explicit
 *   classification plus verified `deidentification` attestation.
 */
export function buildDoclingParseJobSpec(
  input: DoclingParseJobInput,
  options?: { readonly allowedRoots?: readonly string[] },
): ComputeJobSpec {
  const inputs = [...(input.inputs ?? [])]
  if (input.pdfPath === undefined && inputs.length === 0) {
    throw new ComputeError(
      'DOCLING_INPUT_MISSING',
      'Docling parse job requires either catalog-backed inputs or a contained pdfPath',
      400,
    )
  }

  let validatedPdfPath: string | undefined
  if (input.pdfPath !== undefined) {
    if (options?.allowedRoots !== undefined && options.allowedRoots.length > 0) {
      validatedPdfPath = resolveContainedPath(options.allowedRoots, input.pdfPath, {
        expectedKind: 'file',
        label: 'Docling source PDF',
        escapeErrorCode: 'DOCLING_INPUT_PATH_OUTSIDE_SANDBOX',
        missingErrorCode: 'DOCLING_INPUT_PDF_NOT_FOUND',
        escapeStatus: 403,
        missingStatus: 404,
      })
    } else {
      if (hasControlCharacters(input.pdfPath) || input.pdfPath.trim().length === 0) {
        throw new ComputeError(
          'DOCLING_INPUT_PATH_OUTSIDE_SANDBOX',
          'Docling source pdfPath must be a non-empty path without control characters',
          400,
        )
      }
      validatedPdfPath = resolve(input.pdfPath)
    }
  }

  const classification = dataClassificationSchema.parse(input.classification ?? 'synthetic')
  const nature = dataNatureSchema.parse(input.nature ?? 'simulated')
  const origin = assetOriginSchema.parse(input.origin ?? defaultOriginForClassification(classification))
  const deidentification = input.deidentification !== undefined
    ? deidentificationAttestationSchema.parse(input.deidentification)
    : undefined

  const requiresDeidentification = classification === 'public-deidentified'
    || classification === 'controlled-deidentified'
    || origin === 'deidentified-real'
  if (requiresDeidentification && deidentification === undefined) {
    throw new ComputeError(
      'DOCLING_DEIDENTIFICATION_REQUIRED',
      `Docling output classification "${classification}" requires an explicit verified deidentification attestation`,
      400,
    )
  }

  const outputRelPath = safeRelativePosixPathSchema.parse(input.outputRelPath ?? 'parsed-document.json')
  const displaySource = validatedPdfPath !== undefined
    ? basename(validatedPdfPath)
    : `${inputs[0]!.id}@${inputs[0]!.version}`
  const title = input.title ?? `Docling PDF Parse: ${displaySource}`

  return computeJobSpecSchema.parse({
    schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
    idempotencyKey: input.idempotencyKey,
    kind: 'document-parse',
    providerKind: 'local-uv',
    title,
    inputs,
    program: {
      entrypoint: 'uv',
      inlineScript: DOCLING_PARSER_INLINE_SCRIPT,
      ...(input.lockedEnvDir !== undefined
        ? { lockedEnvDir: resolve(input.lockedEnvDir) }
        : { args: [] }),
    },
    parameters: {
      parser: 'ibm-docling',
      ...(validatedPdfPath !== undefined ? { pdfPath: validatedPdfPath } : {}),
      outputRelPath,
      outputAssetId: input.outputAssetId ?? 'docling-parsed-pdf',
      outputAssetVersion: input.outputAssetVersion ?? '1.0.0',
      classification,
      nature,
      origin,
      ...(deidentification !== undefined ? { deidentification } : {}),
      title,
    },
    envAllowlist: [],
    timeoutMs: input.timeoutMs ?? 120_000,
    expectedOutputs: [
      {
        path: outputRelPath,
        mediaType: 'application/json',
        layer: 'silver',
        required: true,
      },
    ],
    allowPublishOnVerify: input.allowPublishOnVerify ?? false,
  })
}

/**
 * Validates PDF containment inside allowed `dataDir`/`runtimeDataDir` roots (or stages via
 * `authorizedInputs`), verifies optional `uv`/Docling availability, and submits a `document-parse`
 * Compute Job. Fails cleanly with `DOCLING_INPUT_PATH_OUTSIDE_SANDBOX` or `DOCLING_RUNTIME_UNAVAILABLE`.
 */
export async function submitDoclingParseJob(
  compute: ComputePort,
  actor: ComputeActorContext,
  input: DoclingParseJobInput,
  options?: SubmitComputeJobOptions & {
    readonly allowedRoots?: readonly string[]
    readonly skipAvailabilityCheck?: boolean
    readonly probeFn?: typeof execProbe
  },
): Promise<SubmitComputeJobResponse> {
  const allowedRoots = options?.allowedRoots ?? compute.getAllowedDataRoots()
  const spec = buildDoclingParseJobSpec(input, { allowedRoots })

  if (options?.skipAvailabilityCheck !== true) {
    const config = compute.getConfig(actor.workspaceId)
    const availability = await checkDoclingAvailability({
      ...(config.uvBinary !== undefined ? { uvBinary: config.uvBinary } : {}),
      ...(input.lockedEnvDir !== undefined ? { lockedEnvDir: input.lockedEnvDir } : {}),
      allowedRoots,
      ...(options?.probeFn !== undefined ? { probeFn: options.probeFn } : {}),
    })
    if (!availability.uvAvailable || !availability.doclingAvailable) {
      throw new ComputeError(
        'DOCLING_RUNTIME_UNAVAILABLE',
        availability.reason ?? 'IBM Docling (MIT) is unavailable on this machine',
        503,
        { availability },
      )
    }
  }

  return compute.submitJob(
    actor,
    spec,
    options?.waitForCompletion !== undefined
      ? { waitForCompletion: options.waitForCompletion }
      : undefined,
  )
}
