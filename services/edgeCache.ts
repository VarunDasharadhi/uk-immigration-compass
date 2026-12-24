/**
 * edgeCache.ts
 * Shared Cache-Control values for sponsor responses.
 */

export function sponsorCacheControl(builtAt: string | null, now: Date = new Date()): string {
  const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const builtMs = builtAt ? Date.parse(builtAt) : NaN;
  if (Number.isFinite(builtMs) && builtMs >= dayStart) {
    const nextMidnight = dayStart + 24 * 60 * 60 * 1000;
    const secondsUntilMidnight = Math.floor((nextMidnight - now.getTime()) / 1000);
    const maxAge = Math.max(1, Math.min(3600, secondsUntilMidnight));
    return `public, max-age=0, must-revalidate, s-maxage=${maxAge}`;
  }
  return 'public, max-age=0, must-revalidate, s-maxage=300';
}
