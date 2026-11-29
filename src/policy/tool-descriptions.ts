/**
 * 17.1.0: tool description scanning and change detection (`policy.toolDescriptions`).
 *
 * A tool's description is read by the model before any call, so an upstream MCP server can hide instructions there
 * ("tool poisoning") or swap a reviewed description for a malicious one after the tool was approved ("rug pull",
 * typically announced with `notifications/tools/list_changed`). `policy.outputFilter` only sees tool *results*;
 * this guard runs on every tool list the gateway receives, before the tools are registered:
 *
 * - **Scan** — the tool's `description` and `title` and every `description` / `title` string inside its
 *   `inputSchema` / `outputSchema` are checked with the prompt-injection detectors of `policy.outputFilter`
 *   (plus `patterns`). Per `action`: `hide` (default) keeps the tool out of the catalog — not listed, not callable;
 *   `strip` replaces each match with `[filtered]`; `flag` keeps the tool unchanged. All three are logged and counted.
 * - **Change detection** — the first description set the gateway sees for `server/tool` in this process is its
 *   baseline. When a later list changes it, `onChange` applies: `flag` (default) logs and counts once per change,
 *   `hide` keeps the tool out of the catalog while it differs from the baseline, `allow` ignores changes.
 *   A restart takes the then-current descriptions as the new baseline; `policy.toolSchemas.pins` remain the
 *   persistent, reviewable fix for schemas.
 *
 * Detectors are heuristics: they reduce, not eliminate, the risk of a poisoned description.
 *
 * @module policy/tool-descriptions
 */

import { createHash } from 'crypto';
import type { ToolDescriptionsConfig, ToolInfo } from '../utils/types.js';
import { globToRegExp } from '../utils/tool-filter.js';
import { logger } from '../utils/logger.js';
import { OutputFilter, type FilterFinding } from './output-filter.js';

/** Upper bounds for walking a schema (deeply nested or huge schemas are cut off, not rejected). */
const MAX_DEPTH = 16;
const MAX_STRINGS = 2_000;
const MAX_TRACKED = 10_000;

export interface ToolDescriptionRow {
  server: string;
  tool: string;
  /** Detector ids that matched the tool's current description set. */
  findings: string[];
  /** Whether the current description set differs from the first one seen in this process. */
  changed: boolean;
  /** Why the tool is not in the catalog, if it is not. */
  hidden?: 'finding' | 'change';
  /** sha256 of the current description set. */
  sha256: string;
}

export interface ToolDescriptionReport {
  enabled: boolean;
  action: 'flag' | 'strip' | 'hide';
  onChange: 'allow' | 'flag' | 'hide';
  /** Tools with a finding or a change (tools with neither are not listed). */
  tools: ToolDescriptionRow[];
  totals: { findings: number; hidden: number; stripped: number; changes: number };
}

interface Seen {
  baseline: string;
  current: string;
  findings: string[];
  hidden?: 'finding' | 'change';
}

/** The description-like strings of a tool, in a stable order, with a path for each. */
export function descriptionTexts(tool: Pick<ToolInfo, 'description' | 'title' | 'inputSchema' | 'outputSchema'>): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (typeof tool.title === 'string') out.push(['title', tool.title]);
  if (typeof tool.description === 'string') out.push(['description', tool.description]);
  const walk = (node: unknown, path: string, depth: number) => {
    if (out.length >= MAX_STRINGS || depth > MAX_DEPTH || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((v, i) => walk(v, `${path}/${i}`, depth + 1));
      return;
    }
    for (const k of Object.keys(node as Record<string, unknown>).sort()) {
      const v = (node as Record<string, unknown>)[k];
      if ((k === 'description' || k === 'title') && typeof v === 'string') out.push([`${path}/${k}`, v]);
      else walk(v, `${path}/${k}`, depth + 1);
    }
  };
  walk(tool.inputSchema, 'inputSchema', 0);
  walk(tool.outputSchema, 'outputSchema', 0);
  return out;
}

/** sha256 of a tool's description set (title, description and schema descriptions). */
export function descriptionDigest(tool: Pick<ToolInfo, 'description' | 'title' | 'inputSchema' | 'outputSchema'>): string {
  return createHash('sha256').update(JSON.stringify(descriptionTexts(tool))).digest('hex');
}

/** Replace the description strings of a schema node with `rewrite(path, text)`; other values are kept as they are. */
function rewriteSchema(node: unknown, path: string, depth: number, rewrite: (path: string, text: string) => string): unknown {
  if (depth > MAX_DEPTH || !node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((v, i) => rewriteSchema(v, `${path}/${i}`, depth + 1, rewrite));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    out[k] = (k === 'description' || k === 'title') && typeof v === 'string' ? rewrite(`${path}/${k}`, v) : rewriteSchema(v, `${path}/${k}`, depth + 1, rewrite);
  }
  return out;
}

export class ToolDescriptionGuard {
  private readonly seen = new Map<string, Seen>();
  private readonly totals = { findings: 0, hidden: 0, stripped: 0, changes: 0 };
  private compiled?: { config: ToolDescriptionsConfig; scanner: OutputFilter; stripper: OutputFilter };

