/**
 * Static checks for the GitHub Pages front page (site/index.html) and how the Pages workflow assembles the site:
 * front page at the root, the demo dashboard under dashboard/, the portal beside the front page.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import vm from 'vm';

const root = fileURLToPath(new URL('..', import.meta.url));
const html = readFileSync(`${root}site/index.html`, 'utf8');
const pages = readFileSync(`${root}.github/workflows/pages.yml`, 'utf8');
const mockSrc = readFileSync(`${root}dashboard/demo/mock.js`, 'utf8');

/** Evaluate a top-level `const NAME = {…}` / `[…]` literal from the page's script. */
function literal(name: string): unknown {
  const start = html.indexOf(`const ${name} = `);
  expect(start, name).toBeGreaterThan(0);
  const from = start + `const ${name} = `.length;
  const open = html[from]!;
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let end = from;
  for (; end < html.length; end++) {
    if (html[end] === open) depth++;
    else if (html[end] === close && --depth === 0) break;
  }
  return vm.runInNewContext(`(${html.slice(from, end + 1)})`);
}

describe('Pages front page', () => {
  it('English and Chinese have the same keys, and every data-i18n key exists', () => {
    const { en, zh } = literal('I18N') as Record<string, Record<string, string>>;
    expect(Object.keys(zh!).sort()).toEqual(Object.keys(en!).sort());
    const used = [...html.matchAll(/data-i18n="([^"]+)"/g)].map((m) => m[1]!);
    expect(used.filter((k) => !(k in en!))).toEqual([]);
  });

  it('every sample call has a trace line for each stage it reaches, in both languages', () => {
    const calls = literal('CALLS') as Array<{ id: string; stop: number; en: { trace: string[] }; zh: { trace: string[] } }>;
    expect(calls.length).toBeGreaterThan(2);
    expect(calls.some((c) => c.stop === -1)).toBe(true);
    for (const c of calls) {
      const reached = c.stop < 0 ? 6 : c.stop + 1;
      expect(c.en.trace, c.id).toHaveLength(reached);
      expect(c.zh.trace, c.id).toHaveLength(reached);
    }
  });

  it('links to the live console, the portal and the repository', () => {
    expect(html).toContain('href="dashboard/"');
    expect(html).toContain('href="portal.html"');
    expect(html).toContain('https://github.com/HarrisonCN/sigilrail');
  });

  it('sends old deep links (#playground, ?guide) on to the dashboard', () => {
    expect(html).toMatch(/location\.replace\('dashboard\/' \+ location\.search \+ location\.hash\)/);
  });

  it('loads no third-party script and uses the brand colours', () => {
    expect([...html.matchAll(/<script[^>]*\bsrc=/g)]).toEqual([]);
    for (const c of ['#090B10', '#E8EDF5', '#36C9B0', '#7198FF', '#0E8C76']) expect(html).toContain(c);
  });

  it('keeps the brand voice: no banned claims, and states that there has been no independent audit', () => {
    for (const phrase of ['unhackable', 'military-grade', 'absolutely secure', "world's most secure", 'quantum-proof', '100% quantum safe']) {
      expect(html.toLowerCase()).not.toContain(phrase);
    }
    expect(html).toContain('no independent third-party security audit');
  });

  it('shares the dashboard language and theme keys', () => {
    expect(html).toContain("lang: 'mcp-gateway.lang', theme: 'mcp-gateway.theme'");
  });
});

describe('Pages workflow', () => {
  it('publishes the front page at the root, the demo dashboard under dashboard/ and the portal beside them', () => {
    expect(pages).toContain('cp site/index.html _site/index.html');
    expect(pages).toContain('> _site/dashboard/index.html');
    expect(pages).toContain('grep -q \'src="../demo.js"\' _site/dashboard/index.html');
    expect(pages).toContain('> _site/portal.html');
    expect(pages).toMatch(/paths: \[site\/\*\*, dashboard\/\*\*/);
  });

  it('the demo ribbon links back to the front page', () => {
    expect(mockSrc).toContain("(zh ? 'Sigilrail 首页' : 'Sigilrail home')");
  });
});
