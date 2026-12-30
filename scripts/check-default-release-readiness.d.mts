export function readActionDefaultVersion(actionPath: string): string;
export interface ParsedReadinessArgs {
  channel: "stable" | "dev";
  allowDev: boolean;
  version: string | undefined;
  repo: string;
  actionPath: string;
}

export function parseReadinessArgs(argv: readonly string[]): ParsedReadinessArgs;

export function checkDefaultReleaseReadiness(options?: {
  requestedVersion?: string;
  channel?: "stable" | "dev";
  allowDev?: boolean;
  repo?: string;
  actionPath?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
}): Promise<string>;
