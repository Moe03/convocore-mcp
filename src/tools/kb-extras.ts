import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { getActiveClient } from '../request-context.js';
import { type ToolModule, wrapHandler } from './helpers.js';
import { cautioned, CONFIRM_PROPERTY, requireConfirm } from './caution.js';

// vector / vectorDb / defaultDimension / with_vector are accepted but not advertised: a model cannot produce embeddings.
const SearchSchema = z
  .object({
    agentId: z.string(),
    searchQuery: z.string().trim().min(1).optional(),
    vector: z.array(z.number()).min(1).optional(),
    vectorDb: z.string().optional(),
    defaultDimension: z.number().optional(),
    max_chunks: z.number().min(1).max(10).optional().default(3),
    similarity_threshold: z.number().min(0).max(1).optional(),
    with_payload: z.boolean().optional(),
    with_vector: z.boolean().optional(),
  })
  .refine((v) => Boolean(v.searchQuery || v.vector), {
    message: 'searchQuery is required',
    path: ['searchQuery'],
  });

const BulkDeleteSchema = z.object({
  agentId: z.string(),
  docIds: z.array(z.string()).min(1),
  confirm: z.boolean().optional(),
});

const BulkCreateSchema = z.object({
  agentId: z.string(),
  docs: z
    .array(
      z.object({
        name: z.string(),
        sourceType: z.enum(['doc', 'url', 'sitemap']).optional(),
        content: z.string().optional(),
        urls: z.array(z.string()).optional(),
        tags: z.array(z.string()).optional(),
        metadata: z
          .object({ description: z.string().optional() })
          .passthrough()
          .optional(),
      })
    )
    .min(1)
    .max(20),
});

const CreateImageSchema = z.object({
  agentId: z.string(),
  images: z
    .array(
      z.object({
        sourceUrl: z.string().optional(),
        data: z.string().optional(),
        mimeType: z.string().optional(),
      })
    )
    .min(1)
    .max(30),
  targetDocName: z.string().min(1),
  autoCaption: z.boolean().optional(),
  tags: z.array(z.string()).optional(),
});

const QuotaSchema = z.object({
  workspaceId: z.string().optional(),
});

const tools: Tool[] = [
  {
    name: 'search_kb_docs',
    description:
      'Semantic/vector search over an agent knowledge base (POST .../kb/search). Prefer this to list_kb_docs when looking for content by meaning. For CRUD use create_kb_doc / get_kb_doc / patch_kb_doc.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Agent whose knowledge base to search.' },
        searchQuery: { type: 'string', description: 'What to look for, in natural language.' },
        max_chunks: {
          type: 'number',
          description: 'How many chunks to return, 1-10. Prefer a small number. Default 3.',
        },
        similarity_threshold: { type: 'number', description: 'Drop matches scoring below this, 0-1. Default 0.' },
        with_payload: { type: 'boolean', description: 'Include the chunk text and metadata. Default true.' },
      },
      required: ['agentId', 'searchQuery'],
    },
  },
  {
    name: 'bulk_delete_kb_docs',
    description:
      'Delete many KB documents in one call (POST .../kb/delete). Prefer over looping delete_kb_doc. Destructive and irreversible. Needs confirm=true.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Agent that owns the documents.' },
        docIds: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'Ids of the documents to delete.' },
        confirm: CONFIRM_PROPERTY,
      },
      required: ['agentId', 'docIds', 'confirm'],
    },
  },
  {
    name: 'bulk_create_kb_docs',
    description:
      'Create up to 20 KB documents in one request. For many website URLs prefer create_kb_from_urls. For a single doc use create_kb_doc.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Agent to add the documents to.' },
        docs: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          description: 'The documents to create.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Document title.' },
              sourceType: { type: 'string', enum: ['doc', 'url', 'sitemap'], description: 'Default doc (text in content).' },
              content: { type: 'string', description: 'For sourceType=doc: the text.' },
              urls: { type: 'array', items: { type: 'string' }, description: 'For url / sitemap: pages to read.' },
              tags: { type: 'array', items: { type: 'string' }, description: 'Labels for filtering.' },
              metadata: {
                type: 'object',
                properties: { description: { type: 'string', description: 'What the document is about.' } },
                description: 'Extra document information.',
              },
            },
            required: ['name'],
          },
        },
      },
      required: ['agentId', 'docs'],
    },
  },
  {
    name: 'create_kb_image',
    description:
      'Upload images into the agent KB (optional autoCaption). Backup after you already looked at the photos and labeled the photos in the system prompt — not a substitute for looking at them.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Agent to add the images to.' },
        images: {
          type: 'array',
          minItems: 1,
          maxItems: 30,
          description: 'Each image needs sourceUrl or data.',
          items: {
            type: 'object',
            properties: {
              sourceUrl: { type: 'string', description: 'Public URL of the image.' },
              data: { type: 'string', description: 'Image bytes as base64, instead of sourceUrl.' },
              mimeType: { type: 'string', description: 'With data: e.g. image/png.' },
            },
          },
        },
        targetDocName: { type: 'string', description: 'KB document that lists the images; created or updated.' },
        autoCaption: { type: 'boolean', description: 'Caption the images with AI. Default true.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Labels for filtering.' },
      },
      required: ['agentId', 'images', 'targetDocName'],
    },
  },
  {
    name: 'get_kb_quota',
    description:
      'Get workspace KB document quota usage (GET /workspace/kb-docs/quota). Optional workspaceId; defaults to the authenticated workspace.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: { workspaceId: { type: 'string', description: 'Defaults to the authenticated workspace.' } },
    },
  },
];

export const kbExtrasModule: ToolModule = {
  tools: cautioned(tools, 'bulk_delete_kb_docs'),
  handlers: {
    search_kb_docs: wrapHandler('search_kb_docs', async (args) => {
      const v = SearchSchema.parse(args);
      const { agentId, ...body } = v;
      return getActiveClient().searchKBDocs(agentId, body);
    }),
    bulk_delete_kb_docs: wrapHandler('bulk_delete_kb_docs', async (args) => {
      const v = BulkDeleteSchema.parse(args);
      requireConfirm('bulk_delete_kb_docs', v.confirm);
      return getActiveClient().bulkDeleteKBDocs(v.agentId, v.docIds);
    }),
    bulk_create_kb_docs: wrapHandler('bulk_create_kb_docs', async (args) => {
      const v = BulkCreateSchema.parse(args);
      return getActiveClient().bulkCreateKBDocs(v.agentId, v.docs);
    }),
    create_kb_image: wrapHandler('create_kb_image', async (args) => {
      const v = CreateImageSchema.parse(args);
      return getActiveClient().createKBImages(v.agentId, {
        images: v.images,
        targetDocName: v.targetDocName,
        autoCaption: v.autoCaption,
        tags: v.tags,
      });
    }),
    get_kb_quota: wrapHandler('get_kb_quota', async (args) => {
      const v = QuotaSchema.parse(args ?? {});
      return getActiveClient().getKBQuota(v.workspaceId);
    }),
  },
};
