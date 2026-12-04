# R1.4.2 verifiable execution boundary

Connect and GraphQL retain their existing shared admission boundary. The [workload evidence guide](../v18/workload-execution-evidence.md)
documents the result codes, authenticated exact lookup, legacy migration, SQLite resource limits and tools.

- **Runtime integrated and single-host integration tested:** stable execution IDs, write-before-send intent, hash-linked event append,
  current witnessed signing eligibility, V2 hybrid checkpoint, export and offline verification.
- **Tested outcomes:** an unavailable journal prevents the request, an actual disconnected request records a possible external outcome,
  a successful upstream response followed by a journal failure keeps a recoverable incomplete execution record, and a valid proof for
  another binding cannot read it. Workload signing keys are not accepted as auditors.
- **Not implemented:** independent audit witness, rollback/fork resistance, full historical anchoring, key registration PoP,
  workload rotation, and long-offline replica catch-up. The local chain and checkpoints are not independently reviewed or production qualified.
