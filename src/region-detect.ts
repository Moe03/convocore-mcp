/**
 * Which Convocore region owns a workspace secret.
 *
 * A connector URL without `?region=` (or an X-Convocore-Region header) used to fall back to EU. The API accepts a
 * secret on either region's host (it looks the secret up in the other region too), so an NA workspace on the EU
 * host worked, but every call then read NA data across the Atlantic (16 Dec 2026: an NA agent's auto-tests ran on
 * the EU API all day). Instead, both regions are asked once:
 *
 *  1. The API names the owning region in the `x-vg-workspace-region` response header: that answer wins.
 *  2. Without the header (older API), the region whose host accepts the secret while the other refuses it.
 *  3. A secret valid in both regions (a workspace copied across regions) keeps this deployment's configured
 *     region (CONVOCORE_API_REGION), as before; without one it needs an explicit region.
 *  4. Otherwise the region is unknown: the caller must not guess (never a silent EU default).
 *
 * Results are cached per secret (by hash, never the secret itself) so a session, a reconnect or an OAuth flow
 * pays the probe once.
 */
import { createHash } from 'node:crypto';
import { regionBaseUrl } from './config.js';

export type ApiRegion = 'eu-gcp' | 'na-gcp';
export const WORKSPACE_REGION_HEADER = 'x-vg-workspace-region';

const REGIONS: ApiRegion[] = ['na-gcp', 'eu-gcp'];
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX = 5_000;
const PROBE_TIMEOUT_MS = 6_000;

export type RegionDetection =
  /** The region that owns the secret. */
  | { status: 'found'; region: ApiRegion; via: 'header' | 'acceptance' }
  /** Both regions refused the secret (401/403). */
  | { status: 'rejected' }
  /** Each region says it owns the secret (a workspace copied to both regions with the same secret). */
  | { status: 'ambiguous' }
  /** Could not tell (network errors, both accept without naming a region). Do not cache, do not guess. */
  | { status: 'unknown'; reason: string };

type FetchLike = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
}>;

let fetchImpl: FetchLike = (url, init) => fetch(url, init);
const cache = new Map<string, { region: ApiRegion; expiresAt: number }>();
const inFlight = new Map<string, Promise<RegionDetection>>();

const keyOf = (secret: string) => createHash('sha256').update(secret).digest('hex');

function headerRegion(value: string | null): ApiRegion | null {
  const v = (value || '').trim().toLowerCase();
  if (v === 'na') return 'na-gcp';
  if (v === 'eu') return 'eu-gcp';
  return null;
}

async function probe(region: ApiRegion, secret: string) {
  const res = await fetchImpl(`${regionBaseUrl(region)}/workspaces?limit=1`, {
    headers: { Authorization: `Bearer ${secret}` },
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  return {
    region,
    status: res.status,
    named: headerRegion(res.headers.get(WORKSPACE_REGION_HEADER)),
  };
}

async function runDetection(secret: string): Promise<RegionDetection> {
  const settled = await Promise.allSettled(REGIONS.map((r) => probe(r, secret)));
  const answers = settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []));
  const failures = settled.flatMap((s) => (s.status === 'rejected' ? [String((s.reason as any)?.message || s.reason)] : []));

  // 1. The API says which region owns the workspace (both hosts name the same one when only one region has it).
  const selfNamed = answers.filter((a) => a.named === a.region);
  if (selfNamed.length > 1) return { status: 'ambiguous' };
  if (selfNamed.length === 1) return { status: 'found', region: selfNamed[0].region, via: 'header' };
  const named = answers.find((a) => a.named);
  if (named?.named) return { status: 'found', region: named.named, via: 'header' };

  // 2. Older API: only one region accepts it.
  const accepted = answers.filter((a) => a.status < 400 || a.status === 400 || a.status === 422);
  const refused = answers.filter((a) => a.status === 401 || a.status === 403);
  if (accepted.length === 1 && refused.length === 1) {
    return { status: 'found', region: accepted[0].region, via: 'acceptance' };
  }
  if (refused.length === REGIONS.length) return { status: 'rejected' };
  return {
    status: 'unknown',
    reason: failures.length
      ? `region probe failed: ${failures.join('; ')}`
      : `both regions answered without naming the workspace region (${answers.map((a) => `${a.region} ${a.status}`).join(', ')})`,
  };
}

/** Detect (or recall) the region that owns `secret`. Concurrent calls for one secret share one probe. */
export async function detectApiRegion(secret: string): Promise<RegionDetection> {
  const key = keyOf(secret);
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) return { status: 'found', region: hit.region, via: 'header' };
  const pending = inFlight.get(key);
  if (pending) return pending;
  const run = runDetection(secret)
    .then((result) => {
      if (result.status === 'found') {
        if (cache.size >= CACHE_MAX) cache.clear();
        cache.set(key, { region: result.region, expiresAt: Date.now() + CACHE_TTL_MS });
      }
      return result;
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}

export class RegionDetectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegionDetectionError';
  }
}

/**
 * The region to use for `secret`: the explicit one when given, else the detected one. Throws
 * RegionDetectionError rather than guessing.
 */
export async function resolveApiRegion(secret: string, explicit?: ApiRegion): Promise<ApiRegion> {
  if (explicit) return explicit;
  // A single API host for every region (self-hosting, tests): nothing to choose.
  if (process.env.CONVOCORE_API_BASE_URL) return process.env.CONVOCORE_API_REGION === 'na-gcp' ? 'na-gcp' : 'eu-gcp';
  const result = await detectApiRegion(secret);
  if (result.status === 'found') return result.region;
  if (result.status === 'ambiguous') {
    // The secret really works in both regions (copied workspace). Keep this deployment's configured region,
    // which is what such connectors always used; without one, ask for an explicit region.
    const configured = process.env.CONVOCORE_API_REGION;
    if (configured === 'eu-gcp' || configured === 'na-gcp') {
      console.warn(`[region-detect] secret is valid in both regions; using configured ${configured}`);
      return configured;
    }
    throw new RegionDetectionError(
      'This workspace secret works in both Convocore regions. Add ?region=na or ?region=eu to the connector URL.'
    );
  }
  if (result.status === 'rejected') {
    throw new RegionDetectionError('Convocore did not accept this workspace secret in any region.');
  }
  throw new RegionDetectionError(
    `Could not determine which Convocore region hosts this workspace (${result.reason}). ` +
      'Retry, or add ?region=na or ?region=eu to the connector URL.'
  );
}

export function __setRegionFetchForTests(f: FetchLike | null) {
  fetchImpl = f || ((url, init) => fetch(url, init));
}
export function __resetRegionDetectionForTests() {
  cache.clear();
  inFlight.clear();
}
