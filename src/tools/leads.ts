import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { applyListMode, compactLeadsListResult } from '../list-compact.js';
import { getActiveClient } from '../request-context.js';
import { type ToolModule, wrapHandler, ListModeField, ListModeSchemaDescribe } from './helpers.js';
import { cautioned, CONFIRM_PROPERTY, requireConfirm } from './caution.js';
import { toJsonSchema } from './json-schema.js';
import { CrmLeadSchema, ImportLeadSchema } from './lead-schemas.js';

/** GET /agents/{id}/leads and GET /leads both cap a page at 100 leads. */
const MAX_PAGE_SIZE = 100;

const HELP = {
  agentId: 'Agent whose leads these are.',
  leadId: 'For get: the lead id.',
  page: 'For list: page number, from 1.',
  limit: 'For list: leads per page, max 100 (default 10).',
  cursor: 'For list without filters: nextCursor of the previous page.',
  groupName: 'For list / export_filtered: only this lead group.',
  searchTerm: 'For list / export_filtered: text to look for.',
  searchField:
    'Limit searchTerm to one field: userName, userEmail, userPhone, userCompany, userAddress, userWebsite, notes, stage, hotLabel, source, groupName, assignedTo, metric:<key> or captured:<key>. Default: all fields.',
  propertyFilter: 'For list / export_filtered: comma-separated fields that must be filled, e.g. "userEmail,userPhone".',
  leadFilters:
    'For list / export_filtered: JSON string of up to 20 {"field","value"} pairs that must all match (same field names as searchField).',
  timeRange: 'For export / export_filtered. Default all.',
  useAgentLeadsEndpoint: 'Leave unset. true forces the filterable agent leads list.',
  filters: 'For export_filtered: the same filters as an object.',
};

const FiltersSchema = z
  .object({
    groupName: z.string().describe('Only this lead group.').optional(),
    searchTerm: z.string().describe('Text to look for.').optional(),
    searchField: z.string().describe(HELP.searchField).optional(),
    propertyFilter: z.string().describe(HELP.propertyFilter).optional(),
    leadFilters: z
      .array(
        z.object({
          field: z.string().min(1).describe('Field name (same as searchField).'),
          value: z.string().min(1).describe('Text the field must contain.'),
        })
      )
      .max(20)
      .describe('Conditions that must all match.')
      .optional(),
    tags: z.array(z.string()).max(20).describe('Leads carrying at least one of these tags.').optional(),
    timeRange: z.enum(['all', 'last30days']).describe('Default all.').optional(),
  })
  .strict();

const LeadsReadSchema = z
  .object({
    action: z.enum(['list', 'get', 'export', 'export_filtered']),
    agentId: z.string(),
    mode: ListModeField,
    leadId: z.string().optional(),
    page: z.number().int().positive().optional(),
    limit: z
      .number()
      .int()
      .positive()
      .transform((n) => Math.min(n, MAX_PAGE_SIZE))
      .optional(),
    cursor: z.string().optional(),
    groupName: z.string().optional(),
    searchTerm: z.string().optional(),
    searchField: z.string().optional(),
    propertyFilter: z.string().optional(),
    leadFilters: z.string().optional(),
    timeRange: z.enum(['all', 'last30days']).optional(),
    useAgentLeadsEndpoint: z.boolean().optional(),
    filters: FiltersSchema.optional(),
  })
  .superRefine((v, ctx) => {
    if (v.action === 'get' && !v.leadId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'leadId is required for action=get',
        path: ['leadId'],
      });
    }
  });

