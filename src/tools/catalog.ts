import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { type ToolModule, wrapHandler } from './helpers.js';

const QUERY_HELP =
  "What you want to do in a few words, or an exact tool name.";
const DETAIL_HELP = 'names = names only; brief (default) = name and description; schema = full tool definition.';

const DOMAINS = [
  'orgs',
  'clients',
  'agency',
  'leads',
  'tools',
  'variables',
  'kb',
  'testing',
  'clone',
  'conversations',
  'agents',
  'voice',
  'campaigns',
  'channels',
] as const;
const DOMAIN_HELP = `Optional area to favour: ${DOMAINS.join(', ')}.`;

const SearchSchema = z.object({
  query: z.string().min(1).describe(QUERY_HELP),
  detail: z.enum(['names', 'brief', 'schema']).optional().default('brief').describe(DETAIL_HELP),
  limit: z.number().int().min(1).max(50).optional().default(20),
  domain: z.string().optional().describe(DOMAIN_HELP),
});

/** Matched against tool names only: descriptions mention too many other areas to be a useful signal. */
const DOMAIN_HINTS: Record<(typeof DOMAINS)[number], string[]> = {
  orgs: ['orgs_'],
  clients: ['clients_'],
  agency: ['agency_'],
  leads: ['lead'],
  tools: ['agent_tool', 'code_tools', 'tool_sharing', 'mcp_connection'],
  variables: ['agent_variable'],
  kb: ['kb'],
  testing: ['test_agent', 'auto_test', 'interact_with_agent'],
  clone: ['clone_agent'],
  conversations: ['conversation', 'send_channel'],
  agents: ['agent'],
  voice: ['voice', 'twilio', 'sip_', 'outbound_call', 'agent_phone', 'call_'],
  campaigns: ['campaigns'],
  channels: ['channel', 'whatsapp', 'sms', 'email', 'meta_', 'sip_'],
};

const STOPWORDS = new Set(
  'a an the to of in on at for my me i we our you your it its is are be am do does did how can could would should will with and or from this that these those please want need some all any new use using get set via into about'.split(
    ' '
  )
);

/** Words people use for something the catalog names differently. */
const SYNONYMS: Record<string, string[]> = {
  callback: ['callbacks'],
  book: ['schedule'],
  broadcast: ['campaign'],
  kb: ['knowledge'],
  knowledge: ['kb'],
  upload: ['create', 'import'],
  pdf: ['doc', 'document'],
  document: ['doc'],
  file: ['doc', 'pdf'],
  website: ['url'],
  remove: ['delete'],
  text: ['sms'],
  contact: ['lead'],
};

const singular = (word: string) =>
  word.length > 3 ? word.replace(/ies$/, 'y').replace(/([^s])s$/, '$1') : word;

/** Whole words only: names split on "_", text on anything that is not a letter or digit. */
const words = (text: string) =>
  text
    .toLowerCase()
    .replace(/call[\s_-]*backs?\b/g, 'callback')
    .replace(/knowledge[\s_-]*bases?\b/g, 'kb')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map(singular);

function queryTerms(query: string): string[] {
  const all = [...new Set(words(query))];
  const meaningful = all.filter((w) => w.length > 1 && !STOPWORDS.has(w));
  return meaningful.length > 0 ? meaningful : all;
}

/**
 * Rank by how many of the query words a tool covers. Name hits beat description hits, rare words
 * beat common ones, and a synonym counts for a little less than the word itself.
 */
function rank(catalog: Tool[], query: string, domain?: string): Array<{ tool: Tool; score: number }> {
  const indexed = catalog.map((tool) => ({
    tool,
    name: new Set(words(tool.name)),
    text: new Set(words(tool.description || '')),
  }));
  const terms = queryTerms(query).map((term) =>
    [term, ...(SYNONYMS[term] || []).map(singular)].map((word, i) => {
      const found = indexed.filter((t) => t.name.has(word) || t.text.has(word)).length;
      return { word, weight: (i === 0 ? 1 : 0.7) * Math.log(1 + indexed.length / (1 + found)) };
    })
  );
  const hints = domain ? DOMAIN_HINTS[domain as (typeof DOMAINS)[number]] || [domain] : [];

  return indexed
    .map(({ tool, name, text }) => {
      let score = 0;
      let covered = 0;
      for (const variants of terms) {
        const best = Math.max(
          0,
          ...variants.map(({ word, weight }) => weight * (name.has(word) ? 3 : text.has(word) ? 1.5 : 0))
        );
        score += best;
        if (best > 0) covered += 1;
      }
      score *= covered;
      if (hints.some((h) => tool.name.toLowerCase().includes(h))) score = score * 1.5 + 4;
      return { tool, score: Math.round(score * 10) / 10 };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
}

/**
 * Progressive discovery helper — hosts often load every tool schema into context;
 * this lets the model filter the catalog before picking a tool.
 */
export function createSearchCatalogModule(
  getCatalog: () => Tool[]
): ToolModule {
  const tool: Tool = {
    name: 'search_mcp_tools',
    description:
      "Search this server's tools by keyword. detail=schema returns the full input schema with every nested field described; a query that is an exact tool name returns that tool. Does not call the Convocore API.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: QUERY_HELP },
        detail: { type: 'string', enum: ['names', 'brief', 'schema'], description: DETAIL_HELP },
        limit: { type: 'number', maximum: 50, description: 'Most tools to return, 1-50. Default 20.' },
        domain: { type: 'string', description: DOMAIN_HELP },
      },
      required: ['query'],
    },
  };

  return {
    tools: [tool],
    handlers: {
      search_mcp_tools: wrapHandler('search_mcp_tools', async (args) => {
        const v = SearchSchema.parse(args);
        const domain = v.domain?.toLowerCase().trim();
        const catalog = getCatalog();
        const exact = catalog.find((t) => t.name === v.query.trim());
        const scored = exact ? [{ tool: exact, score: 100 }] : rank(catalog, v.query, domain).slice(0, v.limit);

        const matches = scored.map(({ tool: t, score }) => {
          if (v.detail === 'names') return { name: t.name, score };
          if (v.detail === 'schema')
            return {
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
              annotations: (t as any).annotations,
              score,
            };
          return {
            name: t.name,
            description: t.description,
            score,
          };
        });

        return {
          success: true,
          query: v.query,
          domain: domain ?? null,
          detail: v.detail,
          count: matches.length,
          matches,
          tip: 'Call the chosen tool next with its required args. Prefer namespaced tools (orgs_*, leads_*, list_agent_tools) over guessing.',
        };
      }),
    },
  };
}
