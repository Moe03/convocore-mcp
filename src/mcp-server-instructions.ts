/**
 * Global MCP server instructions returned in the initialize response.
 * Hosts (Cursor, Claude, etc.) may inject this into the system prompt.
 * Keep comprehensive but scannable — do not duplicate entire tool schemas here.
 */

export type WidgetEmbedMode = 'popup-bottom-right' | 'popup-bottom-left' | 'full-width' | 'modal';

export function widgetRegionFromApiRegion(apiRegion: 'eu-gcp' | 'na-gcp'): 'eu' | 'na' {
  return apiRegion === 'na-gcp' ? 'na' : 'eu';
}

/**
 * Public try-it demo URL for an agent (NOT the dashboard /agents/ route).
 * Pattern: https://app.convocore.ai/{eu|na}/prototype/{agentId}
 */
export function buildPrototypeAgentUrl(
  agentId: string,
  apiRegion: 'eu-gcp' | 'na-gcp' | 'eu' | 'na' = 'eu-gcp'
): string {
  const id = agentId.trim();
  const region =
    apiRegion === 'na' || apiRegion === 'na-gcp'
      ? 'na'
      : apiRegion === 'eu' || apiRegion === 'eu-gcp'
        ? 'eu'
        : widgetRegionFromApiRegion(apiRegion);
  return `https://app.convocore.ai/${region}/prototype/${encodeURIComponent(id)}`;
}

export function buildWidgetEmbedSnippet(options: {
  agentId: string;
  region: 'eu' | 'na';
  mode?: WidgetEmbedMode;
  containerWidth?: string;
  containerHeight?: string;
}): string {
  const mode = options.mode ?? 'popup-bottom-right';
  const isFullWidth = mode === 'full-width';
  const render =
    mode === 'popup-bottom-left'
      ? 'bottom-left'
      : mode === 'full-width'
        ? 'full-width'
        : 'bottom-right';
  const modalMode = mode === 'modal';
  const width = isFullWidth ? options.containerWidth ?? '500px' : '0';
  const height = isFullWidth ? options.containerHeight ?? '500px' : '0';

  const modalLine = modalMode ? '\n    modalMode: true,' : '';

  return `<div style="width: ${width}; height: ${height};" id="VG_OVERLAY_CONTAINER"></div>
<script defer>
(function () {
  window.VG_CONFIG = {
    ID: "${options.agentId}",
    region: "${options.region}",
    render: "${render}",${modalLine}
    stylesheets: ["https://cdn.convocore.ai/vg_live_build/styles.css"],
  };
  var s = document.createElement("script");
  s.src = "https://cdn.convocore.ai/vg_live_build/vg_bundle.js";
  s.defer = true;
  document.body.appendChild(s);
})();
</script>`;
}

export function buildVoiceSdkExample(agentId: string, region: 'eu' | 'na'): string {
  return `"use client";
import React from "react";
import { WebCall } from "@tixae-labs/web-sdk";

export default function VoicePage() {
  const [voice, setVoice] = React.useState<WebCall | null>(null);

  React.useEffect(() => {
    (async () => {
      const call = new WebCall();
      await call.init({ agentId: "${agentId}", region: "${region}" });
      call.on("call-start", () => console.log("call started"));
      call.on("final_transcript", (data) => console.log("transcript", data));
      call.on("call-ended", () => console.log("call ended"));
      call.on("error", (err) => console.error(err));
      setVoice(call);
    })();
  }, []);

  return (
    <div>
      <button onClick={() => voice?.startCall()}>Start call</button>
      <button onClick={() => voice?.endCall()}>End call</button>
    </div>
  );
}`;
}

/**
 * Clients cut instructions at about 2000 characters, so this holds only the rules a model must never
 * miss (kept under 1900, see test/server-instructions.test.mjs). Workflows belong in src/tools/guide.ts.
 */
export const MCP_SERVER_INSTRUCTIONS = `# Convocore MCP
You manage Convocore AI agents. Call \`get_guide\` for workflows: read the matching topic before any multi-step task (for an agent built from a website, topic \`website_agent\`).

Rules:
1. Try-it link: \`https://app.convocore.ai/{eu|na}/prototype/{agentId}\` (eu-gcp = eu, na-gcp = na). Give it after creating or fetching an agent, copying \`prototypeUrl\` from the tool result. Never \`/agents/...\` or a dashboard edit URL.
2. Embed, deploy, widget script or "where is the code": call \`get_website_embed_code\` and paste the returned snippet. Do not send the user to dashboard tabs instead.
3. New agents use chat model \`claude-haiku-4-5-20251001\`. Another model only if the user asks. If the plan lacks Haiku, use \`deepseek-ai/DeepSeek-V4-Flash\` and say so.
4. Confirm with the user before anything that sends (messages, calls, campaigns), deletes, or is billed (outbound calls and SMS, proxy scraping at ~60 credits per page).
5. Prompt edits: \`patch_agent_prompt\`. Full rewrites: \`systemPrompt\`. The main prompt is \`nodes[0].instructions\`; never send \`vg_instructions\` or \`vg_systemPrompt\`.
6. Never send partial or guessed node ids: copy the full ids from \`get_agent\`. Omit \`nodes\` on unrelated updates.
7. List tools: stay on \`mode=compact\` unless you need the heavy fields.
8. Agent needs live web data (prices, availability, any public page): its built-in \`web-search\` tool opens any full https URL, no key. Never build a scraper or crawler HTTP tool for it. Read topic \`live_web_data\`.
9. After creating or changing an agent, send one real question with \`interact_with_agent\` (isTest=true) and read the answer before saying it works.
10. Before saying something is not possible, check \`get_guide\` or \`search_mcp_tools\`.
`;

/** The same rules for gray-label client connections (no agent creation, phone purchases or billing). */
export const GRAY_LABEL_SERVER_INSTRUCTIONS = `Call \`get_guide\` for workflows: read the matching topic before any multi-step task.

Rules:
1. After fetching or changing an agent, give the user its try-it link (\`prototypeUrl\` from the tool result). Never a dashboard edit URL.
2. Embed or "where is the code": call \`get_website_embed_code\` and paste the returned snippet.
3. Confirm before anything that sends (messages, calls, campaigns), deletes or is billed.
4. Prompt edits: \`patch_agent_prompt\`. Full rewrites: \`systemPrompt\`. Never send \`vg_instructions\`.
5. Never send partial or guessed node ids: copy the full ids from \`get_agent\`.
6. List tools: stay on \`mode=compact\` unless you need the heavy fields.
`;