const LeadsWriteSchema = z
  .object({
    action: z.enum([
      'create',
      'update',
      'delete',
      'import_bulk',
      'magic_import',
      'clear_all',
      'delete_group',
      'delete_many',
    ]),
    agentId: z.string(),
    leadId: z.string().optional(),
    leadIds: z.array(z.string()).optional(),
    lead: CrmLeadSchema.optional(),
    leads: z.array(ImportLeadSchema).optional(),
    confirm: z.boolean().optional(),
    rawText: z.string().optional(),
    leadGroupId: z.string().optional(),
    groupId: z.string().optional(),
    additionalInstructions: z.string().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.action === 'create' && !v.lead) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'lead is required for action=create',
        path: ['lead'],
      });
    }
    if (v.action === 'update') {
      if (!v.leadId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'leadId is required for action=update',
          path: ['leadId'],
        });
      }
      if (!v.lead) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'lead is required for action=update',
          path: ['lead'],
        });
      }
    }
    if (v.action === 'delete' && !v.leadId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'leadId is required for action=delete',
        path: ['leadId'],
      });
    }
    if (v.action === 'delete_many' && (!v.leadIds || v.leadIds.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'leadIds is required for action=delete_many',
        path: ['leadIds'],
      });
    }
    if (v.action === 'import_bulk' && (!v.leads || v.leads.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'leads array is required for action=import_bulk',
        path: ['leads'],
      });
    }
    if (v.action === 'magic_import' && !v.rawText) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'rawText is required for action=magic_import',
        path: ['rawText'],
      });
    }
    if (v.action === 'delete_group' && !v.groupId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'groupId is required for action=delete_group',
        path: ['groupId'],
      });
    }
  });

const tools: Tool[] = [
  {
    name: 'leads_read',
    description:
      'Read CRM leads for an agent. Actions: list, get, export, export_filtered. ' +
      'For action=list, default mode=compact (id/name/email/phone/ts — no metaData blobs). Use mode=full only when you need complete lead objects; prefer action=get for one lead. ' +
      'Does not create/update — use leads_write. Not for client accounts (clients_read).',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'export', 'export_filtered'] },
        agentId: { type: 'string', description: HELP.agentId },
        mode: { type: 'string', enum: ['compact', 'full'], description: ListModeSchemaDescribe },
        leadId: { type: 'string', description: HELP.leadId },
        page: { type: 'number', description: HELP.page },
        limit: { type: 'number', description: HELP.limit },
        cursor: { type: 'string', description: HELP.cursor },
        groupName: { type: 'string', description: HELP.groupName },
        searchTerm: { type: 'string', description: HELP.searchTerm },
        searchField: { type: 'string', description: HELP.searchField },
        propertyFilter: { type: 'string', description: HELP.propertyFilter },
        leadFilters: { type: 'string', description: HELP.leadFilters },
        timeRange: { type: 'string', enum: ['all', 'last30days'], description: HELP.timeRange },
        useAgentLeadsEndpoint: { type: 'boolean', description: HELP.useAgentLeadsEndpoint },
        filters: { ...toJsonSchema(FiltersSchema), description: HELP.filters },
      },
      required: ['action', 'agentId'],
    },
  },
  {
    name: 'leads_write',
    description:
      'Create/update/delete/import CRM leads. Actions: create, update, delete, delete_many, import_bulk, magic_import, clear_all, delete_group. clear_all deletes every lead on the agent; clear_all, delete_group and delete_many need confirm=true.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'create',
            'update',
            'delete',
            'delete_many',
            'import_bulk',
            'magic_import',
            'clear_all',
            'delete_group',
          ],
        },
        agentId: { type: 'string', description: HELP.agentId },
        leadId: { type: 'string', description: 'For update / delete: the lead id.' },
        leadIds: { type: 'array', items: { type: 'string' }, description: 'For delete_many: lead ids.' },
        lead: {
          ...toJsonSchema(CrmLeadSchema),
          description: 'For create / update (only the fields to change). Uses name / email / phone, not userName etc.',
        },
        leads: {
          type: 'array',
          items: toJsonSchema(ImportLeadSchema),
          description: 'For import_bulk: the leads to add. Uses userName / userEmail / userPhone.',
        },
        rawText: { type: 'string', description: 'For magic_import: pasted text to extract leads from with AI.' },
        leadGroupId: { type: 'string', description: 'For magic_import: lead group to put the leads in.' },
        groupId: { type: 'string', description: 'For delete_group: name of the group whose leads are deleted.' },
        additionalInstructions: { type: 'string', description: 'For magic_import: how to read the text.' },
        confirm: CONFIRM_PROPERTY,
      },
      required: ['action', 'agentId'],
    },
  },
];

