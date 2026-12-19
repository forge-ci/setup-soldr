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

export function planBuildCacheTiers(inputs: BuildCacheTierInputs): BuildCacheTierPlan {
  const skipped: string[] = [];
  const actions = inputs.storeEligible && inputs.actions;
  let fleet = false;
  let s3 = false;
  if (inputs.fleetConfigured) {
    if (!inputs.storeEligible) skipped.push("fleet-cache: skipped (build cache is off: cache=false or no Cargo.lock)");
    else if (!inputs.fleetToolchain.trim()) skipped.push("fleet-cache: skipped (no build-cache toolchain prefix to key an identity on)");
    else fleet = true;
  }
  if (inputs.s3Configured) {
    if (!inputs.storeEligible) skipped.push("s3-cache: skipped (build cache is off: cache=false or no Cargo.lock)");
    else if (inputs.persistentRoot && !inputs.seedLayer) {
      skipped.push(`s3-cache: skipped (persistent root ${inputs.persistentRoot} owns the build cache)`);
    } else s3 = true;
  }
  return { store: actions || fleet || s3, actions, fleet, s3, skipped };
}
