/**
 * Domain MCP tool modules — composed into the main server catalog.
 */

import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { agencyModule } from './agency.js';
import { agentExtrasModule } from './agent-extras.js';
import { agentToolsModule } from './agent-tools.js';
import { agentVariablesModule } from './agent-variables.js';
import { callLogsModule } from './call-logs.js';
import { campaignsModule } from './campaigns.js';
import { callOutcomesModule } from './call-outcomes.js';
import { channelsModule } from './channels.js';
import { mcpConnectionsModule } from './mcp-connections.js';
import { createSearchCatalogModule } from './catalog.js';
import { clientsModule } from './clients.js';
import { cloneSendModule } from './clone-send.js';
import { conversationNotesModule } from './conversation-notes.js';
import { customMetricsModule } from './custom-metrics.js';
import { dashboardChannelsModule } from './dashboard-channels.js';
import { dashboardWorkspaceModule } from './dashboard-workspace.js';
import { foldersModule } from './folders.js';
import { createGuideModule } from './guide.js';
import type { ToolHandler, ToolModule } from './helpers.js';
import { kbExtrasModule } from './kb-extras.js';
import { leadGroupsModule } from './lead-groups.js';
import { usageModule } from './usage.js';
import { leadsModule } from './leads.js';
import { orgsModule } from './orgs.js';
import { outboundModule } from './outbound.js';
import { sipNumbersModule } from './sip-numbers.js';
import { sipTrunksModule } from './sip-trunks.js';
import { testingModule } from './testing.js';
import { twilioNumbersModule } from './twilio-numbers.js';
import { followUpsModule } from './follow-ups.js';
import { whatsappModule } from './whatsapp.js';

const BASE_MODULES: ToolModule[] = [
  callOutcomesModule,
  orgsModule,
  agencyModule,
  clientsModule,
  leadsModule,
  agentToolsModule,
  agentVariablesModule,
  testingModule,
  cloneSendModule,
  conversationNotesModule,
  kbExtrasModule,
  whatsappModule,
  followUpsModule,
  channelsModule,
  mcpConnectionsModule,
  campaignsModule,
  callLogsModule,
  outboundModule,
  sipNumbersModule,
  sipTrunksModule,
  twilioNumbersModule,
  customMetricsModule,
  leadGroupsModule,
  foldersModule,
  agentExtrasModule,
  dashboardChannelsModule,
  dashboardWorkspaceModule,
  usageModule,
  createGuideModule(),
];

function mergeModules(modules: ToolModule[]): {
  tools: Tool[];
  handlers: Record<string, ToolHandler>;
} {
  const tools: Tool[] = [];
  const handlers: Record<string, ToolHandler> = {};
  for (const mod of modules) {
    tools.push(...mod.tools);
    Object.assign(handlers, mod.handlers);
  }
  return { tools, handlers };
}

/**
 * Build domain tools + handlers. Pass a getter for the full catalog so
 * search_mcp_tools can search core + domain tools together.
 */
export function buildDomainTools(getFullCatalog: () => Tool[]): {
  tools: Tool[];
  handlers: Record<string, ToolHandler>;
} {
  const searchModule = createSearchCatalogModule(getFullCatalog);
  return mergeModules([...BASE_MODULES, searchModule]);
}

export { BASE_MODULES };
