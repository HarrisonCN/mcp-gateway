# Admission V2 recovery anchor

The recovery anchor retains a separately provisioned floor for a single Admission V2 stream. It consumes signed receipts after admission and never creates an admission, grants dispatch, validates an execution outcome, or proves that every admission was submitted to it. It is not consensus or protection from loss of both stores.

## Provisioning

Run a separate loopback TLS process under a separate custodian. Provision a private canonical directory and a new SQLite path. Do not copy the admission signer private key into the anchor. Provision an independent Ed25519 + ML-DSA-65 key, dedicated TLS certificate, and distinct read and submission bearer files. Do not reuse the admission service's bearer files. This is a local TLS boundary, not a verified cross-host deployment recipe.

The protected daemon configuration has these fields:

- `db`, `port`, `tls` (`certFile`, `keyFile`), `signingKeyFile`, and `genesisReceiptFile`.
- `submitTokenSha256` and `readTokenSha256`, digests of separate base64url 32-byte bearer credentials.
- `pin`: `anchorId`, `anchorPublicKey`, `migrationDigest`, `migrationFloor`, `genesis`, `admission`, and `scopes`. `admission` is the independently verified `{stream,witnessId,publicKey}` from Admission V2. A floor is `{sequence,digest}` where `digest` is the canonical Admission receipt SHA-256, not the file-byte hash. Provision the exact V1 migration terminal and first signed V2 receipt with `genesis.sequence === migrationFloor.sequence + 1`, and the independently retained V2 migration digest. `scopes` is the exact list of permitted Admission scopes.

The protected client profile is `{endpoint,pin}`. The endpoint is `{port,caFile,tokenFile}` with the dedicated anchor certificate pin and the appropriate read or submission bearer. Provision the same public pin through a verified channel; do not adopt keys or floor values presented by an unknown service.

## Operating the anchor

1. **Initialize** (`pq execution-admission recovery-anchor init`): create a new store after verifying the exact independently pinned genesis receipt. **Start** the custodian with `pq execution-admission recovery-anchor start`.
2. **Read** (`pq execution-admission recovery-anchor head`): send a fresh random challenge. When available, supply an independently retained floor with `--floor`; the service must locate that exact earlier sequence and digest in its current history. The client verifies the independent hybrid response, nonce, request binding, timestamp, and monotonic floor.
3. **Advance** (`pq execution-admission recovery-anchor advance`): provide the exact expected floor and an ordered JSON array of 1–8 signed V2 receipts exported by a separately authorized operator. Each must extend the previous canonical receipt digest and remain in the pinned stream, scopes and migration. A verified exact historical retry returns the present anchored floor without another mutation; an overlapping batch with unretained successors is refused. Hold the returned floor independently before depending on it during recovery.

An unpinned reader cannot detect rollback of the anchor to a valid older prefix. A separately held sequence plus digest is required; a fresh challenge authenticates the responder, not completeness. The anchor retains V2 receipts from the pinned genesis and is not an exporter of Admission segment manifests or proof of pre-dispatch anchoring.
