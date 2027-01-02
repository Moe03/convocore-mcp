/**
 * get_guide: the workflow playbooks, loaded on demand.
 *
 * MCP clients cut server instructions at about 2000 characters, so only the hard rules live in
 * src/mcp-server-instructions.ts. Everything else is here. Keep one statement per line: gray-label
 * sessions drop every line that names a tool they do not have.
 */

import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { buildWidgetEmbedSnippet } from '../mcp-server-instructions.js';
import { READ_ANNOTATIONS, type ToolModule, wrapHandler } from './helpers.js';

type Context = {
  /** The transport has the local file tools (stdio only; the hosted server hides them). */
  fileTools: boolean;
  /** Gray-label client connection. */
  client: boolean;
};

type Topic = {
  description: string;
  /** Offered on gray-label client connections. */
  client?: boolean;
  /** Needs the local file tools. */
  needsFileTools?: boolean;
  body: (context: Context) => string;
};

/** How to actually see a scraped photo, which depends on the transport. */
function lookAtPhoto({ fileTools }: Context): string {
  return fileTools
    ? 'Call `read_image` with `url` on every high-value photo (products, rooms, treatments, devices, properties, before/after, team) and describe what you actually see. If it fails for a URL, drop that URL.'
    : 'Look at every high-value photo (products, rooms, treatments, devices, properties, before/after, team) with your own image viewing. If you cannot view it, do not invent a caption: use it only when the page text clearly identifies it, and tell the user the photos were not visually checked.';
}

const VOICE_EMBED = `
## Voice-only embed (React / Next.js)
Use this when the user wants a custom voice UI with no chat widget; the widget embed is for text chat.
\`get_website_embed_code\` with mode \`voice-react\` returns the example.
Package: \`pnpm install @tixae-labs/web-sdk@latest\`. Needs WebRTC. Same \`agentId\` and \`region\` as the widget.
\`new WebCall()\`, \`await voice.init({ agentId, region })\`, \`voice.startCall()\` / \`voice.endCall()\`.
Events: \`call-start\`, \`final_transcript\`, \`conversation-update\`, \`call-ended\`, \`error\`. \`init()\` accepts \`options.messagesHistory\` to seed earlier messages.`;

const NEW_AGENT_MODEL = `

## Chat model for new agents
Default: \`claude-haiku-4-5-20251001\` (Claude Haiku 4.5) on \`vg_defaultModel\` and \`nodes[0].llmConfig.modelId\`.
Do not pick another model (GPT-5.6 Luna, DeepSeek, gpt-4o, gpt-4o-mini, GPT-4.1, GLM-5 ...) unless the user asks.
Only if Haiku 4.5 is unavailable on the plan, use \`deepseek-ai/DeepSeek-V4-Flash\` and tell the user which model the agent ended on.`;

