type Issue = { path?: unknown; message?: unknown };

/**
 * Put the failing fields into the headline message. "Invalid arguments" or "Input validation failed" alone
 * tells a model nothing, and it retries the same payload.
 */
export function withIssueSummary(message: string, issues: unknown): string {
  if (!Array.isArray(issues) || issues.length === 0) return message;
  const lines = (issues as Issue[]).slice(0, 5).map((issue) => {
    const path = Array.isArray(issue?.path) ? issue.path.join('.') : '';
    const text = typeof issue?.message === 'string' ? issue.message : 'invalid';
    return path ? `${path}: ${text}` : text;
  });
  const more = issues.length > 5 ? ` (+${issues.length - 5} more in issues)` : '';
  return `${message} - ${lines.join('; ')}${more}`;
}

/** The next step for a failed API call, so a model doesn't retry something that cannot work. */
export function errorHint(status: number | undefined, message: string, hasIssues = false): string {
  if (/single agent/i.test(message)) {
    return 'This key works for one agent only. Use that agent\'s id (workspace-wide tools such as list_agents and create_agent cannot work with it). Do not retry; tell the user a workspace key is needed for this.';
  }
  if (/plan|upgrade/i.test(message)) return 'The workspace plan does not allow this. Do not retry; tell the user what needs upgrading.';
  if (status === 401 || status === 403) return 'No access. Check the id belongs to this workspace (list the items and use an id from the result). Do not repeat the same call.';
  if (status === 404) return 'Nothing has that id. Get the id from the matching list or search tool, then retry with it.';
  if (status === 429) return 'Rate limited. Wait (use the sleep tool), then retry once.';
  if (hasIssues) return 'Fix the fields listed in `issues` and retry once with the corrected payload.';
  if (status === undefined || status >= 500) return 'The API or network failed. For reads, retry once. For anything that creates, sends or bills, check whether it already happened before retrying.';
  return 'The API rejected the request. Change the payload according to `message` and `response` before retrying.';
}
