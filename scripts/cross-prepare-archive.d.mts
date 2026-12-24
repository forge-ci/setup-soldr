interface PrepareOptions {
  target: string;
  archive: string;
  githubEnv: string;
  env?: Record<string, string | undefined>;
  run?: (args: string[], env: Record<string, string | undefined>) => { status: number; output: string };
}
export function coldPrepare(options: PrepareOptions): string;
export function warmPrepare(options: PrepareOptions): void;
