/** Compare warm incremental outputs with a clean build after the same edit. Does not change release configuration. */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';

const opt = process.argv[2];
if (process.argv.length > 3 || (opt && !opt.startsWith('--out='))) throw new Error('Use --out=FILE for a new raw JSON report');
const outReport = opt ? resolve(opt.slice(6)) : undefined;
const root = resolve(import.meta.dirname, '..'), compiler = join(root, 'node_modules/typescript/bin/tsc');
const hash = (data) => createHash('sha256').update(data).digest('hex');
const order = (x, y) => x < y ? -1 : x > y ? 1 : 0;
const run = (binary, args, cwd) => {
  const result = spawnSync(binary, args, { cwd, encoding: 'utf8', timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || result.error?.message || 'Compiler did not complete');
  return result.stdout.trim();
};
const sha = run('git', ['rev-parse', 'HEAD'], root);
const names = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter(e => e.isFile()).map(e => join(e.parentPath, e.name).slice(dir.length + 1)).sort(order);

function limitedDeclarationComparison(name, bytes) {
  const sf = ts.createSourceFile(name, bytes.toString('utf8'), ts.ScriptTarget.Latest, true);
  if (sf.parseDiagnostics.length) throw new Error('Output does not parse as TypeScript: ' + name);
  const transformed = ts.transform(sf, [context => file => {
    const visit = node => {
      const current = ts.visitEachChild(node, visit, context);
      // Diagnostic only. Do not normalize tuples, overloads, inheritance,
      // non-literal unions, or mixed/computed/indexed type members.
      if (ts.isUnionTypeNode(current) && current.types.every(x => ts.isLiteralTypeNode(x) && ts.isStringLiteral(x.literal))) {
        return ts.factory.updateUnionTypeNode(current, [...current.types].sort((a, b) => order(a.literal.text, b.literal.text)));
      }
      if (ts.isTypeLiteralNode(current) && current.members.every(m => ts.isPropertySignature(m) &&
          (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)))) {
        const ids = current.members.map(m => m.name.text);
        if (new Set(ids).size === ids.length) {
          return ts.factory.updateTypeLiteralNode(current, [...current.members].sort((a, b) => order(a.name.text, b.name.text)));
        }
      }
      return current;
    };
    return ts.visitNode(file, visit);
  }]);
  try { return ts.createPrinter({ newLine: ts.NewLineKind.LineFeed }).printFile(transformed.transformed[0]); }
  finally { transformed.dispose(); }
}

const work = mkdtempSync(join(root, '.h1-bench-'));
try {
  cpSync(join(root, 'src'), join(work, 'src'), { recursive: true });
  for (const name of ['tsconfig.json', 'package.json']) cpSync(join(root, name), join(work, name));
  symlinkSync(join(root, 'node_modules'), join(work, 'node_modules'), 'junction');
  const output = join(work, 'out'), warm = join(work, 'warm'), metadata = join(work, 'compiler.tsbuildinfo');
  const build = (flags) => {
    const start = performance.now();
    const log = run(process.execPath, [compiler, '--pretty', 'false', '--outDir', output, '--listEmittedFiles', ...flags], work);
    return { ms: performance.now() - start, emittedCount: log.split(/\r?\n/).filter(x => x.startsWith('TSFILE:')).length };
  };
  const flags = ['--incremental', '--tsBuildInfoFile', metadata];
  const initial = build(flags);
  appendFileSync(join(work, 'src/runtime/execution-observation.ts'), '\n// H1 emitter comparison: comment-only edit.\n');
  const afterEditIncremental = build(flags);
  renameSync(output, warm);
  const afterEditFull = build([]);
  const a = new Set(names(warm)), b = new Set(names(output)), differences = [];
  for (const name of [...new Set([...a, ...b])].sort(order)) {
    if (!a.has(name) || !b.has(name)) {
      differences.push({ name, kind: a.has(name) ? 'missing-from-full' : 'missing-from-incremental' });
      continue;
    }
    const hot = readFileSync(join(warm, name)), full = readFileSync(join(output, name));
    if (hot.equals(full)) continue;
    const diagnosedOrderOnly = name.endsWith('.d.ts') &&
      limitedDeclarationComparison(name, hot) === limitedDeclarationComparison(name, full);
    differences.push({ name, kind: diagnosedOrderOnly ? 'literal-union-or-property-order-only' : 'unclassified-byte-difference',
      warmSha256: hash(hot), fullSha256: hash(full) });
  }
  const inputDirty = Boolean(run('git', ['status', '--porcelain', '--untracked-files=all', '--', 'src', 'tsconfig.json', 'package-lock.json'], root));
  const report = { sha, inputDirty, node: process.version, typescript: ts.version,
    lockSha256: hash(readFileSync(join(root, 'package-lock.json'))), initial, afterEditIncremental, afterEditFull,
    incrementalFiles: a.size, fullFiles: b.size, byteEquivalent: differences.length === 0, differences };
  const json = JSON.stringify(report, null, 2) + '\n';
  if (outReport) writeFileSync(outReport, json, { flag: 'wx' });
  process.stdout.write(json);
  // Even an order-only difference fails the byte-level gate. No deployed files are changed.
  if (!report.byteEquivalent) process.exitCode = 1;
} finally { rmSync(work, { recursive: true, force: true }); }