const TOPICS = {
  agent_links: {
    description: 'The public "try the agent" demo link: exact URL pattern and wrong patterns.',
    client: true,
    body: () => `# Try-it (prototype) link
After creating or fetching an agent, always give the user a clickable prototype URL.
Pattern: \`https://app.convocore.ai/{region}/prototype/{agentId}\`.
\`region\` is \`eu\` or \`na\` (API region \`eu-gcp\` = \`eu\`, \`na-gcp\` = \`na\`).
Example: \`https://app.convocore.ai/eu/prototype/6TUWPdhWvPPssnca5z78\`.
Tool responses include \`prototypeUrl\` / \`tryItUrl\` when available: copy that exact URL, do not rebuild it.
Never use \`https://app.convocore.ai/agents/...\`, \`/app/agents/...\` or a dashboard edit URL as the try-it link.`,
  },

  website_embed: {
    description: 'Put an agent on a website: embed code, widget modes, VG_CONFIG options, voice-only React SDK.',
    client: true,
    body: ({ client }) => `# Website embed
When the user asks to deploy, embed or add the agent to a site, or "where is the code": call \`get_website_embed_code\` (agentId + mode) and paste the returned \`html\` in your reply. That IS the deployment code.
If you do not know the agent ID, call \`list_agents\` first.
Do not send the user to the dashboard Channels or Deployment tab or to platform docs instead, and do not answer with only the options and no script.
Shopify / WordPress / Wix / Webflow need only one line: paste the snippet before \`</body>\`.
The tool fills in the agent ID and region. Never leave placeholders in the snippet you give the user.
The \`integrate_website_widget\` prompt (\`agentId\`, optional \`mode\`) also returns a filled-in snippet.

## Modes
| User wants | mode | render | modalMode | container size |
|---|---|---|---|---|
| Floating bubble bottom-right (default) | popup-bottom-right | bottom-right | omit | 0 x 0 |
| Floating bubble bottom-left | popup-bottom-left | bottom-left | omit | 0 x 0 |
| Chat inside a box on the page | full-width | full-width | omit | set it, e.g. 500px x 500px |
| Centre modal overlay | modal | bottom-right | true | 0 x 0 |

## Snippet shape (for reference; prefer the tool output)
\`\`\`html
${buildWidgetEmbedSnippet({ agentId: 'AGENT_ID', region: 'eu' })}
\`\`\`
\`<div id="VG_OVERLAY_CONTAINER">\` is the required mount point.
Optional \`VG_CONFIG\` fields, mention only if relevant: \`user: { name, email, phone }\` (pre-fill visitor info), \`userID\` (stable visitor id from their auth), \`autostart: true\` (open with the proactive greeting), extra \`stylesheets\` URLs.
\`defer\` on the script delays loading until the HTML is parsed; removing it loads the widget sooner but can slow the page.
Give a full HTML page only when the user needs a standalone test page.
The white-label CDN (\`cdn.yourcompany.com\`) is a paid add-on; the default is \`cdn.convocore.ai\`.
${client ? '' : VOICE_EMBED}`,
  },

  website_agent: {
    description: 'Full pipeline for "create an agent for this website": scrape, prompt, create, knowledge base, lead capture, tests.',
    body: (context) => `# Create an agent for a website
Run all phases end to end. A single homepage scrape plus a short prompt is not enough.

## 1. Discover and scrape
Scrape the homepage with \`scrape_url\` (\`mode: "scrape"\`) for title, colours, favicon and text.
Find more pages from internal links, \`/sitemap.xml\` and common paths (about, services, pricing, products, contact, blog, FAQ).
Scrape at least 10 distinct pages with \`useProxy=false\` before writing the prompt. Run scrapes in parallel when safe.
If a page is blocked, ask the user before using the proxy (see topic \`scraping\`).
Extract the brand: primary hex colour (\`primaryColor\`), logo or favicon (\`widgetImageUrl\`), tone, languages, CTAs, audience.

## 2. Check the images (mandatory)
Filename, alt text and a URL are not understanding.
Collect gallery / product / room / treatment / team images; skip tracking pixels, sprites and tiny icons.
Run \`scrape_url\` \`mode: "check"\` on them and keep only ok responses with an image content type.
${lookAtPhoto(context)}
Put a labeled image catalog in the prompt: exact URL plus a one-line caption of what the photo shows.
Cards and carousels may use only those URLs. Never list unlabeled URLs, never invent image URLs, never use the logo as a product photo.
\`create_kb_image\` (\`autoCaption: true\`) is an optional backup for retrieval; it does not replace checking the photos.

## 3. Write a long systemPrompt (primary knowledge)
Who the business is, what it sells, who it serves, geography.
Products / services / room or item categories with specifics from the scraped pages.
The labeled image catalog.
Indicative pricing only when scraped; never invent per-item or per-date rates. For dynamic rates, state honest "from" prices with a booking link, or wire a live rates API as an agent tool.
Tone, language rules, what to do and never do.
Lead capture / form behaviour and anti-repetition (the template appends standard clauses).
Knowledge boundaries and the built-in web-search fallback.
Do not rely on the knowledge base alone: the prompt is the source of truth.

## 4. Create
Call \`create_agent_from_template\` with \`title\`, the full \`systemPrompt\`, \`primaryColor\`, \`widgetImageUrl\`, \`sourceUrl\`, \`ownerNotifyEmails\` (sales inbox) and voice as needed.
It enables auto RAG, forms with notify, funnelConfig with leadCollectionRules, standard prompt clauses, Claude Haiku 4.5 and the built-in \`web-search\` tool (\`attachWebSearchTool=false\` to leave it out).
Give the user \`prototypeUrl\` right away and note \`modelIdUsed\` and \`webSearchTool\` from the response.
Non-sales agents (registration, internal, support only): pass \`leadCapture=false\` and \`appendStandardPromptClauses=false\`.

## 5. Knowledge base
\`create_kb_from_urls\` or a sitemap document, then poll \`list_kb_docs\` until ready (topic \`knowledge_base\`).
If the business has a public rates or availability API, add it with \`create_agent_tool\`.

## 6. Lead capture and tests
Commercial sites need the lead path in topic \`funnel_leads\`.
Run the 8-12 turn protocol in topic \`testing\`, including a card with a real labeled photo.
Report a short test transcript summary and the \`prototypeUrl\`. The agent is not done until this passes.`,
  },

  prompt_editing: {
    description: 'Change what an agent says or how it is configured safely: main prompt, nodes, models, backups, cloning, audit log.',
    client: true,
    body: ({ client }) => `# Editing an agent
Call \`get_agent\` when unsure of the current config.
Agents made through this server are node-based (\`enableNodes=true\`). The main prompt is \`nodes[0].instructions\` (the start node).
Write it with \`systemPrompt\` on \`update_agent\`.
\`create_agent\` and \`create_agent_from_template\` take the same \`systemPrompt\`.
Never send \`enableNodes\`, \`vg_instructions\` or \`vg_systemPrompt\`; the API rejects the last two. Read \`vg_instructions\` only on a very old agent with no nodes.
Prefer \`patch_agent_prompt\` (\`old_string\` to \`new_string\`, target \`auto\`) over full rewrites.
If \`get_agent\` shows an empty prompt, do not surgical-patch: send the full prompt with \`update_agent\` + \`systemPrompt\`.
Omit \`nodes\` on unrelated updates (title, UI flags, funnel, model).
Partial \`nodes\` are merged by id: use the full ids from \`get_agent\`. A new node needs id, name and non-empty instructions.
\`toolsIds\` in a patch are only added; pass \`allowRemoveTools=true\` to detach tools.
\`ownerID\` (the workspace ID) is read-only.
\`proactiveMessage\` holds the greeting bubble text.
Wrong language: check \`lang\`, the voice \`language\` and the main prompt, not only the embed script.
Before a large edit: \`agent_backups_write\` action=create. To undo: \`agent_backups_read\`, then \`agent_backups_write\` restore or revert_prompt.
Who changed this agent: \`get_agent_audit_log\`.
Clone: \`clone_agent\` (overrides + carryOver), not \`import_agent\` or the template. Then set \`funnelConfig.notificationRules.recipients\` again; clones do not inherit them.
Prefer \`create_agent_from_template\` for new chat + voice agents; raw \`create_agent\` is for advanced control.${client ? '' : NEW_AGENT_MODEL}`,
  },

  knowledge_base: {
    description: 'Add, edit, search and audit knowledge base documents, and fix "the agent ignores its KB".',
    client: true,
    body: () => `# Knowledge base
Uploading documents is not enough: node agents need \`nodes[0].kb.enabled: true\` for automatic retrieval.
The template and start nodes set this by default (\`enableAutoRag\`, \`maxChunks=3\`, \`smartSearch\`, \`searchOnStart\`).
Keep \`maxChunks\` at 3 and \`vgOptions.maxChunkSize\` at 512 characters unless the user asks; more floods the model and burns credits.
Write manual content as short sections (a heading plus a few sentences), not one blob.
Also put every critical fact (pricing, offerings, policies, contacts, categories, image URLs) in the system prompt; the KB is a second layer.
"Agent says I don't know": confirm \`nodes[0].kb.enabled\`, patch the missing facts into the prompt, re-test the fact question with \`interact_with_agent\`.
Many web pages: \`create_kb_from_urls\` (max 50 URLs). Do not scrape and paste into \`create_kb_doc\`.
Whole site: \`create_kb_doc\` with \`sourceType=sitemap\`, \`sitemapUrl\`, \`maxPages\`, \`scrapeContent=true\`.
Single or manual: \`create_kb_doc\` (\`url\` / \`urls[]\` with scrape, or \`doc\` for raw text you already have).
Also: \`bulk_create_kb_docs\` (max 20), \`create_kb_image\`, \`get_kb_quota\`, \`search_kb_docs\` (by meaning), \`bulk_delete_kb_docs\`, \`get_kb_docs_bulk\` (max 30).
\`refreshRate\` is \`3d\`, \`7d\` or \`never\`.
Scraping is asynchronous: poll \`list_kb_docs\` / \`get_kb_doc\` for status.
Change one section of a big document: \`get_kb_doc\`, then \`patch_kb_doc\`.`,
  },

  scraping: {
    description: 'Read web pages and whole websites, check links and images, and use the expensive proxy.',
    client: true,
    body: (context) => `# Scraping
\`scrape_url\` \`mode: "scrape"\` reads one page (text, colours, favicon, images). \`mode: "check"\` pings links and images.
To crawl a site you are the crawler: scrape the start page, read its links, then scrape the pages that matter. There are no crawler-job tools.
This is for you. An agent that must read live pages while it chats uses its own built-in \`web-search\` tool: topic \`live_web_data\`.
To load pages into a knowledge base use \`create_kb_from_urls\`, not scrape.
Default \`useProxy=false\` (about 1 credit per page).
If a page is blocked, ask the user first: the proxy costs about 60 workspace credits per page.
Only after a yes, call with \`useProxy: true\` and \`confirmExpensiveProxy: true\`. Never turn it on silently.
Before using scraped images: check the URLs, then look at them.
${lookAtPhoto(context)}`,
  },

  live_web_data: {
    description: 'Agents that answer with live web data: hotel prices and availability, stock, news, any public page. Built-in web-search tool, no key.',
    client: true,
    body: () => `# Live web data in an agent
Every agent can read live public pages with the built-in tool \`web-search\` (the model sees it as \`web_search\`).
It opens ONE full https URL per call and returns the whole page as text. It runs JavaScript pages such as Booking.com.
It needs no API key, no variable and no custom HTTP tool. Never build crawler or scraper tools for this.
It does not take keywords. The prompt has to tell the agent which URL to open and how to fill it in.
It costs the workspace about 10 credits a page and at least 50 for Booking.com; the same URL within 5 minutes costs 10.

## Set it up
1. \`create_agent_from_template\` and \`create_agent\` attach it to the start node. Existing agent: \`update_agent\` with \`nodes: [{ id: "__start__", toolsIds: ["web-search"] }]\`.
2. In the prompt, write the exact URL pattern, the defaults, and "call web-search once for every price question, again when dates or guests change".
3. The prompt must not forbid web search or name other tools for the same job.
4. Test with \`interact_with_agent\` and a real question. The turn must show \`web_search\` in its debug messages. Compare two prices with the page.

## Booking.com pattern
\`https://www.booking.com/hotel/{country}/{hotel-slug}.en-gb.html?checkin=YYYY-MM-DD&checkout=YYYY-MM-DD&group_adults=2&req_adults=2&group_children=1&req_children=1&age=6&no_rooms=1&selected_currency=EGP\`
One \`age=N\` per child; with no children set both children fields to 0 and leave out age.
The result starts with a computed offer list (room, meals, cancellation, TOTAL TO PAY with taxes). Tell the agent to copy totals from those lines and not to calculate.`,
  },

  funnel_leads: {
    description: 'Lead capture, AI funnel and lead scoring, sales email notifications, CRM leads.',
    body: () => `# AI Funnel and leads
The AI Funnel with lead scoring is built into the agent. It is not a custom HTTP webhook.
\`funnelConfig\`: \`enabled\`, \`steps[]\` (id, name, description, condition, points, category), \`notificationRules[]\` (\`type\`: \`score_threshold\` | \`steps_completed\` | \`data_collected\`, \`recipients\`, \`cooldownStrategy\`, optional \`scoreThreshold\` / \`requiredSteps\` / \`requiredFields\`).
\`leadCollectionRules\`: when to save a CRM lead (default: email or phone present).
At runtime the conversation is scored and \`recipients\` are emailed when a rule fires.
New agents: pass \`ownerNotifyEmails\` to \`create_agent_from_template\`.
Existing agents: \`update_agent\` with \`funnelConfig\` (default steps + recipients) and \`leadCollectionRules\`. \`generate_lead_funnel\` drafts one.
Never create a notify-sales HTTP tool with a placeholder \`serverUrl\`, and do not wait for a webhook URL from the customer.
Commercial sites need all of: \`vg_enableUIEngineForms\` with form notify, \`funnelConfig\`, and a prompt that shows the lead form on buying or booking intent and qualifies contact, intent, timeline and offering.
When a visitor gives contact details, also save them with \`leads_write\` action=create.
CRM leads: \`leads_read\` (list, get, export) / \`leads_write\` (create, update, import, magic_import, clear).`,
  },

  testing: {
    description: 'Test an agent: chat turns, the 8-12 turn acceptance protocol, auto tests and HTTP tool tests.',
    client: true,
    body: () => `# Testing
\`interact_with_agent\` runs a real LLM turn and uses credits; use \`isTest: true\`.
With \`uiEngineEnabled: true\` read \`uiEngineSummary\` or \`uiEngineSnapshot\`; \`assistantText\` is often empty.
A new website agent passes an 8-12 turn conversation covering:
1. Greeting.
2. A specific fact that only the prompt or KB holds.
3. A follow-up on the same topic with no verbatim repetition.
4. A comparison of two items.
5. An out-of-scope question (graceful redirect, no hallucination).
6. Buying intent (form or lead path triggers; save contact details with \`leads_write\`).
7. Unknown data (web search fires, or an honest "I don't know").
8. An earlier question rephrased.
9. A card or image using only labeled catalog URLs.
Add \`run_agent_auto_test\` (full / with-tools) when possible. A single-turn smoke test is not enough.
HTTP tools: \`create_agent_tool\` / \`create_agent_variable\`, then \`test_agent_tool_request\`, then \`test_agent_tool\` or \`run_agent_auto_test\`.
Code tools: \`code_tools\` (validate, run, save). Copy a tool to other agents: \`tool_sharing\`.`,
  },

  ui_engine: {
    description: 'Enable and build cards, buttons, carousels, forms, invoices and calendar booking.',
    client: true,
    body: () => `# UI Engine
Call \`get_ui_engine_spec\` before building or validating UI Engine output.
What the agent may show is set on the agent with \`update_agent\` (or when the agent is created):
\`vg_enableUIEngine\`: master switch (cards, choice buttons, carousels, visuals, iframes).
\`vg_enableUIEngineForms\`: form and input.
\`vg_enableUIEngineInvoice\`: invoice cards.
\`vg_enableUIEngineCalendarBooking\`: calendar booking widget.
\`vg_uiEngineChannelConfig\`: per-channel allowlist (\`web\`, \`whatsapp\`, ... each type to boolean).
Optional: \`vg_maxImagesPerCard\`, \`vg_uiEngineFormNotifyConfig\`, \`vg_uiEngineInvoiceConfig\`, \`vg_uiEngineCalendarConfig\`.
Example: \`{ "vg_enableUIEngine": true, "vg_uiEngineChannelConfig": { "web": { "choice": true, "cardV2": true, "form": false } } }\``,
  },

  styling: {
    description: 'Restyle the chat widget with custom CSS (colours, header, bubbles, buttons).',
    client: true,
    body: () => `# Widget styling
Custom looks live in the agent's \`customCSS\`.
1. Call \`get_widget_css_styling_guide\` first (the \`.vg-*\` selector map and rules).
2. Optionally read the current CSS with \`get_agent_custom_css\`.
3. Write CSS following the guide (\`!important\`, compound selectors for icons and text).
4. Save with \`update_agent_custom_css\`: it replaces the whole field, so send the full merged CSS, never a delta.
Wording (button labels, placeholders, greeting) comes from agent config such as \`proactiveMessage\` and the prompt: change it with \`update_agent\`.
Without this server, a hosted \`.css\` URL can be added to \`VG_CONFIG.stylesheets\`.`,
  },

  conversations: {
    description: 'List, audit, analyze, tag and resolve conversations, and send messages into them.',
    client: true,
    body: () => `# Conversations
\`list_conversations\`: compact by default, no message bodies, max 20 per page. For the next page pass \`cursor\` from \`nextCursor\`; do not just raise \`page\`.
Audits: collect IDs, then \`get_conversations_bulk\` (max 50 per call) and analyze summaries and captured variables.
\`query_conversations\` filters on the MCP side (list scan plus bulk get), not SQL; bound it with \`maxScan\`.
Tags: \`conversation_tags\` with \`add\` / \`remove\` (case-insensitive). \`update_conversation\` can only append tags.
Resolve or reopen: \`update_conversation\` with \`conversation: { isResolved: true }\` (or false). There is no separate ticket system.
Deliver a WhatsApp / Messenger / SMS message as the bot: \`send_channel_message\` (does not run the LLM). \`update_conversation_messages\` does not deliver anything.
Custom analytics ("track X"): \`custom_metrics_write\`; results with \`custom_metrics_read\` action=data.
Same customer across channels: \`contacts_read\` / \`contacts_write\`.`,
  },

  listing: {
    description: 'Compact versus full list modes, pagination limits and bulk getters.',
    client: true,
    body: () => `# Listing
Listing tools default to \`mode=compact\` (short fields). Use \`mode=full\` only when you need heavy fields for many rows, never just in case.
| Tool | Compact returns | For one item |
|---|---|---|
| \`list_agents\` / \`search_agents\` | id, title, description, theme, flags, timestamps | \`get_agent\` |
| \`list_conversations\` | id, ts, summary, user, origin | \`get_conversation\` / \`get_conversations_bulk\` |
| \`list_kb_docs\` | id, name, status, urls | \`get_kb_doc\` |
| \`leads_read\` action=list | id, name, email, phone, ts, source | \`leads_read\` action=get |
| \`orgs_read\` list actions | short org / client / agent fields | \`orgs_read\` action=get |
| \`clients_read\` action=list | id, name, email, orgId | \`clients_read\` action=get |
\`list_agents\` compact defaults to \`limit=25\`.
\`search_agents\` may 404 on some workspaces: use \`list_agents\` or \`get_agent\`.
Other read/write tools also take \`mode\`: compact cuts long text and replaces bulky blobs with a size marker; use full only if a value you need was cut.
Usage for many agents: \`get_agent_usage_bulk\` (max 20). KB audits: \`get_kb_docs_bulk\` (max 30).`,
  },

  channels: {
    description: 'Connect and troubleshoot WhatsApp, Messenger, Instagram, SIP, SMS and email channels.',
    body: () => `# Channels
Connect WhatsApp / Messenger / Instagram: \`create_channel_connect_link\`, show the \`url\` (the user signs in with Meta; no dashboard login), and when they say done confirm with \`get_agent_channels\`.
Never claim a channel is connected without that check.
Bot not replying: \`get_agent_channels\`, then \`workspace_read\` action=logs (then log_timeline); Messenger / Instagram: \`meta_pages_read\` check_subscriptions; WhatsApp: \`get_whatsapp_ai_rules\`.
SIP trunks (host + login, several accounts per host): \`sip_trunks_read\` / \`sip_trunks_write\` (verify, create, update, delete). create and update ring a phone the user picks.
SIP / Telnyx numbers: \`sip_numbers_read\` (list, trunks) / \`sip_numbers_write\` (add, assign or move, detach, remove). Call from one with \`start_outbound_call\` using it as from.
SMS numbers: \`sms_numbers_read\` / \`sms_numbers_write\`.
Email channel: \`email_channel_read\` / \`email_channel_write\` (create_domain, user adds DNS records, verify_domain, create_inbox).
Confirm with the user before removing, detaching or reassigning a number or disconnecting a page.`,
  },

  whatsapp: {
    description: 'WhatsApp templates, broadcasts, reply rules, delayed follow-ups and numbers.',
    body: () => `# WhatsApp
Templates and broadcasts: \`whatsapp_templates_read\` / \`whatsapp_templates_write\`, then \`whatsapp_campaigns_write\` (always \`run\` with \`dryRun: true\` first, then confirm with the user).
Meta reviews new or edited templates asynchronously: do not poll the list.
Call \`notifications_read\` action=list at the start of a session and when the user asks about template status (APPROVED / REJECTED / PAUSED with the reason).
Fix rejected templates with \`whatsapp_templates_write\` update, then \`notifications_write\` acknowledge. The workspace owner is also emailed.
When should the AI reply (ignore chats, only some contacts, working hours, pause the bot): \`get_whatsapp_ai_rules\`, then \`update_whatsapp_ai_rules\` or \`update_whatsapp_number_settings\` (\`aiPaused\`, coexistence). This is not a prompt change.
Automatic follow-ups when the customer stops replying (WhatsApp, Instagram, Messenger, Telegram): \`get_follow_ups\`, then \`preview_follow_up\` on a real chat, then \`update_follow_ups\`. The AI writes each message; 1 to 3 steps, default 1 hour and 20 hours after the customer's last message; never later than 23h50 (all channels have a 24h rule). Off by default. Turning it on messages real customers: ask the user first and show the preview. \`list_follow_up_activity\` shows sent, replied and skipped; \`cancel_follow_up\` stops one chat.
Old fixed-text WhatsApp follow-ups (templates, steps at 24h or later) still work: \`get_whatsapp_follow_ups\`, \`update_whatsapp_follow_ups\`. Prefer the new tools. Steps at 24h or later need an APPROVED template (Meta 24h rule).
Number details, voice calling, remove or reassign: \`whatsapp_numbers_read\` / \`whatsapp_numbers_write\`. Analytics: \`whatsapp_numbers_read\`.`,
  },

  integrations: {
    description: 'External MCP servers on an agent, plus Calendar, Sheets, Airtable, Shopify, Gmail and Zoho where the connection allows them.',
    client: true,
    body: () => `# Integrations
Google Calendar / Outlook / Sheets / Airtable / Shopify / Calendly / Zoho / Gmail: \`integrations_read\` all_connections (every connection and which agents use it), then resources, then \`integrations_write\` assign_to_agent.
Verify with \`integrations_read\` agent_integrations (lists problems) and \`integrations_test\` inspect / run.
Never call an integration unsupported before checking \`integrations_read\` all_connections. The first OAuth sign-in is done by the user on the dashboard Integrations page.
Zoho CRM: \`zoho_crm_records_read\` (list, search, COQL, get) / \`zoho_crm_records_write\` (create, update, upsert, delete, add_note; max 100 per call). Field names and picklists: \`integrations_read\` zoho_fields.
Zoho Mail: \`zoho_mail_read\` / \`zoho_mail_write\`; only mailboxes with "Allow MCP access" on (Integrations > Zoho Mail > Manage).

## External MCP servers (Notion, Linear, Atlassian ...)
\`list_mcp_connections\` first: a connected one can be reused with \`attach_mcp_connection\`, no new sign-in.
Otherwise \`create_mcp_connect_link\` with the server URL and \`agentIds\`, show the \`url\` (one Connect button), and after the user says done check \`get_mcp_connection\`. Claim success only when status is \`connected\`.
Status \`needs_reauth\`: create a new link with that \`connectionId\`.
\`detach_mcp_connection\` removes it from one agent; \`delete_mcp_connection\` signs it out everywhere (confirm first).`,
  },

  calls_campaigns: {
    description: 'Outbound calls and SMS, call campaigns and call history.',
    client: true,
    body: () => `# Calls and campaigns
Call or text a number now: \`get_agent_phone\`, then \`start_outbound_call\` / \`send_sms\`. Real and billed: confirm the number with the user first.
Many leads at once: \`contact_leads\`.
Call campaign: \`lead_groups_read\`, then \`campaigns_write\` (create, then enable to start dialing). Progress: \`campaigns_read\`.
Call history and transcripts: \`call_logs_read\` (mode=full for the transcript).`,
  },

  workspace: {
    description: 'Organizations, clients, agency white-label, usage and credits, team, folders.',
    body: () => `# Workspace and agency
Hierarchy: \`agency_read\` / \`agency_write\` (agency account), \`orgs_read\` / \`orgs_write\` (organizations, assign agents), \`clients_read\` / \`clients_write\` (end-user client accounts).
White-label portal, client login page, logo, colours, fonts, Arabic RTL: \`agency_branding\` (get, upload_asset for images, update_branding, update_login_page). Custom domains are dashboard only.
Usage, credits, cost per agent, activity: \`usage_read\` (start with action=overview; then top_agents, workspace_usage, agent_usage, agent_analytics, agents_analytics, clients_analytics). Never say you cannot see usage or billing without checking it.
Credits, quota, team, provider keys: \`workspace_read\` / \`workspace_write\`.
Agent folders: \`folders_read\` / \`folders_write\`.`,
  },

  files: {
    description: 'Read local files and images on this machine and import documents into a knowledge base.',
    needsFileTools: true,
    body: () => `# Local files
\`inspect_file\` first (type, size, pages, sheets).
\`read_text_file\`, \`read_pdf\` (use \`pages\`), \`read_docx\`, \`read_spreadsheet\` (use \`sheet\` / \`range\`).
\`read_image\` shows you an image from a path, URL or base64. Look before you describe or caption a picture.
\`import_file_to_kb\` turns a document into a KB document in one call (not images).`,
  },
} satisfies Record<string, Topic>;

