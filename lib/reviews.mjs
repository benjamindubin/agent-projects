// Automatic review filing (projects.review-filing.v1 -> projects.review-receipt.v1). The repository a request names
// decides the project. Publication, replay, and recovery are markdown-filing.mjs's.
import { REVIEW_ID_RE, REVIEW_KIND } from "./filed-kinds.mjs";
import { fileRecordCanonical, validateMarkdownFile } from "./markdown-filing.mjs";
import { errorFromKey } from "./messages.mjs";
import { mutationIdentity } from "./ops.mjs";
import { parseRepository } from "./repository-match.mjs";
import { resolveFilingTarget } from "./routing.mjs";

export const REVIEW_FILING_SCHEMA = "projects.review-filing.v1";
export const REVIEW_RECEIPT_SCHEMA = "projects.review-receipt.v1";

/**
 * @typedef {{
 *   schema: string,
 *   id: string,
 *   producer: string,
 *   repository: string,
 *   fileName: string,
 *   markdown: string,
 *   bytes: number,
 *   sha256: string,
 *   pullRequest: unknown,
 *   base: unknown,
 *   head: unknown,
 * }} ReviewFilingEnvelope
 */

/** @param {string} detail */
function invalid(detail) {
  return errorFromKey("review_invalid_envelope", { detail }, 2);
}

/**
 * Validates an incoming `projects.review-filing.v1` envelope. The Markdown is the producer's and is not inspected.
 * @param {unknown} raw
 * @returns {ReviewFilingEnvelope}
 */
export function validateReviewEnvelope(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid("body must be a JSON object");
  const obj = /** @type {Record<string, unknown>} */ (raw);
  if (obj.schema !== REVIEW_FILING_SCHEMA) throw invalid(`expected schema ${REVIEW_FILING_SCHEMA}`);
  if (typeof obj.id !== "string" || !REVIEW_ID_RE.test(obj.id)) throw invalid(`invalid review id ${String(obj.id)}`);
  const producer = typeof obj.producer === "string" ? obj.producer.trim() : "";
  if (!producer) throw invalid("missing producer");
  const repository = typeof obj.repository === "string" ? obj.repository.trim() : "";
  if (!parseRepository(repository)) throw invalid("repository names no repository");
  return {
    schema: REVIEW_FILING_SCHEMA,
    id: obj.id,
    producer,
    repository,
    ...validateMarkdownFile(obj, invalid),
    pullRequest: obj.pullRequest ?? null,
    base: obj.base ?? null,
    head: obj.head ?? null,
  };
}

/**
 * Files a validated review on the canonical host. Returns live canonical readback receipt + routing metadata.
 * The attested folder is recorded with an inbox item and never routes a review.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{ envelope: ReviewFilingEnvelope, attestedCwd?: string | null }} req
 * @param {import("./ops.mjs").MutationInput} [request]
 */
export async function fileReviewCanonical(settings, req, request = {}) {
  const env = validateReviewEnvelope(req.envelope);
  const attestedCwd = typeof req.attestedCwd === "string" && req.attestedCwd.trim() ? req.attestedCwd.trim() : null;
  return fileRecordCanonical(
    settings,
    REVIEW_KIND,
    {
      key: { producer: env.producer, id: env.id },
      fileName: env.fileName,
      markdown: env.markdown,
      bytes: env.bytes,
      sha256: env.sha256,
      receiptSchema: REVIEW_RECEIPT_SCHEMA,
      explicitVault: null,
      route: (projects) =>
        resolveFilingTarget({
          kind: "review",
          repository: env.repository,
          explicitVault: null,
          explicitProject: null,
          attestedCwd: null,
          attestedSession: null,
          settings,
          projects,
        }),
      intentFields: { reviewId: env.id, producer: env.producer },
      rowFields: {
        original_project: null,
        original_vault: null,
        origin_cwd: attestedCwd,
        origin_session_folder: null,
        repository: env.repository,
        pull_request: env.pullRequest,
        base: env.base,
        head: env.head,
      },
    },
    mutationIdentity("review.file", req, request),
  );
}
