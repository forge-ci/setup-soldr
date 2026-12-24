export function bumpDefaultSoldr(
  requested: string | undefined,
  options?: { root?: string; fetchKnownTools?: (version: string) => Promise<string> },
): Promise<string>;
