/**
 * Typed environment variable access and canonical boolean flag parsing (ENV-05).
 *
 * Centralizes truthy/falsy flag parsing and typed key reads so individual
 * modules do not carry hand-rolled boolean parsers or scattered raw
 * `process.env[...]` lookups.
 */

export const EnvKey = {
  ACT: "ACT",
  ACTIONS_RESULTS_URL: "ACTIONS_RESULTS_URL",
  ACTIONS_RUNTIME_TOKEN: "ACTIONS_RUNTIME_TOKEN",
  ACTION_ARCH: "ACTION_ARCH",
  ACTION_OS: "ACTION_OS",
  ACTION_WORKSPACE: "ACTION_WORKSPACE",
  CARGO: "CARGO",
  CARGO_BUILD_JOBS: "CARGO_BUILD_JOBS",
  CARGO_BUILD_TARGET: "CARGO_BUILD_TARGET",
  CARGO_HOME: "CARGO_HOME",
  CARGO_TARGET_DIR: "CARGO_TARGET_DIR",
  CARGO_TERM_COLOR: "CARGO_TERM_COLOR",
  CLICOLOR_FORCE: "CLICOLOR_FORCE",
  FLEET_CACHE_TIMEOUT_MS: "FLEET_CACHE_TIMEOUT_MS",
  FLEET_CACHE_TOKEN: "FLEET_CACHE_TOKEN",
  FLEET_CACHE_URL: "FLEET_CACHE_URL",
  FORCE_COLOR: "FORCE_COLOR",
  FORGE_CACHE_MODE: "FORGE_CACHE_MODE",
  FORGE_CACHE_WRITE: "FORGE_CACHE_WRITE",
  FORGE_NODE_CACHE: "FORGE_NODE_CACHE",
  FORGE_NODE_CACHE_EPOCH: "FORGE_NODE_CACHE_EPOCH",
  FORGE_NODE_CACHE_RESTORE_LOG: "FORGE_NODE_CACHE_RESTORE_LOG",
  FORGE_NODE_CACHE_ROOT: "FORGE_NODE_CACHE_ROOT",
  FORGE_NODE_CACHE_TRUST: "FORGE_NODE_CACHE_TRUST",
  FORGE_PUBLIC_RELEASE_MIRROR_URL: "FORGE_PUBLIC_RELEASE_MIRROR_URL",
  FORGE_REPO_CACHE: "FORGE_REPO_CACHE",
  FORGE_RUNNER_HOST: "FORGE_RUNNER_HOST",
  FORGE_RUNTIME_DIR: "FORGE_RUNTIME_DIR",
  FORGE_SLOT_NAME: "FORGE_SLOT_NAME",
  FORGE_SNAPSHOT_DIR: "FORGE_SNAPSHOT_DIR",
  FORGE_SNAPSHOT_READONLY: "FORGE_SNAPSHOT_READONLY",
  FORGE_SNAPSHOT_REMOTE: "FORGE_SNAPSHOT_REMOTE",
  FORGE_SOLDR_DELTA: "FORGE_SOLDR_DELTA",
  GH_TOKEN: "GH_TOKEN",
  GITHUB_ACTION: "GITHUB_ACTION",
  GITHUB_ACTION_PATH: "GITHUB_ACTION_PATH",
  GITHUB_ACTOR: "GITHUB_ACTOR",
  GITHUB_API_URL: "GITHUB_API_URL",
  GITHUB_BASE_REF: "GITHUB_BASE_REF",
  GITHUB_ENV: "GITHUB_ENV",
  GITHUB_EVENT_NAME: "GITHUB_EVENT_NAME",
  GITHUB_EVENT_PATH: "GITHUB_EVENT_PATH",
  GITHUB_JOB: "GITHUB_JOB",
  GITHUB_OUTPUT: "GITHUB_OUTPUT",
  GITHUB_REF: "GITHUB_REF",
  GITHUB_REF_NAME: "GITHUB_REF_NAME",
  GITHUB_REPOSITORY: "GITHUB_REPOSITORY",
  GITHUB_REPOSITORY_ID: "GITHUB_REPOSITORY_ID",
  GITHUB_REPOSITORY_OWNER: "GITHUB_REPOSITORY_OWNER",
  GITHUB_RUN_ATTEMPT: "GITHUB_RUN_ATTEMPT",
  GITHUB_RUN_ID: "GITHUB_RUN_ID",
  GITHUB_SERVER_URL: "GITHUB_SERVER_URL",
  GITHUB_SHA: "GITHUB_SHA",
  GITHUB_STEP_SUMMARY: "GITHUB_STEP_SUMMARY",
  GITHUB_TOKEN: "GITHUB_TOKEN",
  GITHUB_WORKFLOW: "GITHUB_WORKFLOW",
  GITHUB_WORKFLOW_REF: "GITHUB_WORKFLOW_REF",
  GITHUB_WORKSPACE: "GITHUB_WORKSPACE",
  HOME: "HOME",
  HOSTNAME: "HOSTNAME",
  INPUT_JOB_STATUS: "INPUT_JOB-STATUS",
  INPUT_SAVE_CACHE: "INPUT_SAVE_CACHE",
  INPUT_SAVE_CACHE_DASH: "INPUT_SAVE-CACHE",
  INPUT_SAVE_CACHE_REMOTE: "INPUT_SAVE_CACHE_REMOTE",
  INPUT_SAVE_CACHE_REMOTE_DASH: "INPUT_SAVE-CACHE-REMOTE",
  INPUT_TOKEN: "INPUT_TOKEN",
  NEXTEST_TEST_THREADS: "NEXTEST_TEST_THREADS",
  NO_COLOR: "NO_COLOR",
  OBS_RUNNER_NAME: "OBS_RUNNER_NAME",
  PATH: "PATH",
  RUNNER_ARCH: "RUNNER_ARCH",
  RUNNER_ENVIRONMENT: "RUNNER_ENVIRONMENT",
  RUNNER_NAME: "RUNNER_NAME",
  RUNNER_OS: "RUNNER_OS",
  RUNNER_TEMP: "RUNNER_TEMP",
  RUNNER_TOOL_CACHE: "RUNNER_TOOL_CACHE",
  RUSTC: "RUSTC",
  RUSTC_WRAPPER: "RUSTC_WRAPPER",
  RUSTUP_HOME: "RUSTUP_HOME",
  RUSTUP_TOOLCHAIN: "RUSTUP_TOOLCHAIN",
  SETUP_SOLDR_ACTION_ROOT: "SETUP_SOLDR_ACTION_ROOT",
  SETUP_SOLDR_BOOTSTRAP_ARCHIVE: "SETUP_SOLDR_BOOTSTRAP_ARCHIVE",
  SETUP_SOLDR_CACHE_ENCRYPT_KEY: "SETUP_SOLDR_CACHE_ENCRYPT_KEY",
  SETUP_SOLDR_CACHE_ENCRYPT_ON_FAILURE: "SETUP_SOLDR_CACHE_ENCRYPT_ON_FAILURE",
  SETUP_SOLDR_DRY_RUN: "SETUP_SOLDR_DRY_RUN",
  SETUP_SOLDR_DYLINT_CACHE_HIT: "SETUP_SOLDR_DYLINT_CACHE_HIT",
  SETUP_SOLDR_DYLINT_CACHE_MATCHED_KEY: "SETUP_SOLDR_DYLINT_CACHE_MATCHED_KEY",
  SETUP_SOLDR_FALLBACK_LOG: "SETUP_SOLDR_FALLBACK_LOG",
  SETUP_SOLDR_HOLDER_ID: "SETUP_SOLDR_HOLDER_ID",
  SETUP_SOLDR_HOLDER_LOCK: "SETUP_SOLDR_HOLDER_LOCK",
  SETUP_SOLDR_HOUSE_CACHE_URL: "SETUP_SOLDR_HOUSE_CACHE_URL",
  SETUP_SOLDR_LOG: "SETUP_SOLDR_LOG",
  SETUP_SOLDR_LOG_START_EPOCH: "SETUP_SOLDR_LOG_START_EPOCH",
  SETUP_SOLDR_PATCHED: "SETUP_SOLDR_PATCHED",
  SETUP_SOLDR_PERSISTENT_CHECKPOINT: "SETUP_SOLDR_PERSISTENT_CHECKPOINT",
  SETUP_SOLDR_PERSISTENT_DESCRIPTOR: "SETUP_SOLDR_PERSISTENT_DESCRIPTOR",
  SETUP_SOLDR_PERSISTENT_FAIL_CLOSED: "SETUP_SOLDR_PERSISTENT_FAIL_CLOSED",
  SETUP_SOLDR_PERSISTENT_ROOT: "SETUP_SOLDR_PERSISTENT_ROOT",
  SETUP_SOLDR_PROFILE: "SETUP_SOLDR_PROFILE",
  SETUP_SOLDR_PUBLIC_RUSTUP_READ_ONLY: "SETUP_SOLDR_PUBLIC_RUSTUP_READ_ONLY",
  SETUP_SOLDR_READONLY_PATHS: "SETUP_SOLDR_READONLY_PATHS",
  SETUP_SOLDR_SHARED_COOK_STORE: "SETUP_SOLDR_SHARED_COOK_STORE",
  SETUP_SOLDR_SHIMS_DIR: "SETUP_SOLDR_SHIMS_DIR",
  SETUP_SOLDR_SKIP_AUTOSTART: "SETUP_SOLDR_SKIP_AUTOSTART",
  SETUP_SOLDR_SLOT: "SETUP_SOLDR_SLOT",
  SETUP_SOLDR_SOLDR_SHA256: "SETUP_SOLDR_SOLDR_SHA256",
  SETUP_SOLDR_SOLDR_URL: "SETUP_SOLDR_SOLDR_URL",
  SETUP_SOLDR_SOLDR_VERSION: "SETUP_SOLDR_SOLDR_VERSION",
  SETUP_SOLDR_SYSLIB_STORE: "SETUP_SOLDR_SYSLIB_STORE",
  SETUP_SOLDR_TEST_IMPORT: "SETUP_SOLDR_TEST_IMPORT",
  SETUP_SOLDR_TIMESTAMPS: "SETUP_SOLDR_TIMESTAMPS",
  SETUP_SOLDR_TIMESTAMP_FORMAT: "SETUP_SOLDR_TIMESTAMP_FORMAT",
  SETUP_SOLDR_TOOL_CACHE: "SETUP_SOLDR_TOOL_CACHE",
  SETUP_SOLDR_ZCCACHE_SEED: "SETUP_SOLDR_ZCCACHE_SEED",
  SETUP_SOLDR_ZCCACHE_SEEDED: "SETUP_SOLDR_ZCCACHE_SEEDED",
  SETUP_SOLDR_ZCCACHE_SEED_SOURCE: "SETUP_SOLDR_ZCCACHE_SEED_SOURCE",
  SETUP_SOLDR_ZCCACHE_VENDOR_DIR: "SETUP_SOLDR_ZCCACHE_VENDOR_DIR",
  SETUP_SOLDR_ZSTD_LEVEL: "SETUP_SOLDR_ZSTD_LEVEL",
  SETUP_SOLDR_ZSTD_LEVEL_RESOLVED: "SETUP_SOLDR_ZSTD_LEVEL_RESOLVED",
  SOLDR_BIN: "SOLDR_BIN",
  SOLDR_BINARY: "SOLDR_BINARY",
  SOLDR_CACHE_DIR: "SOLDR_CACHE_DIR",
  SOLDR_CARGO_CHEF_LOCAL_DIR: "SOLDR_CARGO_CHEF_LOCAL_DIR",
  SOLDR_CARGO_REGISTRY_VIA_SOLDR: "SOLDR_CARGO_REGISTRY_VIA_SOLDR",
  SOLDR_CODEGEN_BACKEND: "SOLDR_CODEGEN_BACKEND",
  SOLDR_DOWNLOAD_MIRROR: "SOLDR_DOWNLOAD_MIRROR",
  SOLDR_DOWNLOAD_MIRROR_STRICT: "SOLDR_DOWNLOAD_MIRROR_STRICT",
  SOLDR_EXTRACT_CACHE_DIR: "SOLDR_EXTRACT_CACHE_DIR",
  SOLDR_JOBS: "SOLDR_JOBS",
  SOLDR_S3_CACHE_ACCESS_KEY: "SOLDR_S3_CACHE_ACCESS_KEY",
  SOLDR_S3_CACHE_SECRET_KEY: "SOLDR_S3_CACHE_SECRET_KEY",
  SOLDR_S3_L2_DIR: "SOLDR_S3_L2_DIR",
  SOLDR_SCOPE: "SOLDR_SCOPE",
  SOLDR_SHARED_TOOLS_DIR: "SOLDR_SHARED_TOOLS_DIR",
  SOLDR_SNAPSHOT_READONLY: "SOLDR_SNAPSHOT_READONLY",
  SOLDR_SNAPSHOT_REMOTE: "SOLDR_SNAPSHOT_REMOTE",
  SOLDR_SNAPSHOT_REMOTE_TOKEN: "SOLDR_SNAPSHOT_REMOTE_TOKEN",
  SOLDR_TOOLCHAIN_CATALOGUE_URL: "SOLDR_TOOLCHAIN_CATALOGUE_URL",
  SOLDR_TOOLCHAIN_CHANNEL: "SOLDR_TOOLCHAIN_CHANNEL",
  SOLDR_TOOLCHAIN_CHANNEL_SHA256: "SOLDR_TOOLCHAIN_CHANNEL_SHA256",
  SOLDR_TOOLCHAIN_LOWER: "SOLDR_TOOLCHAIN_LOWER",
  SOLDR_TOOLCHAIN_ORIGIN: "SOLDR_TOOLCHAIN_ORIGIN",
  SOLDR_VERDICT_DIR: "SOLDR_VERDICT_DIR",
  SOLDR_ZCCACHE_LOCAL_DIR: "SOLDR_ZCCACHE_LOCAL_DIR",
  SOLDR_ZCCACHE_PRIVATE: "SOLDR_ZCCACHE_PRIVATE",
  USERPROFILE: "USERPROFILE",
  ZCCACHE_CACHE_DIR: "ZCCACHE_CACHE_DIR",
  ZCCACHE_CACHE_TEST_BINS: "ZCCACHE_CACHE_TEST_BINS",
  ZSTD_CLEVEL: "ZSTD_CLEVEL",
} as const;

