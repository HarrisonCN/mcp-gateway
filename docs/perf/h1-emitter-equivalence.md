# Incremental emitter qualification

This check compares a warm TypeScript incremental build with a clean build
after the same source edit. It is an opt-in diagnostic; it changes no release
workflow and does not normalize or replace shipped declarations.

```bash
node bench/h1-emitter-equivalence.mjs --out=emitter-check.json
```

The check runs in an isolated scratch copy and adds a comment to the existing
execution-observation source. It compares exact output names and bytes: JS,
declarations, source maps and declaration maps. The report lists any
differences with SHA-256 hashes. **Any** difference is a nonzero exit even
when a restricted AST classifier can explain it. The optional JSON is
create-only; the source checkout and production output are not edited.

## Finding: TypeScript 5.9.3

On pristine main
[a70c238](https://github.com/HarrisonCN/sigilrail/commit/a70c2384d91a83ee54a7049b4e2f769b154c2c9c),
Node 24.22.3, the clean and warm trees each held 1,044 artifacts. All eight
byte differences were declarations. In this fixture, the text and AST
comparison isolated them to ordering of string-literal unions and named
properties in TypeScript type literals. For example, an inferred union
was emitted in a different literal order and a Zod enum type's declared
properties changed order. All emitted JS and both kinds of source maps
were unchanged. This reproduces the eight older observations on df3b523;
it does not establish a compiler-internal root cause for every program or
equivalence for TypeScript consumers that depend on inferred union ordering.

The classifier is deliberately narrow; it does not normalize overloads,
tuples, inheritance, non-literal unions or mixed/computed/indexed type
members. The release gate remains byte-strict. Keep the existing clean
emitter and use `typecheck:dev` only for local type checking until declaration
compatibility and deterministic artifact generation are separately qualified.
