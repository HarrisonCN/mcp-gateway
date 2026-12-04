# R1.1: one final dispatch boundary, existing policy owners

**Status: integration-tested slice, not a universal runtime or production qualification.**

The kernel lifecycle and registered feature modules continue to be owned by the Gateway. This change extracts an execution context and dispatch comparison, not a replacement kernel. Registered routes keep their real protocol codecs and authentication. The execution context is built by server code after the appropriate authorization; a client cannot submit a context to obtain permission.

## Measured dependency graph

Generate the complete local dependency graph with `node scripts/runtime-dependencies.mjs`, or supply a checkout directory to compare. It parses TypeScript source without importing or executing it; it records static, literal dynamic and type edges separately. Nonliteral imports, build-time alias resolution, remote packages and process dependencies are out of scope. The cross-group graph includes the surrounding security, transport, policy, storage, plugins and feature modules.

The base at `4bbffc00b19cfff9950fa53c53598748bf7edc19` had 245 source files, 1,399 local edges under this scanner and two static strongly connected components: middleware/OAuth and network/posture. This slice has 247 files and 1,403 local edges, with the same two cycles. The R1 runtime modules cannot import Gateway adapters; an automated source boundary test enforces this.

```mermaid
flowchart TD
  MCP[Existing MCP HTTP adapter] --> INV[ToolInvoker: existing auth, policy, hooks, route, cache]
  REST[Existing REST tool adapter] --> INV
  INV --> SNAP[FinalCallSnapshot and ExecutionContext]
  SNAP --> PROXY[MCP proxy upstream semaphore]
  PROXY --> CHECK[Runtime dispatch comparison]
  CHECK --> SEND[MCP channel send]
  ADMIN[Authenticated admin API upstream route] --> REGISTER[Configured operation and capability]
  REGISTER --> CHECK
  CHECK --> HTTP[Bounded HTTP JSON transport for GraphQL / Connect]
```

- **Before:** the final routed tool snapshot lived entirely inside ToolInvoker. The separate API upstream feature directly fetched after resolving a configured operation.
- **After:** both senders uphold existing access rules and then compare principal, operation, final target and config generation at the shared boundary. The MCP path additionally binds tenant and delegation and revalidates the argument snapshot and witnessed trust after taking its queue slot. Adapter error mapping stays in the existing owners. No business-policy enforcement moved to the transport layer.
- Existing final call snapshots, route reauthorization, configuration generations, cancellation, approvals, response governance, accounting and plugin hooks remain in their normal call sequence. Configured local replicas continue to use the transport session of the associated generation.
- The admin GraphQL/Connect path uses the module's actual outbound-network capability, not a parallel global-fetch path. The exported `callApiUpstream` programmatic helper keeps its public call shape; the embedding application remains responsible for authorization when using it directly.

## Controlled non-MCP operation

The [independent Connect JSON example](../../examples/connect-runtime-adapter/README.md) runs in its own Node process and is tested through the real admin route. It binds only to IPv4 loopback; the controlled operation uses `destinationPolicy: loopback-only`, which requires a literal `127.0.0.1` endpoint, no hostname resolution, no custom authority override headers and an authenticated operator. The caller chooses only a registered operation, not a URL or new method. Redirects fail, the JSON request is capped at 1 MiB, and the decoded response at 4 MiB. The total request deadline and disconnect signal apply to fetching and reading.

Existing configured GraphQL/Connect endpoints remain supported. Their DNS destinations are still an administrative trust boundary, not a verified public-origin egress proxy; protection for arbitrary operator-configured hostnames requires a separate egress policy. Redirect refusal and the new byte limits apply to these existing endpoints too. GraphQL or Connect access does not imply the destination offers MCP.

When witnessed `runtimeTrust` is enabled, the non-MCP admin route refuses dispatch until there is an appropriate witnessed identity and capability binding. Strict cache/federation behavior stays unchanged. This slice does not add PoP, mesh membership, quorum, remote control-plane deployment, Online Audit V2, provider qualification, or universal streaming policy. **Do not remove the strict refusal just to make an integration work.**

## Reproduce

`node node_modules/vitest/vitest.mjs run test/runtime-execution-r1.test.ts test/api-upstreams.test.ts test/final-call-13-1-3.test.ts test/runtime-trust-phase8.test.ts`

Gate A still requires a genuine uninterrupted 72-hour qualified run; Gate B a fixed-hardware comparison; Gate C independent review. This PR does not change any threshold or release version.
