// Opt-in consensus smoke test. A fresh, disconnected Core regtest instance
// and synthetic wallet are created; this never connects to a public network.
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
const sdk = await import(process.env.SENTRY_SDK_TEST_MODULE || '@sidhujag/sysweb3-sentry');

const require = createRequire(import.meta.url);
const { createSentryAdapter } = require('../lib/sentryAdapter');
const { createSentryRepository, createSentryManagement } = require('../lib/sentryManagement');
const { openDatabase } = require('../lib/db');
const { utils, SyscoinJSLib } = require('syscoinjs-lib');
const exec = promisify(execFile);
const core = process.env.SENTRY_CORE_BIN;
assert(core, 'Set SENTRY_CORE_BIN to the directory containing syscoind and syscoin-cli');
const datadir = await mkdtemp(join(tmpdir(), 'sentry-core-regtest-'));
const server = createServer();
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const port = server.address().port;
await new Promise((done) => server.close(done));
const args = ['-regtest', `-datadir=${datadir}`, `-rpcport=${port}`, '-server=1', '-listen=0', '-connect=0', '-dnsseed=0', '-discover=0', '-txindex=1', '-fallbackfee=0.0001', '-dip3params=1:1', '-dip19params=1', '-mncollateral=100',
  '-sporkkey=cVpF924EspNh8KjYsfhgY96mmxvT6DgdWiTYMtMjuM74hJaU5psW'];
