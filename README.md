# ClientPool "Zombie Client" Death Spiral Reproduction

Minimal reproduction demonstrating that a single `listen`/`onSnapshot` call permanently poisons `ClientPool` in `@google-cloud/firestore`, causing every subsequent Firestore RPC to create a new GAPIC client (new gRPC channel, new TCP connection, new auth token fetch) instead of reusing pooled clients.

## The Bug

`ClientPool` in `pool.ts` has a connection pooling death spiral:

1. Unary RPCs create a client with `grpcEnabled: false`
2. A `listen` call sets `pool.grpcEnabled = true` permanently
3. The pre-transition client becomes a **zombie** — it can never be acquired again because the eligibility check `(metadata.grpcEnabled || !requiresGrpc)` evaluates to `(false || !true) = false`
4. The zombie is never released again, so the transition GC path never runs for it
5. The zombie's 100 idle capacity slots permanently count against the idle budget
6. Every new gRPC client is immediately garbage collected on release (200 idle > 100 max)
7. Result: 1:1 ratio of RPCs to new client/channel/auth-token creations

## Run

```bash
npm install
node reproduce.js
```

No credentials, network access, or emulators required. The script exercises `ClientPool` directly with mock client objects (plain strings).

## Expected Output

The script runs two scenarios:

**BUG CASE** (`maxIdleClients=1`, the default): Every operation after the `listen` call creates and immediately discards a new client. 0% reuse.

**WORKAROUND** (`maxIdleClients=2`): The zombie's capacity plus one new client's capacity (200) does not exceed the raised budget (200, strict `>` comparison), so new clients survive and get reused.

## Affected Versions

The bug exists in `@google-cloud/firestore` v7.x (current `main` branch). It was introduced when the `grpcEnabled` / `preferRest` transition logic was added.

## Related

- [#7960](https://github.com/googleapis/google-cloud-node/issues/7960) — Sibling ClientPool poisoning bug (stalled REST streaming reads)
- [PR #7950](https://github.com/googleapis/google-cloud-node/pull/7950) — `preferIdleClients` mode (does not fix this issue)