export type GuideTopic = keyof typeof TOPICS;

export type GuideOptions = {
  /** False on the hosted server. Default true. */
  fileTools?: boolean;
  /** Set for gray-label clients: the tools they do not have. Lines naming them are removed. */
  clientHiddenTools?: string[];
};

export function createGuideModule(options: GuideOptions = {}): ToolModule {
  const fileTools = options.fileTools !== false;
  const client = options.clientHiddenTools !== undefined;
  const hidden = client ? new RegExp(`\\b(?:${options.clientHiddenTools!.join('|') || '(?!)'})\\b|paid add-on`) : null;
  const topics = (Object.entries(TOPICS) as Array<[GuideTopic, Topic]>).filter(
    ([, t]) => (fileTools || !t.needsFileTools) && (!client || t.client)
  );
  const names = topics.map(([name]) => name) as [GuideTopic, ...GuideTopic[]];
  const topicHelp = 'Which guide to load. Left out: the list of topics with what each covers.';
  const schema = z.object({ topic: z.string().optional().describe(topicHelp) });
  const topicList = Object.fromEntries(topics.map(([name, t]) => [name, t.description]));

  const tool: Tool = {
    name: 'get_guide',
    description:
      "Workflow guides for this server: steps, limits and pitfalls for multi-step work such as building an agent for a website, editing prompts, knowledge base, embedding, channels or campaigns. Read-only; does not call the API.",
    annotations: { ...READ_ANNOTATIONS },
    inputSchema: {
      type: 'object',
      properties: { topic: { type: 'string', enum: names, description: topicHelp } },
    },
  };

  return {
    tools: [tool],
    handlers: {
      get_guide: wrapHandler('get_guide', async (args) => {
        const { topic: asked } = schema.parse(args ?? {});
        const topic = names.find((name) => name === asked?.trim().toLowerCase().replace(/[\s-]+/g, '_'));
        if (!topic) {
          return {
            success: true,
            ...(asked ? { note: `There is no guide "${asked}". These are the topics.` } : {}),
            topics: topicList,
          };
        }
        let guide = (TOPICS[topic] as Topic).body({ fileTools, client });
        if (hidden) guide = guide.split('\n').filter((line) => !hidden.test(line)).join('\n');
        return { success: true, topic, guide };
      }),
    },
  };
}
