/**
 * Configuration management for Convocore MCP Server
 */

import { ConvocoreConfig } from './types.js';
import { resolveApiRegion } from './region-detect.js';

export type ConvocoreConfigOptions = {
  workspaceSecret: string;
  apiRegion?: 'eu-gcp' | 'na-gcp';
  baseUrl?: string;
  interactWsUrl?: string;
  workspaceId?: string;
  extraApiHeaders?: Record<string, string>;
  clientScoped?: boolean;
};

/** API base URL of a region. */
export function regionBaseUrl(apiRegion: 'eu-gcp' | 'na-gcp'): string {
  return apiRegion === 'na-gcp' ? 'https://na-gcp-api.vg-stuff.com/v3' : 'https://eu-gcp-api.vg-stuff.com/v3';
}

export function buildConfig(options: ConvocoreConfigOptions): ConvocoreConfig {
  const apiRegion = (options.apiRegion || process.env.CONVOCORE_API_REGION || 'eu-gcp') as
    | 'eu-gcp'
    | 'na-gcp';
  const baseUrlOverride = options.baseUrl || process.env.CONVOCORE_API_BASE_URL;
  const interactWsUrlOverride =
    options.interactWsUrl || process.env.CONVOCORE_INTERACT_WS_URL || undefined;
  const workspaceId =
    options.workspaceId?.trim() ||
    process.env.CONVOCORE_WORKSPACE_ID?.trim() ||
    undefined;

  const baseUrl = baseUrlOverride || regionBaseUrl(apiRegion);

  return {
    workspaceSecret: options.workspaceSecret,
    apiRegion,
    baseUrl,
    interactWsUrl: interactWsUrlOverride || undefined,
    workspaceId,
    extraApiHeaders: options.extraApiHeaders,
    ...(options.clientScoped ? { clientScoped: true } : {}),
  };
}

/** CONVOCORE_API_REGION as an API region ("na-gcp"/"na", "eu-gcp"/"eu"), or undefined when unset or unknown. */
export function envApiRegion(value = process.env.CONVOCORE_API_REGION): 'eu-gcp' | 'na-gcp' | undefined {
  const v = (value || '').trim().toLowerCase();
  if (v === 'na-gcp' || v === 'na') return 'na-gcp';
  if (v === 'eu-gcp' || v === 'eu') return 'eu-gcp';
  return undefined;
}

/**
 * Stdio / npx config from WORKSPACE_SECRET. The region is CONVOCORE_API_REGION when set, else the region that owns
 * the secret (detected like the hosted MCP, see region-detect.ts): never a silent EU default, which ran an NA
 * workspace's every call on the EU API. Throws RegionDetectionError when the region cannot be determined.
 */
export async function getConfig(): Promise<ConvocoreConfig> {
  const workspaceSecret = process.env.WORKSPACE_SECRET?.trim();

  if (!workspaceSecret) {
    throw new Error('WORKSPACE_SECRET environment variable is required');
  }

  const apiRegion = await resolveApiRegion(workspaceSecret, envApiRegion());
  return buildConfig({ workspaceSecret, apiRegion });
}
