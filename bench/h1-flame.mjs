/** Render a sampled V8 CPU profile as a self-contained SVG flame graph. */
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

const [input, output, label = 'V8 CPU profile'] = process.argv.slice(2);
if (!input || !output) throw new Error('Usage: node bench/h1-flame.mjs PROFILE.cpuprofile OUTPUT.svg [label]');
const profile = JSON.parse(readFileSync(input, 'utf8'));
if (!Array.isArray(profile.nodes) || !Array.isArray(profile.samples) ||
    !Array.isArray(profile.timeDeltas) || profile.samples.length !== profile.timeDeltas.length) throw new Error('Invalid V8 sampling profile');
const nodes = new Map(profile.nodes.map(node => [node.id, { ...node, us: 0 }]));
const parent = new Map();
for (const node of nodes.values()) for (const child of node.children ?? []) {
  if (!nodes.has(child) || parent.has(child)) throw new Error('Invalid V8 profile stack');
  parent.set(child, node.id);
}
const roots = [...nodes.values()].filter(node => !parent.has(node.id));
if (roots.length !== 1) throw new Error('Expected one V8 root');
let total = 0, clamped = 0;
for (let i = 0; i < profile.samples.length; i++) {
  const raw = profile.timeDeltas[i];
  if (!Number.isFinite(raw) || !nodes.has(profile.samples[i])) throw new Error('Invalid V8 sample');
  // V8 can emit a small negative timestamp adjustment. These cannot contribute width.
  const us = Math.max(0, raw);
  if (raw < 0) clamped++;
  total += us;
  let id = profile.samples[i], depth = 0;
  while (id !== undefined) {
    if (++depth > nodes.size) throw new Error('Cyclic V8 stack');
    nodes.get(id).us += us;
    id = parent.get(id);
  }
}
if (total <= 0) throw new Error('Empty V8 sampling profile');
const escape = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'})[c]);
const width = 1440, rows = [], visibleWidth = width - 24;
let maxDepth = 0;
function add(node, x, depth) {
  const span = visibleWidth * node.us / total;
  if (span < 0.8 || depth > 159) return;
  maxDepth = Math.max(maxDepth, depth);
  const frame = node.callFrame;
  const name = frame.functionName || '(anonymous)', file = frame.url ? basename(frame.url) : '';
  const shown = span > 28 ? name.slice(0, Math.floor((span - 6) / 6)) : '';
  const time = (node.us / 1000).toFixed(2), percent = (100 * node.us / total).toFixed(2);
  rows.push({ depth, x, span, name, file, shown, time, percent });
  let childX = x;
  for (const id of node.children ?? []) {
    const child = nodes.get(id);
    add(child, childX, depth + 1);
    childX += visibleWidth * child.us / total;
  }
}
add(roots[0], 12, 0);
const height = 66 + (maxDepth + 1) * 17;
const boxes = rows.map(row => {
  const y = height - 23 - row.depth * 17, color = 18 + [...row.name].reduce((n, c) => n + c.charCodeAt(0), 0) % 46;
  return `<g><title>${escape(row.name)} ${escape(row.file)} | ${row.time} ms (${row.percent}%)</title><rect x="${row.x.toFixed(2)}" y="${y}" width="${Math.max(0.3,row.span - 0.2).toFixed(2)}" height="16" fill="hsl(${color} 83% 67%)"/><text x="${(row.x + 3).toFixed(2)}" y="${y + 12}">${escape(row.shown)}</text></g>`;
});
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" role="img"><title>${escape(label)}</title><rect width="100%" height="100%" fill="#fffdf7"/><g font-family="monospace" font-size="11"><text x="12" y="21" font-size="16">${escape(label)}</text><text x="12" y="40">${profile.samples.length} samples; ${(total/1000).toFixed(1)} ms aggregate; width shows inclusive sampled time. Narrow frames omitted; ${clamped} negative clock adjustments shown as zero.</text>${boxes.join('')}</g></svg>\n`;
writeFileSync(output, svg, { flag: 'wx' });
