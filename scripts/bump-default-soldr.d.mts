export interface ParsedBumpArgs {
  requested: string | undefined;
  channel: "stable" | "dev";
  allowDev: boolean;
}

export function parseBumpArgs(argv: readonly string[]): ParsedBumpArgs;

export function bumpDefaultSoldr(
  requested: string | undefined,
  options?: {
    root?: string;
    channel?: "stable" | "dev";
    allowDev?: boolean;
    fetchKnownTools?: (version: string) => Promise<string>;
  },
): Promise<string>;
