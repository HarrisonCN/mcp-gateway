#!/usr/bin/env node
/** Static relative dependency inventory. Runtime-computed imports and package internals are deliberately excluded. */
import ts from 'typescript';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const repo = resolve(process.argv[2] ?? '.');
const source = join(repo, 'src');
const files = readdirSync(source, { recursive: true }).filter(x => x.endsWith('.ts') && !x.endsWith('.d.ts'))
  .map(x => join(source, x)).filter(x => statSync(x).isFile()).sort();
const known = new Set(files);
const edges = [];
const local = f => relative(repo, f).replaceAll('\\', '/');
for (const file of files) {
  const tree = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  function visit(node) {
    let kind, spec;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      kind = (ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly : node.isTypeOnly) ? 'type' : 'static';
      spec = node.moduleSpecifier;
    } else if (ts.isImportTypeNode(node)) {
      kind = 'type';
      spec = ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined;
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      kind = 'dynamic';
      spec = node.arguments[0];
    }
    if (spec && ts.isStringLiteralLike(spec) && spec.text.startsWith('.')) {
      const path = resolve(dirname(file), spec.text.replace(/\.js$/, '.ts'));
      if (known.has(path)) edges.push({ from: local(file), to: local(path), kind });
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
}
const nodes = files.map(local);
const adjacent = new Map(nodes.map(node => [node, []]));
for (const e of edges) if (e.kind === 'static') adjacent.get(e.from).push(e.to);
const cycles = [];
const active = new Set();
const stack = [];
const index = new Map(), low = new Map();
function scc(node) {
  index.set(node, index.size); low.set(node, index.get(node));
  active.add(node); stack.push(node);
  for (const to of adjacent.get(node)) {
    if (!index.has(to)) { scc(to); low.set(node, Math.min(low.get(node), low.get(to))); }
    else if (active.has(to)) low.set(node, Math.min(low.get(node), index.get(to)));
  }
  if (low.get(node) !== index.get(node)) return;
  const component = [];
  let member;
  do { member = stack.pop(); active.delete(member); component.push(member); } while (member !== node);
  if (component.length > 1 || adjacent.get(node).includes(node)) cycles.push(component.sort());
}
for (const node of nodes) if (!index.has(node)) scc(node);
const groups = {};
const scope = new Set(['gateway', 'auth', 'security', 'policy', 'state', 'transport', 'proxy', 'mcp', 'bridges', 'features', 'plugins', 'edge', 'secrets', 'monitor', 'observability', 'registry', 'runtime']);
const group = path => path.split('/')[1];
for (const edge of edges) {
  const from = group(edge.from), to = group(edge.to);
  if (from !== to && scope.has(from) && scope.has(to) && edge.kind !== 'type') (groups[from] ??= new Set()).add(to);
}
console.log(JSON.stringify({ nodes, edges, staticCycles: cycles, runtimeGroupEdges: Object.fromEntries(
  Object.entries(groups).sort(([a],[b]) => a.localeCompare(b)).map(([key, set]) => [key, [...set].sort()]),
) }, null, 2));