export const leadsModule: ToolModule = {
  tools: cautioned(tools, 'leads_write'),
  handlers: {
    leads_read: wrapHandler('leads_read', async (args) => {
      const v = LeadsReadSchema.parse(args);
      const client = getActiveClient();
      switch (v.action) {
        case 'list': {
          const useAgent =
            v.useAgentLeadsEndpoint !== false &&
            Boolean(
              v.groupName ||
                v.searchTerm ||
                v.searchField ||
                v.propertyFilter ||
                v.leadFilters ||
                v.useAgentLeadsEndpoint === true ||
                // The legacy list only pages by cursor.
                ((v.page ?? 1) > 1 && !v.cursor)
            );
          const raw =
            useAgent || v.useAgentLeadsEndpoint === true
              ? await client.listAgentLeads(v.agentId, {
                  page: v.page,
                  limit: v.limit,
                  groupName: v.groupName,
                  searchTerm: v.searchTerm,
                  searchField: v.searchField,
                  propertyFilter: v.propertyFilter,
                  leadFilters: v.leadFilters,
                })
              : await client.listLeads({
                  agentId: v.agentId,
                  page: v.page,
                  limit: v.limit,
                  cursor: v.cursor,
                });
          return applyListMode(v.mode, raw, compactLeadsListResult);
        }
        case 'get':
          return client.getLead(v.leadId!, v.agentId);
        case 'export':
          return client.exportAgentLeads(v.agentId, { timeRange: v.timeRange });
        case 'export_filtered':
          return client.exportFilteredAgentLeads(v.agentId, {
            ...(v.filters || {}),
            ...(v.groupName ? { groupName: v.groupName } : {}),
            ...(v.searchTerm ? { searchTerm: v.searchTerm } : {}),
            ...(v.searchField ? { searchField: v.searchField } : {}),
            ...(v.propertyFilter ? { propertyFilter: v.propertyFilter } : {}),
            // The export endpoint takes the filters as an array, the list endpoint as a JSON string.
            ...(v.leadFilters ? { leadFilters: JSON.parse(v.leadFilters) } : {}),
            ...(v.timeRange ? { timeRange: v.timeRange } : {}),
          });
      }
    }),
    leads_write: wrapHandler('leads_write', async (args) => {
      const v = LeadsWriteSchema.parse(args);
      const client = getActiveClient();
      if (v.action === 'clear_all' || v.action === 'delete_group' || v.action === 'delete_many') {
        requireConfirm(v.action, v.confirm);
      }
      switch (v.action) {
        case 'create':
          return client.createLead({
            ...v.lead!,
            agentId: v.agentId,
          });
        case 'update':
          return client.updateLead(v.leadId!, v.agentId, v.lead!);
        case 'delete':
          return client.deleteLead(v.leadId!, v.agentId);
        case 'delete_many':
          return client.deleteAgentLeads(v.agentId, v.leadIds!);
        case 'import_bulk':
          return client.importAgentLeadsBulk(v.agentId, v.leads!);
        case 'magic_import':
          return client.magicImportLeads(v.agentId, {
            rawText: v.rawText!,
            leadGroupId: v.leadGroupId,
            additionalInstructions: v.additionalInstructions,
          });
        case 'clear_all':
          return client.deleteAllAgentLeads(v.agentId);
        case 'delete_group':
          return client.deleteLeadsByGroup(v.agentId, v.groupId!);
      }
    }),
  },
};
