// Stable snapshots publish the version directly in action.yml. Generated
// @dev snapshots use the "default" sentinel to distinguish an automatic
// selection from an explicit dev pin, including a pin to the same commit.
// scripts/bump-default-soldr.mjs retains the last stable pin for hosts
// outside the verified development release matrix.
export const DEFAULT_SOLDR_VERSION = "dev-b25f1c79bdd16093468bf979c0b5308ef66f3efe";
export const STABLE_SOLDR_VERSION = "0.9.70";