export type EnvKey = (typeof EnvKey)[keyof typeof EnvKey];

export type EnvRecord = Record<string, string | undefined>;

export const TRUTHY_FLAG_VALUES: ReadonlySet<string> = new Set(["1", "true", "yes", "on"]);
export const FALSY_FLAG_VALUES: ReadonlySet<string> = new Set(["0", "false", "no", "off"]);
export const EXTENDED_FALSY_FLAG_VALUES: ReadonlySet<string> = new Set([
  "0",
  "false",
  "no",
  "off",
  "none",
  "disabled",
]);

/** True when `raw` matches a canonical truthy token (`1`, `true`, `yes`, `on`). */
export function isTruthyFlag(raw: string | undefined): boolean {
  return TRUTHY_FLAG_VALUES.has((raw ?? "").trim().toLowerCase());
}

/** True when `raw` matches a canonical falsy token (`0`, `false`, `no`, `off`). */
export function isFalsyFlag(raw: string | undefined): boolean {
  return FALSY_FLAG_VALUES.has((raw ?? "").trim().toLowerCase());
}

/** True when `raw` matches a falsy or disablement token (`0`, `false`, `no`, `off`, `none`, `disabled`). */
export function isExtendedFalsyFlag(raw: string | undefined): boolean {
  return EXTENDED_FALSY_FLAG_VALUES.has((raw ?? "").trim().toLowerCase());
}

