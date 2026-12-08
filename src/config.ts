/**
 * Configuration management for Convocore MCP Server
 */

import { ConvocoreConfig } from './types.js';

export type ConvocoreConfigOptions = {
  workspaceSecret: string;
  apiRegion?: 'eu-gcp' | 'na-gcp';
  baseUrl?: string;
  interactWsUrl?: string;
  workspaceId?: string;
  extraApiHeaders?: Record<string, string>;
  clientScoped?: boolean;
};

export function buildConfig(options: ConvocoreConfigOptions): ConvocoreConfig {
  const apiRegion = (options.apiRegion || process.env.CONVOCORE_API_REGION || 'eu-gcp') as
    | 'eu-gcp'
    | 'na-gcp';
  // Per-region overrides win over the global one, so one hosted instance can send NA to one
  // backend (for example the new stack) while EU keeps its default host.
  const regionBaseUrlEnv =
    apiRegion === 'na-gcp'
      ? process.env.CONVOCORE_API_BASE_URL_NA
      : process.env.CONVOCORE_API_BASE_URL_EU;
  const baseUrlOverride =
    options.baseUrl || regionBaseUrlEnv?.trim() || process.env.CONVOCORE_API_BASE_URL;
  const interactWsUrlOverride =
    options.interactWsUrl || process.env.CONVOCORE_INTERACT_WS_URL || undefined;
  const workspaceId =
    options.workspaceId?.trim() ||
    process.env.CONVOCORE_WORKSPACE_ID?.trim() ||
    undefined;

  const baseUrl =
    baseUrlOverride ||
    (apiRegion === 'na-gcp'
      ? 'https://na-gcp-api.vg-stuff.com/v3'
      : 'https://eu-gcp-api.vg-stuff.com/v3');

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

export function getConfig(): ConvocoreConfig {
  const workspaceSecret = process.env.WORKSPACE_SECRET;

  if (!workspaceSecret) {
    throw new Error('WORKSPACE_SECRET environment variable is required');
  }

  return buildConfig({ workspaceSecret });
}

