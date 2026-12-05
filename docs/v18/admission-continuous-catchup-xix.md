# Continuous Admission V2 anchor catch-up

Admission V2 recovery anchoring has an optional `v2.recoveryAnchor.continuousCatchup: true` mode. Existing configurations that omit the option retain the previous behavior: startup reconciles at most two batches and refuses to serve if its signed backlog remains.

The optional mode still requires a genuine current signed anchor floor and its exact verified local history at startup. A missing, conflicting, or ahead anchor does not start the service. When startup makes verified progress but still has a backlog after two batches of up to eight receipts, the loopback service starts **not ready**. `GET /healthz` returns 503 and unknown claims cannot consume an operation or receive activation. Authenticated status and exact historical claims can return only their nonactivating evidence.

Background passes request a fresh nonce-bound signed head and advance at most two batches, at least one second apart. When polling fails, the service stays unready and backs off up to eight seconds. Only the independent anchor stores the durable cursor; restarts revalidate its signed head, then continue from that exact verified local receipt. Reaching the exact current local digest enables readiness. The readiness check reflects completed reconciliation or a detected failure, not a proof that the anchor is reachable at the instant someone reads it.

The new-claim path still independently verifies the current remote head, commits locally, and requires the exact durable remote acknowledgement before emitting a new activation. Detected failure transitions the optional mode back to unready. A consumed but unacknowledged operation remains historical on retry and background catch-up never converts it to a new activation.

This is single-process serialized catch-up over a separately provisioned independent anchor. It does not guard against simultaneous rollback of both stores, prove completeness if receipts were never submitted, or claim qualification across hosts. Keep and verify a separately retained recovery floor where you need to detect rollback.
