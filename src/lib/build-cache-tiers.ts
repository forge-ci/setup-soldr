/**
 * Which build-cache tiers move the zccache store (setup-soldr#797).
 * RED stub: reproduces today's behaviour, where every tier hangs off the
 * Actions `build-cache` input.
 */
export interface BuildCacheTierInputs {
  storeEligible: boolean;
  actions: boolean;
  fleetConfigured: boolean;
  s3Configured: boolean;
  fleetToolchain: string;
  persistentRoot: string;
  seedLayer: boolean;
}

export interface BuildCacheTierPlan {
  store: boolean;
  actions: boolean;
  fleet: boolean;
  s3: boolean;
  skipped: string[];
}

export function planBuildCacheTiers(inputs: BuildCacheTierInputs): BuildCacheTierPlan {
  const on = inputs.storeEligible && inputs.actions;
  return {
    store: on,
    actions: on,
    fleet: on && inputs.fleetConfigured && Boolean(inputs.fleetToolchain.trim()),
    s3: on && inputs.s3Configured,
    skipped: [],
  };
}
