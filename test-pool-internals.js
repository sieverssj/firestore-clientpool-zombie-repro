/**
 * Reproduction: ClientPool "zombie client" death spiral
 *
 * Demonstrates that a single listen/onSnapshot call permanently poisons the
 * ClientPool, causing every subsequent Firestore RPC to create a new GAPIC
 * client instead of reusing pooled clients.
 *
 * No network, credentials, or emulator needed — ClientPool is exercised
 * directly with mock client objects.
 *
 * Run: node test-pool-internals.js
 */

'use strict';

const { ClientPool } = require('@google-cloud/firestore/build/src/pool');

let clientCounter = 0;
let clientsCreated = [];
let clientsDestroyed = [];

function resetCounters() {
  clientCounter = 0;
  clientsCreated = [];
  clientsDestroyed = [];
}

function createFactory() {
  return (requiresGrpc) => {
    clientCounter++;
    const name = `client-${clientCounter}`;
    const client = { name, grpcEnabled: requiresGrpc };
    clientsCreated.push(name);
    console.log(`    [factory] Created ${name} (grpcEnabled=${requiresGrpc})`);
    return client;
  };
}

function createDestructor() {
  return async (client) => {
    clientsDestroyed.push(client.name);
    console.log(`    [destructor] Destroyed ${client.name}`);
  };
}

function printPoolState(pool, label) {
  console.log(`  ${label}`);
  console.log(`    Pool size: ${pool.size} | Created: ${clientsCreated.length} | Destroyed: ${clientsDestroyed.length}`);
  for (const [client, metadata] of pool._activeClients) {
    const isZombie = pool.grpcEnabled && !metadata.grpcEnabled;
    const tag = isZombie ? ' <-- ZOMBIE (grpcEnabled=false, unreachable after transition)' : '';
    console.log(`    ${client.name}: { grpcEnabled: ${metadata.grpcEnabled}, activeRequestCount: ${metadata.activeRequestCount} }${tag}`);
  }
}

async function runScenario(maxIdleClients, label) {
  resetCounters();

  console.log(`\n${'='.repeat(70)}`);
  console.log(`  ${label}`);
  console.log(`  concurrentOperationLimit=100, maxIdleClients=${maxIdleClients}`);
  console.log(`${'='.repeat(70)}\n`);

  const pool = new ClientPool(
    100,              // concurrentOperationLimit
    maxIdleClients,
    createFactory(),
    createDestructor()
  );

  // Step 1: Unary RPC (requiresGrpc=false)
  console.log('--- Step 1: Unary RPC (requiresGrpc=false) ---');
  await pool.run('tag-unary', false, async (client) => {
    printPoolState(pool, `After acquire (unary on ${client.name}):`);
    return 'unary-result';
  });
  printPoolState(pool, 'After release:');

  // Step 2: Listen RPC (requiresGrpc=true) — triggers gRPC transition
  console.log('\n--- Step 2: Listen RPC (requiresGrpc=true) — triggers gRPC transition ---');
  await pool.run('tag-listen', true, async (client) => {
    printPoolState(pool, `After acquire (listen on ${client.name}):`);
    return 'listen-result';
  });
  printPoolState(pool, 'After release:');

  // Step 3: Subsequent unary RPCs — should reuse pooled client but won't
  const opsCount = 10;
  console.log(`\n--- Step 3: ${opsCount} subsequent unary RPCs ---`);
  console.log('  (All now require gRPC due to pool transition flag)\n');

  const createdBefore = clientsCreated.length;
  let reused = 0;

  for (let i = 1; i <= opsCount; i++) {
    const createdBeforeOp = clientsCreated.length;
    await pool.run(`tag-op-${i}`, false, async (client) => {
      const wasReused = clientsCreated.length === createdBeforeOp;
      if (wasReused) reused++;
      console.log(`  Op ${i.toString().padStart(2)}: ${wasReused ? `reused ${client.name}` : `created ${client.name}`}`);
      return `result-${i}`;
    });
  }

  const newClients = clientsCreated.length - createdBefore;
  const reusePercent = Math.round((reused / opsCount) * 100);

  console.log('');
  printPoolState(pool, 'Final pool state:');

  console.log(`\n  RESULT: ${newClients}/${opsCount} operations created new clients (${reusePercent}% reuse)`);

  if (reusePercent === 0) {
    console.log('  ^^^ BUG: Zombie client holds idle capacity, all new clients are immediately GC\'d');
  } else {
    console.log('  ^^^ Workaround effective: clients survive GC and get reused');
  }

  await pool.terminate();
}

async function main() {
  const firestorePkg = require('@google-cloud/firestore/package.json');

  console.log('========================================================================');
  console.log('  ClientPool "Zombie Client" Death Spiral Reproduction');
  console.log(`  @google-cloud/firestore v${firestorePkg.version} — ClientPool in pool.ts`);
  console.log('========================================================================');

  // Scenario 1: Default settings — demonstrates the bug
  await runScenario(1, 'BUG CASE: maxIdleClients=1 (default)');

  // Scenario 2: Workaround — maxIdleClients=2 breaks the spiral
  await runScenario(2, 'WORKAROUND: maxIdleClients=2');

  console.log('\n' + '-'.repeat(70));
  console.log('EXPLANATION:');
  console.log('');
  console.log('With maxIdleClients=1 (default):');
  console.log('  1. The first unary RPC creates client-1 with grpcEnabled=false');
  console.log('  2. A listen RPC sets pool.grpcEnabled=true permanently');
  console.log('  3. client-1 becomes a "zombie" -- it can never be acquired because');
  console.log('     the eligibility check (metadata.grpcEnabled || !requiresGrpc)');
  console.log('     evaluates to (false || !true) = false');
  console.log('  4. The zombie is never released again, so the transition GC path');
  console.log('     in shouldGarbageCollectClient() never runs for it');
  console.log('  5. The zombie\'s 100 idle capacity slots count against the budget');
  console.log('     (maxIdleCapacityCount = 1 * 100 = 100)');
  console.log('  6. Any new gRPC client adds 100 more idle capacity (total 200 > 100)');
  console.log('     and is immediately garbage collected on release');
  console.log('  7. Every RPC creates a new client, uses it once, and discards it');
  console.log('');
  console.log('With maxIdleClients=2 (workaround):');
  console.log('  maxIdleCapacityCount = 2 * 100 = 200');
  console.log('  zombie(100) + new_client(100) = 200, which does NOT exceed 200');
  console.log('  (strict > comparison), so the new client survives and gets reused');
  console.log('-'.repeat(70));
}

main().catch(console.error);