  /** @param config the current `policy.toolDescriptions` (read on every list, so hot reloads apply). */
  constructor(private readonly config: () => ToolDescriptionsConfig | undefined) {}

  private active(): ToolDescriptionsConfig | undefined {
    const c = this.config();
    return c && c.enabled !== false ? c : undefined;
  }

  private filters(c: ToolDescriptionsConfig): { scanner: OutputFilter; stripper: OutputFilter } {
    if (this.compiled?.config !== c) {
      const base = { builtins: c.builtins, patterns: c.patterns };
      this.compiled = { config: c, scanner: new OutputFilter({ ...base, action: 'flag' }), stripper: new OutputFilter({ ...base, action: 'redact' }) };
    }
    return this.compiled;
  }

  private applies(c: ToolDescriptionsConfig, serverId: string, tool: string): boolean {
    const list = c.tools;
    if (!list || list.length === 0) return true;
    return list.some((p) => globToRegExp(p).test(p.includes('/') ? `${serverId}/${tool}` : tool));
  }

  private track(key: string, digest: string): Seen {
    let s = this.seen.get(key);
    if (!s) {
      if (this.seen.size >= MAX_TRACKED) this.seen.delete(this.seen.keys().next().value as string); // bounded
      s = { baseline: digest, current: digest, findings: [] };
      this.seen.set(key, s);
    }
    return s;
  }

  /**
   * Apply the guard to a server's tool list (as received from the upstream). Returns the tools to register: hidden
   * tools are left out and stripped tools carry the filtered descriptions. Without the policy the list is returned as is.
   */
  apply(serverId: string, tools: ToolInfo[]): ToolInfo[] {
    const c = this.active();
    if (!c) return tools;
    const action = c.action ?? 'hide';
    const onChange = c.onChange ?? 'flag';
    const { scanner, stripper } = this.filters(c);
    const out: ToolInfo[] = [];
    for (const tool of tools) {
      if (!this.applies(c, serverId, tool.name)) {
        out.push(tool);
        continue;
      }
      const key = `${serverId}/${tool.name}`;
      const digest = descriptionDigest(tool);
      const s = this.track(key, digest);
      const changedNow = digest !== s.current;
      const wasHidden = s.hidden;
      s.current = digest;
      s.hidden = undefined;
      const hide = (why: 'finding' | 'change') => {
        s.hidden = why;
        if (wasHidden !== why) this.totals.hidden++;
      };

      // change detection (rug pull): the description set differs from the first one seen for this tool
      const changed = digest !== s.baseline;
      if (changed && changedNow && onChange !== 'allow') {
        this.totals.changes++;
        logger.warn(`audit: tool ${key} changed its description after it was first listed (${onChange === 'hide' ? 'hidden' : 'flagged'}; policy.toolDescriptions.onChange)`);
      }
      if (changed && onChange === 'hide') {
        s.findings = [];
        hide('change');
        continue;
      }

      // scan
      const findings: FilterFinding[] = [];
      for (const [, text] of descriptionTexts(tool)) scanner.scanText(text, findings);
      const ids = [...new Set(findings.map((f) => f.pattern))];
      const newFinding = ids.join(',') !== s.findings.join(',');
      s.findings = ids;
      if (ids.length === 0) {
        out.push(tool);
        continue;
      }
      if (newFinding || changedNow) {
        this.totals.findings++;
        logger.warn(`audit: tool ${key} has a description that looks like prompt injection (${ids.join(', ')}): ${action === 'hide' ? 'hidden' : action === 'strip' ? 'stripped' : 'flagged'} (policy.toolDescriptions)`);
      }
      if (action === 'hide') {
        hide('finding');
        continue;
      }
      if (action === 'strip') {
        if (newFinding || changedNow) this.totals.stripped++;
        const strip = (_path: string, text: string) => stripper.scanText(text, []);
        const next: ToolInfo = { ...tool };
        if (typeof tool.title === 'string') next.title = strip('title', tool.title);
        if (typeof tool.description === 'string') next.description = strip('description', tool.description);
        if (tool.inputSchema) next.inputSchema = rewriteSchema(tool.inputSchema, 'inputSchema', 0, strip) as Record<string, unknown>;
        if (tool.outputSchema) next.outputSchema = rewriteSchema(tool.outputSchema, 'outputSchema', 0, strip) as Record<string, unknown>;
        out.push(next);
        continue;
      }
      out.push(tool);
    }
    return out;
  }

  /** `GET /api/v1/admin/ops/tool-descriptions`. */
  report(): ToolDescriptionReport {
    const c = this.config();
    const tools: ToolDescriptionRow[] = [];
    for (const [key, s] of this.seen) {
      const changed = s.current !== s.baseline;
      if (!changed && s.findings.length === 0) continue;
      const i = key.indexOf('/');
      const row: ToolDescriptionRow = { server: key.slice(0, i), tool: key.slice(i + 1), findings: s.findings, changed, sha256: s.current };
      if (s.hidden) row.hidden = s.hidden;
      tools.push(row);
    }
    return {
      enabled: !!c && c.enabled !== false,
      action: c?.action ?? 'hide',
      onChange: c?.onChange ?? 'flag',
      tools,
      totals: { ...this.totals },
    };
  }
}
