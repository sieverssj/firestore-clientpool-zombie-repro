/**
 * Reproduction: ClientPool "zombie client" death spiral
 *
 * Uses a real Firestore client against the emulator to demonstrate that a
 * single onSnapshot() call permanently poisons the connection pool, causing
 * every subsequent RPC to create a new gRPC channel instead of reusing one.
 *
 * Prerequisites:
 *   - Firestore emulator running: npx firebase-tools emulators:start --only firestore
 *     (or: gcloud emulators firestore start --host-port=127.0.0.1:8080)
 *
 * Run: node reproduce.js
 */

'use strict';

const { Firestore } = require('@google-cloud/firestore');

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.FIRESTORE_EMULATOR_HOST = EMULATOR_HOST;

function printPoolState(firestore, label) {
  const pool = firestore._clientPool;
  console.log(`  ${label}`);
  console.log(`    Pool size: ${pool.size} | pool.grpcEnabled: ${pool.grpcEnabled}`);
  let i = 0;
  for (const [, metadata] of pool._activeClients) {
    i++;
    const isZombie = pool.grpcEnabled && !metadata.grpcEnabled;
    const tag = isZombie ? ' <-- ZOMBIE' : '';
    console.log(`    client ${i}: { grpcEnabled: ${metadata.grpcEnabled}, activeRequestCount: ${metadata.activeRequestCount} }${tag}`);
  }
}

async function runScenario(settings, label) {
  console.log(`\n${'='.repeat(70)}`);
  console.log(`  ${label}`);
  console.log(`  maxIdleChannels: ${settings.maxIdleChannels ?? '1 (default)'}`);
  console.log(`${'='.repeat(70)}\n`);

  const firestore = new Firestore({
    projectId: 'demo-zombie-repro',
    ...settings,
  });

  const docRef = firestore.doc('test/zombie-repro');

  // Step 1: Initial write — unary RPC, creates first pool client (grpcEnabled=false)
  console.log('--- Step 1: doc.set() — unary RPC (pool passes requiresGrpc=false) ---');
  await docRef.set({ step: 1, timestamp: Date.now() });
  printPoolState(firestore, 'After set():');

  // Step 2: Read — reuses the same client
  console.log('\n--- Step 2: doc.get() — unary RPC, reuses existing client ---');
  await docRef.get();
  printPoolState(firestore, 'After get():');

  // Step 3: onSnapshot — triggers gRPC transition (requiresGrpc=true)
  console.log('\n--- Step 3: doc.onSnapshot() — listen RPC (requiresGrpc=true) ---');
  console.log('  This triggers the gRPC transition: pool.grpcEnabled becomes true permanently');
  const unsubscribe = docRef.onSnapshot(() => {});

  // Wait for the listen stream to open and the gRPC client to be acquired
  await new Promise(resolve => setTimeout(resolve, 1000));
  printPoolState(firestore, 'After onSnapshot() established:');

  // Unsubscribe so the listen client gets released back to the pool (then GC'd)
  unsubscribe();
  await new Promise(resolve => setTimeout(resolve, 500));
  printPoolState(firestore, 'After unsubscribe():');

  // Step 4: Subsequent reads — each should reuse a client but creates a new one instead
  const opsCount = 5;
  console.log(`\n--- Step 4: ${opsCount} subsequent doc.get() calls ---`);

  // Monkey-patch the client factory to count new client creations
  const pool = firestore._clientPool;
  const originalFactory = pool.clientFactory;
  let newClientsCreated = 0;
  pool.clientFactory = (requiresGrpc) => {
    newClientsCreated++;
    return originalFactory(requiresGrpc);
  };

  for (let i = 1; i <= opsCount; i++) {
    const countBefore = newClientsCreated;
    await docRef.get();
    const created = newClientsCreated > countBefore;
    console.log(`  get() #${i}: ${created ? 'NEW client created (then immediately GC\'d)' : 'reused existing client'}`);
  }

  const reusePercent = Math.round(((opsCount - newClientsCreated) / opsCount) * 100);
  console.log(`\n  ${newClientsCreated} new gRPC clients created for ${opsCount} RPCs (${reusePercent}% reuse)`);

  console.log('');
  printPoolState(firestore, 'Final pool state:');

  let zombieCount = 0;
  for (const [, metadata] of pool._activeClients) {
    if (pool.grpcEnabled && !metadata.grpcEnabled) zombieCount++;
  }

  console.log('');
  if (zombieCount > 0 && newClientsCreated === opsCount) {
    console.log('  BUG: Pool contains only the zombie client.');
    console.log('  Every get() created a new gRPC client that was immediately GC\'d.');
    console.log('  In production: new TCP connection + new auth token per RPC.');
  } else if (newClientsCreated === 0) {
    console.log('  FIXED: All operations reused the existing pooled client.');
  } else {
    console.log(`  ${newClientsCreated}/${opsCount} operations required a new client.`);
  }

  await firestore.terminate();
}

async function main() {
  console.log('========================================================================');
  console.log('  ClientPool "Zombie Client" Death Spiral — Natural Reproduction');
  console.log('  @google-cloud/firestore v' + require('@google-cloud/firestore/package.json').version);
  console.log(`  Emulator: ${EMULATOR_HOST}`);
  console.log('========================================================================');

  await runScenario({}, 'BUG CASE: default settings (maxIdleChannels=1)');
  await runScenario({ maxIdleChannels: 2 }, 'WORKAROUND: maxIdleChannels=2');

  console.log('\n' + '-'.repeat(70));
  console.log('The zombie client holds 100 idle capacity slots. With maxIdleChannels=1,');
  console.log('the budget is 100, so any new client (100 + 100 = 200 > 100) is GC\'d.');
  console.log('With maxIdleChannels=2, the budget is 200, so (100 + 100 = 200, NOT > 200)');
  console.log('and the new client survives for reuse.');
  console.log('-'.repeat(70));
}

// Bail if the emulator isn't reachable within a few seconds
const timeout = setTimeout(() => {
  console.error('\nERROR: Timed out connecting to Firestore emulator at ' + EMULATOR_HOST);
  console.error('Start it with: npx firebase-tools emulators:start --only firestore');
  console.error('Or: gcloud emulators firestore start --host-port=127.0.0.1:8080');
  process.exit(1);
}, 5000);

main()
  .then(() => clearTimeout(timeout))
  .catch((err) => {
    clearTimeout(timeout);
    if (err.code === 14 || err.message?.includes('UNAVAILABLE')) {
      console.error('\nERROR: Could not connect to Firestore emulator at ' + EMULATOR_HOST);
      console.error('Start it with: npx firebase-tools emulators:start --only firestore');
      console.error('Or: gcloud emulators firestore start --host-port=127.0.0.1:8080');
      process.exit(1);
    }
    console.error(err);
    process.exit(1);
  });
