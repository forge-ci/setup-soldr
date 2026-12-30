import { appendFileSync } from "node:fs";

import { DEFAULT_SOLDR_VERSION } from "./default-soldr-version.js";
import { EnvKey, getEnvTrimmed } from "./env.js";
import { displayVersion } from "./soldr-override.js";
import type { ResolveResult } from "./types.js";
import type { VerifyResult } from "./verify-soldr.js";

type Install = Pick<ResolveResult, "enabled" | "soldrSourcePath" | "soldrRef" | "soldrOverride">;

// Only identify known fleet runners. Arbitrary runner names may be private
// or contain workflow commands, links, mentions or Markdown.
function runnerIdentity(env: NodeJS.ProcessEnv): string | undefined {
  const name = getEnvTrimmed(EnvKey.RUNNER_NAME, env);
  const dell = /^(dell-[a-z0-9]{7})(?:-dyn-[a-z0-9-]+)?$/i.exec(name);
  if (dell) return dell[1];
  const kind = getEnvTrimmed(EnvKey.RUNNER_ENVIRONMENT, env);
  return kind === "github-hosted" || kind === "self-hosted" ? kind : undefined;
}

/** Report once, after verification. The resolved override may be a digest
 * label, and a dev build can have the same semver as a stable release. */
export function reportSoldrInstall(
  result: Install,
  versionInput: string,
  verified: VerifyResult | undefined,
  logger: { log: (line: string) => void; warning: (line: string) => void },
  env: NodeJS.ProcessEnv = process.env,
): void {
  const source = !result.enabled ? "passthrough"
    : result.soldrSourcePath || result.soldrRef ? "source build"
    : !result.soldrOverride ? "release"
    : result.soldrOverride.source === "built-in patch" ? "built-in patch"
    : "operator override";
  const raw = versionInput.trim();
  const requested = source === "source build" ? (result.soldrSourcePath ? "source-path" : "ref")
    : !raw || raw.toLowerCase() === "default" ? `default (${displayVersion(DEFAULT_SOLDR_VERSION)})`
    : raw === "latest" ? "latest" : displayVersion(raw);
  const installed = verified ? displayVersion(verified.soldrVersion) : "none";
  const runner = runnerIdentity(env);
  const fields = [
    ["Requested", requested],
    ["Installed", installed],
    ["Source", source],
  ];
  if (verified?.buildCommit && /^[0-9a-f]{40}$/i.test(verified.buildCommit)) fields.push(["Commit", verified.buildCommit]);
  if (runner) fields.push(["Runner", runner]);

  const details = fields.map(([label, value]) => `${label} ${value}`).join(" · ");
  if (source === "operator override") {
    logger.warning(`SOLDR OVERRIDE active (SETUP_SOLDR_SOLDR_URL). ${details}`);
  } else {
    logger.log(`Soldr installation. ${details}`);
  }
  const file = getEnvTrimmed(EnvKey.GITHUB_STEP_SUMMARY, env);
  if (!file) return;
  const heading = source === "operator override" ? "⚠️ Soldr fleet override active" : "Soldr installation";
  const rows = fields.map(([label, value]) => `| ${label} | \`${value}\` |`).join("\n");
  try {
    appendFileSync(file, `\n### ${heading}\n\n| Setting | Value |\n| --- | --- |\n${rows}\n\n`);
  } catch {
    logger.log("setup-soldr could not append the installation summary");
  }
}
