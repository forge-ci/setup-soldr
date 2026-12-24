// setup-soldr#824 / #825: what tells one lane of a repository from another.
//
// Matrix legs share GITHUB_WORKFLOW_REF and GITHUB_JOB, and a JS action has no
// matrix variable in its environment. The hidden `lane-matrix` input closes
// that: its default is evaluated by the runner in the step's context (the same
// technique github/codeql-action uses), so it arrives as INPUT_LANE-MATRIX in
// both main and post.

import { createHash } from "node:crypto";

type Env = Readonly<Record<string, string | undefined>>;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((k) => `${JSON.stringify(k)}:${canonical(record[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** The matrix leg as key-order-independent JSON; empty outside a matrix. */
function matrixLeg(raw: string): string {
  let text = raw;
  try {
    text = canonical(JSON.parse(raw));
  } catch {
    // Not JSON (a caller's own value): it still names the leg.
  }
  return text === "null" || text === "{}" ? "" : text;
}

/**
 * Workflow path (without its ref) and job id, plus the matrix leg and
 * `cache-key-suffix` when present.
 */
export function laneIdentity(env: Env): string {
  const workflow = (env["GITHUB_WORKFLOW_REF"] ?? env["GITHUB_WORKFLOW"] ?? "").split("@")[0]!.trim();
  const job = (env["GITHUB_JOB"] ?? "").trim();
  const matrix = matrixLeg((env["INPUT_LANE-MATRIX"] ?? "").trim());
  const suffix = (env["INPUT_CACHE-KEY-SUFFIX"] ?? "").trim();
  return `${workflow}#${job}${matrix ? `#matrix=${matrix}` : ""}${suffix ? `#suffix=${suffix}` : ""}`;
}

/** 16 hex characters of the lane identity, for object names. */
export function laneHash(env: Env): string {
  return createHash("sha256").update(laneIdentity(env)).digest("hex").slice(0, 16);
}
