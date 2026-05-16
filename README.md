# ClientPool "Zombie Client" Death Spiral Reproduction

Minimal reproduction demonstrating that a single `onSnapshot()` call permanently poisons `ClientPool` in `@google-cloud/firestore`, causing every subsequent Firestore RPC to create a new GAPIC client (new gRPC channel, new TCP connection, new auth token fetch) instead of reusing pooled clients.

## The Bug

`ClientPool` in `pool.ts` has a connection pooling death spiral:

1. Unary RPCs (`get`, `set`, `commit`, etc.) call `pool.run(tag, requiresGrpc=false, op)`
2. A `listen` call (`onSnapshot`) calls `pool.run(tag, requiresGrpc=true, op)`
3. This permanently sets `pool.grpcEnabled = true`
4. The pre-transition client becomes a **zombie** — it can never be acquired again because the eligibility check `(metadata.grpcEnabled || !requiresGrpc)` evaluates to `(false || !true) = false`
5. The zombie is never released again, so the transition GC path never runs for it
6. The zombie's 100 idle capacity slots permanently count against the idle budget
7. Every new gRPC client is immediately garbage collected on release (200 idle > 100 max)
8. Result: 1:1 ratio of RPCs to new client/channel/auth-token creations

## Scripts

### `reproduce.js` — Natural reproduction (requires emulator)

Uses a real `Firestore` client to show the bug with normal Firestore operations:

```bash
# Terminal 1: start the emulator
npx firebase-tools emulators:start --only firestore

# Terminal 2: run the reproduction
node reproduce.js
```

### `test-pool-internals.js` — Unit test of pool mechanism (no emulator needed)

Directly exercises `ClientPool` with mock objects to isolate the exact mechanism:

```bash
node test-pool-internals.js
```

## Workaround

Setting `maxIdleChannels: 2` in the Firestore settings breaks the death spiral:

```js
const firestore = new Firestore({ maxIdleChannels: 2 });
```

With `maxIdleCapacityCount = 200`, the zombie's 100 slots plus one live client's 100 slots equals 200, which does not exceed the threshold (strict `>`), so the live client survives.

## Affected Versions

The bug exists in `@google-cloud/firestore` v7.x (current `main` branch). It was introduced when the `grpcEnabled` / `preferRest` transition logic was added.

## Related

- [#7960](https://github.com/googleapis/google-cloud-node/issues/7960) — Sibling ClientPool poisoning bug (stalled REST streaming reads)
- [PR #7950](https://github.com/googleapis/google-cloud-node/pull/7950) — `preferIdleClients` mode (does not fix this issue)
