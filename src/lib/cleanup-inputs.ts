import { parseBooleanFlag } from "./env.js";

export function parseBooleanInput(name: string, raw: string, defaultValue: boolean): boolean {
  return parseBooleanFlag(
    raw,
    defaultValue,
    (value) => new Error(`invalid '${name}' input: '${value}'. Expected true or false.`),
  );
}

export function parseOptionalSeconds(name: string, raw: string): number | undefined {
  const value = raw.trim();
  if (!value) return undefined;
  if (!/^\d+$/.test(value)) {
    throw new Error(`invalid '${name}' input: '${raw}'. Expected a non-negative integer.`);
  }
  return Number(value);
}
