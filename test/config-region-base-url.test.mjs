import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { buildConfig } from '../dist/config.js';

const KEYS = ['CONVOCORE_API_BASE_URL', 'CONVOCORE_API_BASE_URL_NA', 'CONVOCORE_API_BASE_URL_EU', 'CONVOCORE_API_REGION'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('per-region API base URL', () => {
  it('uses the regional defaults with no overrides', () => {
    for (const k of KEYS) delete process.env[k];
    assert.equal(buildConfig({ workspaceSecret: 's', apiRegion: 'na-gcp' }).baseUrl, 'https://na-gcp-api.vg-stuff.com/v3');
    assert.equal(buildConfig({ workspaceSecret: 's', apiRegion: 'eu-gcp' }).baseUrl, 'https://eu-gcp-api.vg-stuff.com/v3');
  });

  it('applies the NA override to NA only', () => {
    for (const k of KEYS) delete process.env[k];
    process.env.CONVOCORE_API_BASE_URL_NA = 'https://new.na-gcp-api.vg-stuff.com/v3';
    assert.equal(buildConfig({ workspaceSecret: 's', apiRegion: 'na-gcp' }).baseUrl, 'https://new.na-gcp-api.vg-stuff.com/v3');
    assert.equal(buildConfig({ workspaceSecret: 's', apiRegion: 'eu-gcp' }).baseUrl, 'https://eu-gcp-api.vg-stuff.com/v3');
  });

  it('regional override wins over the global one, explicit option wins over both', () => {
    for (const k of KEYS) delete process.env[k];
    process.env.CONVOCORE_API_BASE_URL = 'http://localhost:5000/v3';
    process.env.CONVOCORE_API_BASE_URL_EU = 'https://eu.example.test/v3';
    assert.equal(buildConfig({ workspaceSecret: 's', apiRegion: 'eu-gcp' }).baseUrl, 'https://eu.example.test/v3');
    assert.equal(buildConfig({ workspaceSecret: 's', apiRegion: 'na-gcp' }).baseUrl, 'http://localhost:5000/v3');
    assert.equal(buildConfig({ workspaceSecret: 's', apiRegion: 'eu-gcp', baseUrl: 'https://x.test/v3' }).baseUrl, 'https://x.test/v3');
  });
});
