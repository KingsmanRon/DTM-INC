// Helpers for RouterCommitGuard (src/app/router-commit-guard.tsx).

/** When to re-render after a router response finishes, in milliseconds. */
export const ROUTER_RETRY_DELAYS_MS = [0, 150, 500, 1500] as const;

/**
 * True for a finished App Router data request: a same-origin fetch that
 * carries Next.js's `_rsc` cache-busting parameter (navigations, prefetches
 * and router.refresh()).
 */
export function isRouterResponse(entry: { name: string; entryType: string; initiatorType?: string }, origin: string): boolean {
  if (entry.entryType !== "resource" || entry.initiatorType !== "fetch") return false;
  try {
    const url = new URL(entry.name, origin);
    return url.origin === origin && url.searchParams.has("_rsc");
  } catch {
    return false;
  }
}
