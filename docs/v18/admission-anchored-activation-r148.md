# Anchor-before-activation for Admission V2

Admission V2 can opt in to an independently retained recovery anchor. The legacy and unconfigured V2 modes retain their existing behavior.

Set the following fields on the serving Admission configuration after migrating and pinning V2:

- `v2.recoveryAnchor.readerProfile`: absolute protected client profile for the anchor read credential.
- `v2.recoveryAnchor.submitProfile`: absolute protected client profile for the independent anchor submission credential.

Both profiles must pin the same anchor identity, TLS certificate, endpoint, exact admission stream/signer/scopes, migration digest, V1 terminal and V2 genesis. The two bearer credentials must differ. The service binds credentials and certificate pins for the process lifetime; credential changes require restarting after verifying the new profiles.

At startup the admission service requires an authenticated current anchor floor that matches the exact local signed history. It can submit at most two batches of eight already committed receipts before serving. A stale local store, conflicting receipt, or larger catch-up backlog fails closed. For a larger backlog, maintainers must use the separately authorized anchor operator or make verified bounded progress across explicit restarts.

Each new claim is serialized and compares the current anchor to the verified local history. Admission commits the receipt locally, waits for an independently authenticated acknowledgement advancing to that exact receipt, then signs the one-shot activation. Concurrent new claims are refused rather than queued. If the network fails after local commit, the claim remains consumed and cannot activate on retry; an already committed admission is historical even during an anchor outage. A nonce-bound lookup does not activate anything.

This protocol is not a distributed transaction. An unavailable or ambiguous acknowledgement may consume a claim without dispatch, and a response can still be lost after acknowledging and signing. The opt-in compares independent stores; it does not detect simultaneous rollback of both stores to an old matching prefix, or claim multi-host deployment qualification.

## With detached physical history

An Admission V2 service may configure both archive pins and the independent recovery
anchor. The store verifies the detached bytes against the configured pins and validates
their sealed prefix before synchronizing the anchor. The anchor verifies the receipt
chain, not the physical archive files; keep the byte pins and signed archive copies
under independent custody. Historical claims from an archived range must still match
the pinned archive and never return new activation. Unanchored backlog beyond the
bounded startup allowance requires separate operator catch-up with the same receipt
chain. The existing offline cutover and recovery limits still apply.
