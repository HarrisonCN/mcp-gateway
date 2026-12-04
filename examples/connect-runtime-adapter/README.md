# Connect JSON runtime adapter example

Run `PORT=8790 node examples/connect-runtime-adapter/adapter.mjs`. The process binds only to IPv4 loopback and implements a real JSON unary handler without loading Sigilrail, Express or an MCP SDK.

Add the following to the `features` section of an operator-authenticated Sigilrail v13 config:

```yaml
features:
  apiUpstreams:
    - id: local-inventory
      kind: grpc
      url: http://127.0.0.1:8790
      destinationPolicy: loopback-only
      methods:
        - name: lookup
          service: example.Inventory
          method: Lookup
```

POST `{"tool":"local-inventory.lookup","arguments":{"sku":"demo"}}` to `/api/v1/admin/api-upstreams/call` using an authenticated Gateway operator. The JSON result has `sku: "demo"` and `inStock: true`. The configured target is not chosen by the request. This is a local demo of unary Connect JSON, not a general Connect server, new SDK package, or isolated sandbox. Non-MCP admin API dispatch remains disabled when witnessed `runtimeTrust` is enabled.

For the opt-in witnessed workload route, use the separate
[Phase R1.2 provisioning guide](../../docs/architecture/universal-runtime-r1-2.md) and
the signing client in this directory. The regular admin API remains unavailable in witnessed mode.