/** Parse a canonical boolean string, returning `undefined` when empty or unrecognized. */
export function parseFlag(raw: string | undefined): boolean | undefined {
  const value = (raw ?? "").trim().toLowerCase();
  if (TRUTHY_FLAG_VALUES.has(value)) return true;
  if (FALSY_FLAG_VALUES.has(value)) return false;
  return undefined;
}

/** Parse a boolean input string with a default for empty values and strict validation for typos. */
export function parseBooleanFlag(
  raw: string | undefined,
  defaultValue: boolean,
  onInvalid: (raw: string) => Error,
): boolean {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return defaultValue;
  const parsed = parseFlag(trimmed);
  if (parsed !== undefined) return parsed;
  throw onInvalid(raw ?? "");
}

/** Read a raw environment variable by typed key. */
export function getEnv(key: EnvKey, env: EnvRecord = process.env): string | undefined {
  return env[key];
}

/** Read and trim an environment variable, returning `""` when unset. */
export function getEnvTrimmed(key: EnvKey, env: EnvRecord = process.env): string {
  return (env[key] ?? "").trim();
}

/** Read and trim an environment variable, falling back to `defaultValue` when unset or empty. */
export function getEnvNonEmpty(
  key: EnvKey,
  defaultValue: string,
  env: EnvRecord = process.env,
): string {
  const value = getEnvTrimmed(key, env);
  return value || defaultValue;
}

/** Read a canonical boolean flag from the environment, returning `undefined` when unset or unrecognized. */
export function envFlagOptional(key: EnvKey, env: EnvRecord = process.env): boolean | undefined {
  return parseFlag(env[key]);
}

/** Canonical boolean environment flag parser (`1|true|yes|on` -> true, `0|false|no|off` -> false, else `defaultValue`). */
export function envFlag(
  key: EnvKey,
  defaultValue = false,
  env: EnvRecord = process.env,
): boolean {
  const parsed = envFlagOptional(key, env);
  return parsed !== undefined ? parsed : defaultValue;
}

/** Read a finite numeric environment variable, or `defaultValue` when unset/invalid. */
export function getEnvNumber(
  key: EnvKey,
  defaultValue: number | null = null,
  env: EnvRecord = process.env,
): number | null {
  const raw = getEnvTrimmed(key, env);
  if (!raw) return defaultValue;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

/** Read the GitHub token from `GITHUB_TOKEN` with fallback to `INPUT_TOKEN`. */
export function getGitHubToken(env: EnvRecord = process.env): string {
  return getEnvTrimmed(EnvKey.GITHUB_TOKEN, env) || getEnvTrimmed(EnvKey.INPUT_TOKEN, env);
}
