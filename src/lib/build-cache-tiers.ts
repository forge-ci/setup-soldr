import { QuietSkip } from "./cold-path.js";

/**
 * Which build-cache tiers move the zccache store (setup-soldr#797).
 *
 * The store has three transports: the Actions cache (`build-cache`), the fleet
 * tier (`fleet-cache`, forge-ci/cache, #700) and the S3 tier (`s3-bucket`).
 * `build-cache: false` exists to keep a repository under its 10 GB Actions
 * budget; the remote tiers exist precisely for that case, so the input turns
 * off only the Actions transport. The remote tiers run whenever they are
 * configured and the store itself is eligible (the `cache` umbrella is on and a
 * Cargo.lock exists for the dependency audit).
 *
 * A configured tier that cannot run reports why, once: a configured tier is
 * never silently inert.
 */
export interface BuildCacheTierInputs {
  /** The `cache` umbrella and the Cargo.lock audit both allow a build cache. */
  storeEligible: boolean;
  /** `build-cache` resolved true: the Actions cache transports the store. */
  actions: boolean;
  /** `fleet-cache: auto` with FLEET_CACHE_URL and FLEET_CACHE_TOKEN present. */
  fleetConfigured: boolean;
  /** S3 bucket, endpoint and credentials present (s3ConfigFromEnv non-null). */
  s3Configured: boolean;
  /** The toolchain+job prefix the fleet identity is keyed on. */
  fleetToolchain: string;
  /** A persistent node root owns the store (forge-ci Dell runners). */
  persistentRoot: string;
  /** A cold persistent root may be seeded read-only (#691). */
  seedLayer: boolean;
  /** `cache: false`: the store is ineligible by request, not by accident. */
  cacheDisabled?: boolean;
}

export interface BuildCacheTierPlan {
  /** Any tier moves the store, so the restore phase runs. */
  store: boolean;
  actions: boolean;
  fleet: boolean;
  s3: boolean;
  /** One line per configured tier that will not run, with its reason. */
  skipped: string[];
}

export interface BuildCacheTierSkip {
  layer: string;
  reason: string;
  /** Set when the skip was asked for (#799). */
  quiet?: QuietSkip;
}

/** The configured tiers that will not run, classified for the cold-path report. */
export function buildCacheTierSkips(inputs: BuildCacheTierInputs): BuildCacheTierSkip[] {
  const skips: BuildCacheTierSkip[] = [];
  const off = {
    reason: "build cache is off: cache=false or no Cargo.lock",
    ...(inputs.cacheDisabled ? { quiet: QuietSkip.DisabledByInput } : {}),
  };
  if (inputs.fleetConfigured) {
    if (!inputs.storeEligible) skips.push({ layer: "fleet-cache", ...off });
    else if (!inputs.fleetToolchain.trim()) {
      skips.push({ layer: "fleet-cache", reason: "no build-cache toolchain prefix to key an identity on" });
    }
  }
  if (inputs.s3Configured) {
    if (!inputs.storeEligible) skips.push({ layer: "s3-cache", ...off });
    else if (inputs.persistentRoot && !inputs.seedLayer) {
      skips.push({
        layer: "s3-cache",
        reason: `persistent root ${inputs.persistentRoot} owns the build cache`,
        quiet: QuietSkip.PersistentRoot,
      });
    }
  }
  return skips;
}

export function planBuildCacheTiers(inputs: BuildCacheTierInputs): BuildCacheTierPlan {
  const skips = buildCacheTierSkips(inputs);
  const runs = (layer: string): boolean => inputs.storeEligible && !skips.some((skip) => skip.layer === layer);
  const actions = inputs.storeEligible && inputs.actions;
  const fleet = inputs.fleetConfigured && runs("fleet-cache");
  const s3 = inputs.s3Configured && runs("s3-cache");
  const skipped = skips.map((skip) => `${skip.layer}: skipped (${skip.reason})`);
  return { store: actions || fleet || s3, actions, fleet, s3, skipped };
}
