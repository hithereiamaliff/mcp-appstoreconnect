/**
 * Small settings helpers shared by both entry points (http-server.ts and cli.ts).
 */

/** "true"/"1"/"yes"/"on" → true; anything else (or empty) → the fallback. */
export function parseBoolean(value: string | undefined | null, fallback = false): boolean {
  if (value === undefined || value === null || value.trim() === '') return fallback;
  return ['true', '1', 'yes', 'y', 'on'].includes(value.trim().toLowerCase());
}

/** Numeric env var with a fallback and lower bound. */
export function numberFromEnv(value: string | undefined, fallback: number, min = 1): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

/** Trimmed string, or undefined when empty. */
export function nonEmpty(value: string | undefined | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
