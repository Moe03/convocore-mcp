import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  __resetRegionDetectionForTests,
  __setRegionFetchForTests,
  detectApiRegion,
  RegionDetectionError,
  resolveApiRegion,
} from '../dist/region-detect.js';

const NA = 'https://na-gcp-api.vg-stuff.com/v3';
const EU = 'https://eu-gcp-api.vg-stuff.com/v3';

/** routes: { [baseUrl]: { status, region? } | Error } ; records calls. */
function stubApi(routes) {
  const calls = [];
  __setRegionFetchForTests(async (url, init) => {
    calls.push({ url, auth: init.headers.Authorization });
    const base = url.startsWith(NA) ? NA : url.startsWith(EU) ? EU : null;
    const r = routes[base];
    if (!r || r instanceof Error) throw r || new Error('no route');
    return { status: r.status, headers: { get: (n) => (n.toLowerCase() === 'x-vg-workspace-region' ? r.region ?? null : null) } };
  });
  return calls;
}

describe('region-detect', () => {
  const prevBase = process.env.CONVOCORE_API_BASE_URL;
  beforeEach(() => {
    __resetRegionDetectionForTests();
    delete process.env.CONVOCORE_API_REGION;
    delete process.env.CONVOCORE_API_BASE_URL;
  });
  afterEach(() => {
    __setRegionFetchForTests(null);
    if (prevBase === undefined) delete process.env.CONVOCORE_API_BASE_URL;
    else process.env.CONVOCORE_API_BASE_URL = prevBase;
  });

  it('an NA secret accepted by both hosts (cross-region fallback) resolves to NA from the header', async () => {
    const calls = stubApi({ [NA]: { status: 200, region: 'na' }, [EU]: { status: 200, region: 'na' } });
    assert.equal(await resolveApiRegion('vg_na_secret'), 'na-gcp');
    assert.equal(calls.length, 2);
    assert.ok(calls.every((c) => c.auth === 'Bearer vg_na_secret'));
  });

  it('an EU secret resolves to EU', async () => {
    stubApi({ [NA]: { status: 200, region: 'eu' }, [EU]: { status: 200, region: 'eu' } });
    assert.equal(await resolveApiRegion('vg_eu_secret'), 'eu-gcp');
  });

  it('one host down still finds the region from the other host header', async () => {
    stubApi({ [NA]: new Error('ECONNRESET'), [EU]: { status: 200, region: 'na' } });
    assert.equal(await resolveApiRegion('vg_x'), 'na-gcp');
  });

  it('older API without the header: the only accepting region wins', async () => {
    stubApi({ [NA]: { status: 401 }, [EU]: { status: 200 } });
    const d = await detectApiRegion('vg_old');
    assert.deepEqual(d, { status: 'found', region: 'eu-gcp', via: 'acceptance' });
  });

  it('a secret neither region accepts is rejected', async () => {
    stubApi({ [NA]: { status: 401 }, [EU]: { status: 403 } });
    assert.deepEqual(await detectApiRegion('vg_bad'), { status: 'rejected' });
    await assert.rejects(resolveApiRegion('vg_bad'), RegionDetectionError);
  });

  it('never guesses: both accept without naming a region, or both unreachable, is an error (not EU)', async () => {
    stubApi({ [NA]: { status: 200 }, [EU]: { status: 200 } });
    await assert.rejects(resolveApiRegion('vg_ambiguous'), /Could not determine/);
    __resetRegionDetectionForTests();
    stubApi({ [NA]: new Error('down'), [EU]: new Error('down') });
    await assert.rejects(resolveApiRegion('vg_down'), /region probe failed/);
  });

  it('a secret valid in both regions keeps the configured region, else asks for one', async () => {
    const prev = process.env.CONVOCORE_API_REGION;
    stubApi({ [NA]: { status: 200, region: 'na' }, [EU]: { status: 200, region: 'eu' } });
    process.env.CONVOCORE_API_REGION = 'eu-gcp';
    assert.equal(await resolveApiRegion('vg_both'), 'eu-gcp');
    delete process.env.CONVOCORE_API_REGION;
    await assert.rejects(resolveApiRegion('vg_both'), /works in both/);
    if (prev !== undefined) process.env.CONVOCORE_API_REGION = prev;
  });

  it('an explicit region is used as given, without probing', async () => {
    const calls = stubApi({});
    assert.equal(await resolveApiRegion('vg_any', 'eu-gcp'), 'eu-gcp');
    assert.equal(calls.length, 0);
  });

  it('caches a found region per secret and shares concurrent probes', async () => {
    const calls = stubApi({ [NA]: { status: 200, region: 'na' }, [EU]: { status: 200, region: 'na' } });
    const all = await Promise.all(Array.from({ length: 5 }, () => resolveApiRegion('vg_c')));
    assert.ok(all.every((r) => r === 'na-gcp'));
    await resolveApiRegion('vg_c');
    assert.equal(calls.length, 2);
    await resolveApiRegion('vg_other');
    assert.equal(calls.length, 4);
  });

  it('does not cache failures: the next call probes again', async () => {
    let calls = stubApi({ [NA]: new Error('down'), [EU]: new Error('down') });
    await assert.rejects(resolveApiRegion('vg_retry'));
    calls = stubApi({ [NA]: { status: 200, region: 'na' }, [EU]: { status: 200, region: 'na' } });
    assert.equal(await resolveApiRegion('vg_retry'), 'na-gcp');
    assert.equal(calls.length, 2);
  });
});

describe('stdio getConfig region', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    __resetRegionDetectionForTests();
    delete process.env.CONVOCORE_API_REGION;
    delete process.env.CONVOCORE_API_BASE_URL;
  });
  afterEach(() => {
    __setRegionFetchForTests(null);
    process.env = { ...saved };
  });

  it('without CONVOCORE_API_REGION an NA secret runs on the NA API (no EU default)', async () => {
    const { getConfig } = await import('../dist/config.js');
    process.env.WORKSPACE_SECRET = 'vg_stdio_na';
    const calls = stubApi({ [NA]: { status: 200, region: 'na' }, [EU]: { status: 200, region: 'na' } });
    const config = await getConfig();
    assert.equal(config.apiRegion, 'na-gcp');
    assert.equal(config.baseUrl, NA);
    assert.equal(calls.length, 2);
  });

  it('CONVOCORE_API_REGION (also na/eu) is used as given, without probing', async () => {
    const { getConfig, envApiRegion } = await import('../dist/config.js');
    process.env.WORKSPACE_SECRET = 'vg_stdio_eu';
    process.env.CONVOCORE_API_REGION = 'eu-gcp';
    const calls = stubApi({});
    assert.equal((await getConfig()).baseUrl, EU);
    process.env.CONVOCORE_API_REGION = 'na';
    assert.equal((await getConfig()).baseUrl, NA);
    assert.equal(calls.length, 0);
    assert.equal(envApiRegion('bogus'), undefined);
  });

  it('fails clearly instead of guessing when the region cannot be determined', async () => {
    const { getConfig } = await import('../dist/config.js');
    process.env.WORKSPACE_SECRET = 'vg_stdio_down';
    stubApi({ [NA]: new Error('down'), [EU]: new Error('down') });
    await assert.rejects(getConfig(), RegionDetectionError);
  });
});
