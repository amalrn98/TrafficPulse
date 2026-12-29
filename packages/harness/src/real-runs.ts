import { HarnessCell } from './types';

/**
 * The real-agent runs (docs/REAL_AGENT_RUNS.md). Each group lists cells whose label matches
 * what really visits, so a record's label is true. Cells with a referrer in their label
 * (`ref_*`, search, social) are left out: an agent opened straight on a URL sends no
 * referrer. Cells ending in `_default` are left out too: the test site always turns
 * behaviour on, so a real visit is never "behaviour off".
 */
export interface RunGroup {
  id: string;
  title: string;
  instruction: string;
  cellIds: string[];
}

const PLATFORMS = ['android', 'ios', 'windows', 'macos', 'linux'];

export const RUN_GROUPS: RunGroup[] = [
  {
    id: 'run1',
    title: 'Run 1: agents in a person\'s own browser',
    instruction: 'Open the URL in the agent (Claude in Chrome, Comet, Copilot in Edge) with behavior signals on. Ask it to open the page and read it. Use the row that matches the product and the operating system.',
    cellIds: [
      'anthropic.browser_agent.windows',
      'anthropic.browser_agent.macos',
      'perplexity.browser_agent.windows',
      'perplexity.browser_agent.macos',
      'perplexity.browser_agent.android',
      'perplexity.browser_agent.ios',
      'microsoft.browser_agent.windows',
      'microsoft.browser_agent.macos',
    ],
  },
  {
    id: 'run2',
    title: 'Run 2: a real person',
    instruction: 'Open the URL yourself, by hand, typed or pasted into the address bar. Move the pointer, scroll and click as you normally would. Use each device you have.',
    cellIds: PLATFORMS.map((p) => `human.human_visit.${p}.direct`),
  },
  {
    id: 'run2b',
    title: 'Run 2b: a person who taps a link inside an AI app',
    instruction: 'Put the URL in a chat inside that app, send it, and tap the link in the reply. Do not paste it into a browser. Record each app and device separately.',
    cellIds: [
      'openai.app_link_click.android.android_webview',
      'openai.app_link_click.ios.ios_webview',
      'openai.app_link_click.ios.ios_safari_view',
      'perplexity.app_link_click.android.android_webview',
      'perplexity.app_link_click.ios.ios_safari_view',
      'anthropic.app_link_click.android.custom_tab',
      'anthropic.app_link_click.ios.ios_safari_view',
    ],
  },
  {
    id: 'run3',
    title: 'Run 3: ChatGPT agent (signed requests)',
    instruction: 'Ask ChatGPT agent to open the URL. Needs a public URL whose Host header reaches the server unchanged, and --public-url set to that same URL, or the signature will not verify.',
    cellIds: ['openai.browser_agent.linux'],
  },
  {
    id: 'run4',
    title: 'Run 4: a hosted browser agent in the cloud',
    instruction: 'Use a hosted browser agent that runs in a cloud machine and ask it to open the page. Pick the cell for the machine it runs on: Linux, Windows or macOS.',
    cellIds: ['agent.browser_agent.linux.cloud', 'agent.browser_agent.windows.cloud', 'agent.browser_agent.macos.cloud'],
  },
];

/** Groups with only the cells that exist in the matrix. */
export function runGroupsFor(cells: HarnessCell[]): Array<RunGroup & { cells: HarnessCell[] }> {
  const byId = new Map(cells.map((c) => [c.id, c]));
  return RUN_GROUPS.map((g) => ({ ...g, cells: g.cellIds.map((id) => byId.get(id)).filter((c): c is HarnessCell => !!c) })).filter((g) => g.cells.length > 0);
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

/**
 * A local HTML page that lists each run's URLs. It is written to a file on the machine that
 * runs `serve`, never served, so a crawler that finds the public site cannot read the links
 * and create visits with the wrong label.
 */
export function renderLinksHtml(runId: string, urls: Array<{ cell: HarnessCell; url: string }>): string {
  const byId = new Map(urls.map((u) => [u.cell.id, u.url]));
  const parts: string[] = [`<!doctype html><meta charset="utf-8"><title>Real-agent runs ${esc(runId)}</title>`, `<h1>Real-agent runs, ${esc(runId)}</h1>`, '<p>Keep this file private. Open each URL once per visit.</p>'];
  for (const g of RUN_GROUPS) {
    const rows = g.cellIds.filter((id) => byId.has(id));
    if (!rows.length) continue;
    parts.push(`<h2>${esc(g.title)}</h2><p>${esc(g.instruction)}</p><ul>`);
    for (const id of rows) parts.push(`<li><code>${esc(id)}</code><br><a href="${esc(byId.get(id)!)}">${esc(byId.get(id)!)}</a></li>`);
    parts.push('</ul>');
  }
  return parts.join('\n');
}