let daemon = spawn(resolve(core, 'syscoind'), args, { stdio: 'ignore' });
let wallet = false;
let indexer;
let database;
async function rpc(method, params = []) {
  let result;
  try {
    result = await exec(resolve(core, 'syscoin-cli'), ['-regtest', `-datadir=${datadir}`, `-rpcport=${port}`, ...(wallet ? ['-rpcwallet=sentry-qa'] : []), method,
      ...params.map((param) => typeof param === 'string' ? param : JSON.stringify(param))], { maxBuffer: 4 * 1024 * 1024 });
  } catch (error) {
    const rpcError = error.stderr?.match(/^error code: (-?\d+)\r?\nerror message:\r?\n([\s\S]*)/);
    if (rpcError) throw Object.assign(new Error(rpcError[2].trim()), { code: Number(rpcError[1]) });
    throw error;
  }
  const value = result.stdout.trim();
  try { return JSON.parse(value); } catch { return value; }
}
try {
  await exec(resolve(core, 'syscoin-cli'), ['-regtest', `-datadir=${datadir}`, `-rpcport=${port}`, '-rpcwait', '-rpcwaittimeout=30', 'getblockchaininfo']);
  await rpc('createwallet', ['sentry-qa', false, false, '', false, true]);
  wallet = true;
  // The installed general-purpose address classifier supports the standard
  // Bitcoin testnet legacy prefix but does not include bcrt. Use Core legacy
  // addresses in this regtest; public-network addresses are not substituted.
  const address = () => rpc('getnewaddress', ['', 'legacy']);
  const mining = await address();
  // This disconnected legacy regtest has no governance quorum to service superblocks.
  await rpc('spork', ['SPORK_9_SUPERBLOCKS_ENABLED', 4070908800]);
  await rpc('generatetoaddress', [120, mining]);
  const capabilities = await rpc('protx_capabilities');
  assert.equal(capabilities.era, 'legacy-v3');
  assert.equal(capabilities.requiredCollateralSatoshis, '10000000000');
  const bitcoinjs = utils.bitcoinjs;
  const network = { ...utils.syscoinNetworks.testnet, bech32: 'bcrt', pubKeyHash: 111 };
  const keyAddress = (key) => bitcoinjs.payments.p2wpkh({ pubkey: Buffer.from(key.publicKey, 'hex'), network }).address;
  const initialOwner = await sdk.importSentryAuthorityKey('owner', 'secp256k1', '00'.repeat(31) + '08');
  const owner = keyAddress(initialOwner);
  // Only this disconnected fixture imports its synthetic legacy owner for Core's later migration.
  const ECPair = require('ecpair').ECPairFactory(require('@bitcoinerlab/secp256k1'));
  const ownerWif = ECPair.fromPrivateKey(Buffer.from(initialOwner.secretKey, 'hex'), { network }).toWIF();
  const desc = 'wpkh(' + ownerWif + ')';
  const { checksum } = await rpc('getdescriptorinfo', [desc]);
  const [imported] = await rpc('importdescriptors', [[{ desc: desc + '#' + checksum, timestamp: 'now' }]]);
  assert.equal(imported.success, true);
  assert.equal((await rpc('getaddressinfo', [owner])).ismine, true);
  const collateralAddress = await rpc('getnewaddress');
  const payout = await rpc('getnewaddress');
  const feeAddress = await address();
  const initialOperator = await sdk.importSentryOperatorKey('bls-basic', '00'.repeat(31) + '01');
  const operator = await sdk.importSentryOperatorKey('bls-basic', '00'.repeat(31) + '02');
  await rpc('sendtoaddress', [feeAddress, 200]);
  await rpc('generatetoaddress', [1, mining]);
  const proTxHash = await rpc('protx_register_fund', [collateralAddress, '1.2.3.4:18369', owner, initialOperator.publicKey, owner, 0, payout, feeAddress, true]);
  // Confirmation is evaluated from the previous block after two node-payment
  // rounds, so the registering block itself is not one of these confirmations.
  await rpc('generatetoaddress', [5, mining]);
  const info = await rpc('protx_info', [proTxHash]);
  assert.equal(info.state.collateralHeight, info.state.registeredHeight);
  assert(info.state.confirmedHash && !/^0+$/.test(info.state.confirmedHash), 'Registered node must be confirmed before NEVM updates');
  // Minimal local read-only Blockbook-compatible raw-tx endpoint for the
  // library's legacy-input PSBT population. The data comes from real Core.
  indexer = createHttpServer(async (request, response) => {
    const match = request.method === 'GET' && /^\/api\/v2\/tx\/([0-9a-f]{64})$/.exec(request.url);
    if (!match) { response.writeHead(404); response.end(); return; }
    try {
      const hex = await rpc('getrawtransaction', [match[1], false]);
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ hex }));
    } catch { response.writeHead(404); response.end(); }
  });
  await new Promise((done) => indexer.listen(0, '127.0.0.1', done));
  const fundingLibrary = new SyscoinJSLib(null, `http://127.0.0.1:${indexer.address().port}`, network);
  const fundingClient = {
    bitcoinjs, network,
    async fetchUtxos() {
      const outputs = (await rpc('listunspent', [1])).map((utxo) => ({ ...utxo, value: Math.round(utxo.amount * 1e8) }));
      // Core's wallet can locally lock registered collateral. Blockbook's
      // xpub UTXO response still includes that unspent wallet output.
      const coin = await rpc('gettxout', [info.collateralHash, info.collateralIndex, true]);
      if (coin && !outputs.some((o) => o.txid === info.collateralHash && o.vout === info.collateralIndex))
        outputs.push({ txid: info.collateralHash, vout: info.collateralIndex, confirmations: coin.confirmations,
          value: Math.round(coin.value * 1e8), address: coin.scriptPubKey.address });
      return outputs;
    },
    createTransaction: (options, change, outputs, rate, xpub, utxos, forced) =>
      fundingLibrary.createTransaction(options, change, outputs, rate, xpub, utxos, undefined, forced),
  };
  const genesisHash = await rpc('getblockhash', [0]);
  const adapter = createSentryAdapter({ rpcCall: rpc, network: 'regtest', genesisHash, sdk, fundingClient });
  database = openDatabase(':memory:');
  database.prepare("INSERT INTO users (id,email,stored_auth,email_verified,salt_v,notification_prefs,created_at,updated_at) VALUES (1,'fixture@example.test','x',1,'a','{}',1,1)").run();
  let now = Date.now();
  let broadcastAttempts = 0;
  let simulateOutage = true;
  const repository = createSentryRepository(database, { now: () => now });
  const management = createSentryManagement({ repository, now: () => now, adapter: {
    ...adapter,
    broadcast: async (hex) => { broadcastAttempts++; if (simulateOutage) throw new Error('Simulated transport outage before delivery'); return adapter.broadcast(hex); },
  } });
  const observed = [];
  const managementLifecycle = [];
  // These keys are synthetic and stay inside this disconnected test. The
  // collateral and owner approvals below are produced by the published SDK,
  // never Core's protx registration/registrar/revoke signing RPCs.
  const collateralKey = await sdk.importSentryAuthorityKey('collateral', 'secp256k1', '00'.repeat(31) + '03');
  const ownerKey = await sdk.importSentryAuthorityKey('owner', 'secp256k1', '00'.repeat(31) + '04');
  const votingKey = await sdk.importSentryAuthorityKey('voting', 'secp256k1', '00'.repeat(31) + '05');
  const registeredOperator = await sdk.importSentryAuthorityKey('operator', 'bls-basic', '00'.repeat(31) + '06');
  const rotatedOperator = await sdk.importSentryAuthorityKey('operator', 'bls-basic', '00'.repeat(31) + '07');
  const externalCollateralAddress = keyAddress(collateralKey);
  const externalCollateralTxid = await rpc('sendtoaddress', [externalCollateralAddress, 100]);
  await rpc('generatetoaddress', [1, mining]);
  const externalCollateralHeight = await rpc('getblockcount');
  const externalCollateralTx = bitcoinjs.Transaction.fromHex(await rpc('getrawtransaction', [externalCollateralTxid, false]));
  const externalCollateralScript = bitcoinjs.address.toOutputScript(externalCollateralAddress, network);
  const collateralVout = externalCollateralTx.outs.findIndex((output) => Buffer.from(output.script).equals(Buffer.from(externalCollateralScript)));
  assert(collateralVout >= 0, 'External collateral output must exist');
  const externalCollateral = { txid: externalCollateralTxid, vout: collateralVout };
  const managementBody = { network: 'regtest', xpub: 'vpub-synthetic-regtest-fee-account', changeAddress: feeAddress, feeRate: 10 };
  const lifecycleManagement = createSentryManagement({ repository, adapter, now: () => now });
  async function orphanConfirmed(txid) {
    // Core reaccepts transactions from at most ten disconnected blocks. Orphan
    // the confirmed transfer eleven blocks deep to leave it only in txindex.
    const minedBlock = (await rpc('getrawtransaction', [txid, true])).blockhash;
    await rpc('generatetoaddress', [10, mining]);
    await rpc('invalidateblock', [minedBlock]);
    const orphan = await rpc('getrawtransaction', [txid, true]);
    assert.equal(orphan.blockhash, minedBlock);
    assert.equal(orphan.confirmations, 0);
    assert.equal((await rpc('getrawmempool')).includes(txid), false);
  }
  async function completeManagement(body, authority) {
    const row = await lifecycleManagement.prepare(1, { ...managementBody, ...body });
    const prepared = row.prepared;
    const context = await adapter.context('regtest', body.proTxHash, body.collateralOutpoint);
    const inputs = sdk.decodeSentryTransaction(prepared.request.transactionHex).inputs;
    assert(!inputs.some((input) => input.txid === externalCollateral.txid && input.vout === externalCollateral.vout), 'Collateral may never fund a management operation');
    const previousTransactions = await Promise.all([...new Set(inputs.map((input) => input.txid))].map((txid) => rpc('getrawtransaction', [txid, false])));
    const authorization = await sdk.signSentryManagementOperation(prepared.request, { ...context, previousTransactions, maxFeeSatoshis: '1000000' }, authority);
    assert.equal(authorization.complete, true);
    const authorized = await lifecycleManagement.authorize(1, row.id, { authorization });
    const signed = await rpc('walletprocesspsbt', [authorized.psbt.psbt]);
    assert.equal(signed.complete, true, 'Core must sign only the fee inputs after SDK node authorization');
    const submitted = await lifecycleManagement.submit(1, row.id, { signedPsbt: signed.psbt });
    assert.equal(submitted.status, 'submitted');
    const txid = submitted.txid;
    const expectedNode = body.operation === 'register' ? txid : body.proTxHash;
    assert.equal(lifecycleManagement.operations(1).find((entry) => entry.id === row.id).proTxHash, expectedNode);
    assert.deepEqual(await adapter.readback({ ...row, txid }), { confirmed: false, matches: false, known: true });
    await rpc('generatetoaddress', [1, mining]);
    const confirmed = await lifecycleManagement.reconcile(1, row.id);
    assert.equal(confirmed.status, 'confirmed');
    assert.equal(confirmed.proTxHash, expectedNode);
    assert.equal((await adapter.context('regtest', confirmed.proTxHash)).node.proTxHash, expectedNode);
    assert(await rpc('gettxout', [externalCollateral.txid, externalCollateral.vout, true]), 'Management must leave collateral unspent');
    if (body.operation === 'updateRegistrar' && body.proTxHash === proTxHash) {
      await orphanConfirmed(txid);
      now += 30_000;
      assert.equal((await lifecycleManagement.retry(1, row.id, {})).status, 'submitted');
      assert((await rpc('getrawmempool')).includes(txid));
      assert.equal(await rpc('getrawtransaction', [txid, false]), repository.read(row.id, 1).signed_hex);
      await rpc('generatetoaddress', [1, await rpc('getnewaddress')]);
      assert.equal((await lifecycleManagement.reconcile(1, row.id)).status, 'confirmed');
    }
    managementLifecycle.push({ operation: body.operation, txid, proTxHash: confirmed.proTxHash });
    return txid;
  }
  // Rotate through the SDK and reset service before exercising operator recovery.
  await completeManagement({ operation: 'updateRegistrar', proTxHash, changes: { operatorPublicKey: operator.publicKey } }, initialOwner);
  const resetState = (await rpc('protx_info', [proTxHash])).state;
  assert(resetState.PoSeBanHeight >= 0);
  console.log(JSON.stringify({ stage: 'operator-reset', service: resetState.service, poseBanHeight: resetState.PoSeBanHeight }));
  const createdProTxHash = await completeManagement({
    operation: 'register', collateralOutpoint: externalCollateral,
    changes: { service: '1.2.3.5:18369', ownerAddress: keyAddress(ownerKey), votingAddress: keyAddress(ownerKey),
      operatorPublicKey: registeredOperator.publicKey, operatorRewardBasisPoints: 0, payoutAddress: payout },
  }, collateralKey);
  let createdState = (await rpc('protx_info', [createdProTxHash])).state;
  assert.equal(createdState.collateralHeight, externalCollateralHeight);
  assert(createdState.registeredHeight > externalCollateralHeight);
  assert.equal(createdState.ownerAddress, keyAddress(ownerKey));
  assert.equal(createdState.pubKeyOperator, registeredOperator.publicKey);
  const updatedPayout = await rpc('getnewaddress');
  await completeManagement({ operation: 'updateRegistrar', proTxHash: createdProTxHash,
    changes: { operatorPublicKey: rotatedOperator.publicKey, votingAddress: keyAddress(votingKey), payoutAddress: updatedPayout },
  }, ownerKey);
  createdState = (await rpc('protx_info', [createdProTxHash])).state;
  assert.equal(createdState.pubKeyOperator, rotatedOperator.publicKey);
  assert.equal(createdState.votingAddress, keyAddress(votingKey));
  assert.equal(createdState.payoutAddress, updatedPayout);
  assert(createdState.PoSeBanHeight >= 0, 'An operator rotation resets service until recovery');
  await completeManagement({ operation: 'revoke', proTxHash: createdProTxHash, changes: { reason: 2 } }, rotatedOperator);
  createdState = (await rpc('protx_info', [createdProTxHash])).state;
  assert.equal(createdState.revocationReason, 2);
  assert(createdState.PoSeBanHeight >= 0, 'Revocation disables the operator');
  let tamperedAddressRejection;
  const updates = [
    { operation: 'revive service', changes: { service: '1.2.3.4:18369' } },
    { operation: 'add', changes: { nevmAddress: `0x${'12'.repeat(20)}` } },
    { operation: 'update', changes: { nevmAddress: `0x${'34'.repeat(20)}` } },
    { operation: 'remove', changes: { nevmAddress: '' } },
  ];
  for (const update of updates) {
    const prepared = await adapter.prepare({ network: 'regtest', proTxHash, changes: update.changes, xpub: 'vpub-synthetic-regtest-fee-account', changeAddress: feeAddress, feeRate: 10 });
    const context = await adapter.context('regtest', proTxHash);
    const inputs = sdk.decodeSentryTransaction(prepared.request.transactionHex).inputs;
    const previousTransactions = await Promise.all([...new Set(inputs.map((input) => input.txid))].map((txid) => rpc('getrawtransaction', [txid, false])));
    const authorization = await sdk.signSentryOperation(prepared.request, { ...context, previousTransactions, maxFeeSatoshis: '1000000' }, operator);
    const row = { network: 'regtest', protx_hash: proTxHash, prepared };
    const authorized = await adapter.authorize(row, authorization);
    if (!tamperedAddressRejection && update.changes.nevmAddress) {
      // Change one address byte after operator approval, then legitimately
      // re-sign only the fee input. The backend must reject the changed approval.
      const original = bitcoinjs.Psbt.fromBase64(authorized.psbt.psbt, { network });
      const tampered = new bitcoinjs.Psbt({ network });
      tampered.setVersion(original.version); tampered.setLocktime(original.locktime);
      original.txInputs.forEach((input, index) => tampered.addInput({ ...original.data.inputs[index], ...input }));
      original.txOutputs.forEach((output) => {
        const script = Buffer.from(output.script);
        if (script[0] === 0x6a) script[script.length - 1] ^= 1;
        tampered.addOutput({ script, value: output.value });
      });
      const feeSigned = await rpc('walletprocesspsbt', [tampered.toBase64()]);
      assert.equal(feeSigned.complete, true);
      await assert.rejects(adapter.validateSigned(row, feeSigned.psbt), (error) => {
        tamperedAddressRejection = error.code;
        return error.code === 'operation_changed' || error.code === 'invalid_node_authorization';
      });
    }
    const signed = await rpc('walletprocesspsbt', [authorized.psbt.psbt]);
    assert.equal(signed.complete, true);
    const verified = await adapter.validateSigned(row, signed.psbt);
    if (!observed.length) {
      const journal = repository.create(1, 'regtest', proTxHash, prepared);
      assert.equal((await management.submit(1, journal.id, { signedPsbt: signed.psbt })).status, 'submission_unknown');
      simulateOutage = false; now += 30_000;
      assert.equal((await management.retry(1, journal.id, {})).status, 'submitted');
      assert.equal((await management.retry(1, journal.id, {})).status, 'submitted');
      assert.equal(broadcastAttempts, 2, 'A known mempool transaction must not be broadcast again');
      assert.equal(repository.read(journal.id, 1).signed_hex, verified.transactionHex);
      assert.equal(repository.read(journal.id, 1).txid, verified.txid);
    } else assert.equal(await adapter.broadcast(verified.transactionHex), verified.txid);
    assert.deepEqual(await adapter.readback({ ...row, txid: verified.txid }), { confirmed: false, matches: false, known: true });
    await rpc('generatetoaddress', [1, mining]);
    assert.deepEqual(await adapter.readback({ ...row, txid: verified.txid }), { confirmed: true, matches: true });
    const state = (await rpc('protx_info', [proTxHash])).state;
    assert.equal(state.nevmAddress || '', update.changes.nevmAddress || '');
    if (update.changes.service) { assert.equal(state.service, update.changes.service); assert.equal(state.PoSeBanHeight, -1); }
    observed.push({ operation: update.operation, txid: verified.txid, nevmAddress: state.nevmAddress || '' });
  }
  const height = await rpc('getblockcount');
  await rpc('stop');
  await new Promise((done) => daemon.exitCode !== null ? done() : daemon.once('exit', done));
  wallet = false;
  daemon = spawn(resolve(core, 'syscoind'), [...args, '-reindex', `-pqpreparationheight=${height}`,
    '-pqchainlockepochorigin=1440', '-pqregistrationcutoffblocks=288', '-pqrostersnapshotlag=288',
    '-pqfuturehorizonepochs=8', '-pqfinalitypreparation=1'], { stdio: 'ignore' });
  await exec(resolve(core, 'syscoin-cli'), ['-regtest', `-datadir=${datadir}`, `-rpcport=${port}`, '-rpcwait', '-rpcwaittimeout=60', 'getblockchaininfo']);
  if (!(await rpc('listwallets')).includes('sentry-qa')) await rpc('loadwallet', ['sentry-qa']);
  wallet = true;
  while (!(await rpc('mnsync', ['status'])).IsSynced) await rpc('mnsync', ['next']);
  assert.equal((await adapter.capabilities()).collateralRollover, true);
  // The SDK does not authorize regtest owners. Exercise migration and transfer with Core's wallet.
  assert.equal((await adapter.capabilities()).allowShrincsOwner, false);
  const migrationFee = await rpc('getnewaddress', ['', 'p2mr']);
  await rpc('sendtoaddress', [migrationFee, 1]);
  await rpc('generatetoaddress', [1, mining]);
  const cold = await rpc('protx_generate_collateral_key');
  const pqOwner = await rpc('protx_generate_owner_key');
  const voter = await rpc('protx_generate_voting_key');
  const root = address => sdk.sentryP2MRRootFromAddress(address, network.bech32);
  const rolloverTxid = await rpc('protx_update_owner', [proTxHash, pqOwner, migrationFee, voter, cold.address]);
  await rpc('generatetoaddress', [1, mining]);
  const migrated = await rpc('protx_info', [proTxHash]);
  assert.equal(migrated.collateralHash, rolloverTxid);
  assert.equal(migrated.state.registeredHeight, info.state.registeredHeight);
  assert.equal(migrated.state.collateralHeight, info.state.collateralHeight);
  assert.equal(migrated.state.ownerKeyType, 'shrincs-sha256');
  assert.equal(migrated.state.pqOwnerSuite, 'shrincs-sha256');
  assert.equal(migrated.state.pqOwnerCommitment, root(pqOwner));
  assert.equal(migrated.state.pqVotingCommitment, root(voter));
  assert.equal(migrated.state.legacyVotingAddress, owner);
  const nextOwner = await rpc('protx_generate_owner_key');
  const transferTxid = await rpc('protx_update_owner', [proTxHash, nextOwner, migrationFee]);
  const signed = await rpc('getrawtransaction', [transferTxid, false]);
  await rpc('generatetoaddress', [1, mining]);
  const current = async () => (await adapter.context('regtest', proTxHash)).node.pqOwnerRecord;
  assert.equal((await current()).leafVersion, 0xc6);
  assert.equal((await current()).commitment, root(nextOwner));
  await orphanConfirmed(transferTxid);
  assert.equal((await current()).commitment, root(pqOwner));
  assert.equal(await rpc('sendrawtransaction', [signed]), transferTxid);
  assert.equal(await rpc('getrawtransaction', [transferTxid, false]), signed);
  await rpc('generatetoaddress', [1, await rpc('getnewaddress')]);
  assert.equal((await current()).commitment, root(nextOwner));
  console.log(JSON.stringify({ result: 'passed', scope: 'disconnected legacy and PQ preparation regtest', proTxHash, createdProTxHash,
    rolloverTxid, transferTxid, managementLifecycle, tamperedAddressRejection, observed, datadir }, null, 2));
} finally {
  database?.close();
  if (indexer) await new Promise((done) => indexer.close(done));
  await rpc('stop').catch(() => daemon.kill('SIGTERM'));
  await new Promise((done) => daemon.exitCode !== null ? done() : daemon.once('exit', done));
}
