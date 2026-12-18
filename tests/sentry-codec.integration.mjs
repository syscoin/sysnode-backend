import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import express from 'express';
import request from 'supertest';
const sdk = await import(process.env.SENTRY_SDK_TEST_MODULE || '@sidhujag/sysweb3-sentry');
const require = createRequire(import.meta.url);
const syscoinjs = require('syscoinjs-lib');
const { createDefaultSyscoinClient } = require('../lib/proposalPsbt');
const { createSentryAdapter, createConfiguredSentryAdapter } = require('../lib/sentryAdapter');
const { createSentryManagement } = require('../lib/sentryManagement');
const { createSentryRouter } = require('../routes/sentry');
const bitcoinjs = syscoinjs.utils.bitcoinjs;
const network = syscoinjs.utils.syscoinNetworks.testnet;
const ECPair = require('ecpair').ECPairFactory(require('@bitcoinerlab/secp256k1'));
const GENESIS = '0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222';
const PROTX = '23'.repeat(32);

const ownerProfile = f => sdk.readShrincsOwnerReleaseProfile(5700, { chain: 'test', blocks: 10, p2mr: f.deployment.p2mr });
const { SHRINCS_WORKER_BASE64 } = await import('@sidhujag/sysweb3-sentry/shrincs-worker-bytes');
const worker = await WebAssembly.compile(Buffer.from(SHRINCS_WORKER_BASE64, 'base64'));

// The wallet supplies an isolated signing worker. Backend verification always uses the SDK.
async function withOwnerWorker(run) {
  const { exports: wasm } = await WebAssembly.instantiate(worker);
  try { return run(wasm, new Uint8Array(wasm.memory.buffer)); }
  finally { new Uint8Array(wasm.memory.buffer).fill(0); }
}
const ownerCrypto = {
  derivePublicKey: seed => withOwnerWorker((wasm, memory) => {
    memory.set(seed, wasm.seed_address());
    assert.equal(wasm.run_payment(0, 2), 1);
    return new Uint8Array(wasm.memory.buffer).slice(wasm.public_address(), wasm.public_address() + 48);
  }),
  sign: (seed, digest, domain) => withOwnerWorker((wasm, memory) => {
    assert.equal(domain, 'SYS_SENTRY_SHRINCS_OWNER_V1');
    memory.set(seed, wasm.seed_address());
    memory.set(digest, wasm.digest_address());
    assert.equal(wasm.run_payment(1, 2), 1);
    return new Uint8Array(wasm.memory.buffer).slice(wasm.signature_address(), wasm.signature_address() + 5777);
  }),
  verify: (key, digest, domain, signature) => withOwnerWorker((wasm, memory) => {
    assert.equal(domain, 'SYS_SENTRY_SHRINCS_OWNER_V1');
    memory.set(key, wasm.public_address());
    memory.set(digest, wasm.digest_address());
    memory.set(signature, wasm.signature_address());
    return wasm.verify_owner(signature.length) === 1;
  }),
};

async function fixture(era = 'legacy-v3', { preparationActive = era === 'pq-v4', enrolled = true, pqOwner = era === 'pq-v4', banned = false, feeFunds = 1000000n, collateralPublicKey, privateChain = false, releaseNetwork } = {}) {
  const networkKey = releaseNetwork ?? (privateChain ? 'regtest' : 'testnet');
  const chainName = { mainnet: 'main', testnet: 'test', regtest: 'regtest' }[networkKey];
  const network = createDefaultSyscoinClient({ blockbookURL: 'http://127.0.0.1', networkKey }).network;
  const genesisHash = networkKey === 'regtest' ? '28a2c2d251f46fac05ade79085cbcb2ae4ec67ea24f1f1c7b40a348c00521194'
    : releaseNetwork ? ({
      mainnet: '0000022642db0346b6e01c2a397471f4f12e65d4f4251ec96c1f85367a61a7ab',
      testnet: '0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222',
    })[networkKey] : GENESIS;
  const operator = era === 'legacy-v3'
    ? await sdk.importSentryOperatorKey('bls-basic', '00'.repeat(31) + '01')
    : await sdk.deriveSentryOperatorKey('shrincs-sha256', '03'.repeat(48), genesisHash);
  const payer = ECPair.fromPrivateKey(Buffer.from('01'.repeat(32), 'hex'));
  const owner = await sdk.importSentryAuthorityKey('owner', 'secp256k1', '02'.repeat(32));
  const ownerPayment = bitcoinjs.payments.p2wpkh({ pubkey: Buffer.from(owner.publicKey, 'hex'), network });
  const payment = bitcoinjs.payments.p2wpkh({ pubkey: payer.publicKey, network });
  const previous = new bitcoinjs.Transaction();
  previous.addInput(Buffer.alloc(32), 0xffffffff, 0xffffffff, Buffer.from('0101', 'hex'));
  previous.addOutput(payment.output, feeFunds);
  const collateral = bitcoinjs.Transaction.fromHex(previous.toHex()); collateral.locktime = 1;
  const priorCollateral = bitcoinjs.Transaction.fromHex(collateral.toHex()); priorCollateral.locktime = 2;
  if (collateralPublicKey) priorCollateral.outs[0].script = Buffer.from('5220' + sdk.sentryP2MRRoot(genesisHash, 'collateral', collateralPublicKey), 'hex');
  const pqOwnerKey = pqOwner ? await sdk.importSentryAuthorityKey('owner', 'shrincs-sha256', '06'.repeat(48), ownerCrypto) : undefined;
  const ownerRoot = pqOwnerKey && sdk.sentryP2MRRoot(genesisHash, 'owner', pqOwnerKey.publicKey);
  const rpcCalls = [];
  const deployment = { preparationActive };
  if (preparationActive && !releaseNetwork && !privateChain) {
    deployment.shrincsOwnerActive = true;
    deployment.p2mr = { genesisHash, nextBlockHeight: 11, preparationActive: true, shrincsPaymentActive: true,
      paymentSignatureSuite: 'shrincs-sha256-v1', shrincsOwnerActive: true };
  }
  let nevmAddress = '';
  const record = {
    publicKey: operator.publicKey, keyVersion: 1, recordVersion: 2, profile: 1,
    hasGlobalKey: true, active: true, revokedHeight: -1,
    childKeyCommitment: '01000200eb0010000100000064000000' + '66'.repeat(32) + '77'.repeat(32), activatedHeight: 1, genesisHash: genesisHash,
    height: 10, blockHash: 'ff'.repeat(32),
  };
  const node = { proTxHash: PROTX, operatorPublicKey: operator.publicKey, service: '1.2.3.4:18369',
    payoutAddress: payment.address, operatorPayoutAddress: '', operatorReward: 1,
    nevmAddress, operatorPayoutScript: '', collateralOutpoint: { txid: priorCollateral.getId(), vout: 0 },
    ...(pqOwner ? { pqOwnerRecord: { commitment: ownerRoot, leafVersion: 0xc6, keyVersion: 1, activatedHeight: 5, derivationNonce: '00'.repeat(32) } } : {}),
    ...(era === 'pq-v4' ? { globalKeyVersion: 1, pqRecord: { version: 2, profile: 1, keyVersion: 1, publicKey: operator.publicKey, childKeyCommitmentHex: record.childKeyCommitment, activatedHeight: 1 } } : {}),
  };
  const rpcCall = async (method, args) => {
    rpcCalls.push({ method, args });
    if (method === 'getblockchaininfo') return { chain: chainName, blocks: deployment.infoBlocks ?? 10, bestblockhash: deployment.infoBlockHash ?? 'ff'.repeat(32), p2mr: deployment.p2mr };
    if (method === 'getblockhash') return genesisHash;
    if (method === 'protx_capabilities') return { version: 1, genesisHash: genesisHash, network: chainName, era, height: 10, nextBlockHeight: 11, blockHash: 'ff'.repeat(32), requiredCollateralSatoshis: '1000000', ...deployment };
    if (method === 'protx_info') return { proTxHash: PROTX, operatorReward: node.operatorReward, collateralHash: node.collateralOutpoint.txid, collateralIndex: 0, state: { pubKeyOperator: operator.publicKey, ownerAddress: pqOwner ? sdk.sentryP2MRAddress(ownerRoot, network.bech32) : ownerPayment.address,
      registeredHeight: 1,
      ...(pqOwner ? { ownerKeyType: 'shrincs-sha256', pqOwnerSuite: 'shrincs-sha256', pqOwnerCommitment: ownerRoot, pqOwnerKeyVersion: 1, pqOwnerKeyActivationHeight: 5, pqOwnerDerivationNonce: '00'.repeat(32) } : {}),
      votingAddress: payment.address, payoutAddress: node.payoutAddress, operatorPayoutAddress: node.operatorPayoutAddress,
      PoSeBanHeight: banned ? 10 : -1, confirmedHash: '45'.repeat(32), service: node.service, nevmAddress } };
    if (method === 'protx_operator_key_info') { assert.deepEqual(args, [PROTX, true]); return enrolled ? record : { hasGlobalKey: false, active: false, revokedHeight: -1, genesisHash: genesisHash, height: 10, blockHash: 'ff'.repeat(32) }; }
    if (method === 'protx_list') return [{ proTxHash: PROTX, collateralHash: node.collateralOutpoint.txid, collateralIndex: 0 }];
    if (method === 'getrawtransaction') return args[1] === true ? { txid: args[0], blockhash: 'ff'.repeat(32), confirmations: 1 } : args[0] === collateral.getId() ? collateral.toHex()
      : args[0] === priorCollateral.getId() ? priorCollateral.toHex() : previous.toHex();
    if (method === 'gettxout') return { confirmations: 10, scriptPubKey: { hex: Buffer.from(args[0] === priorCollateral.getId() ? priorCollateral.outs[0].script : payment.output).toString('hex') } };
    if (method === 'testmempoolaccept') return [{ allowed: true }];
    if (method === 'sendrawtransaction') return bitcoinjs.Transaction.fromHex(args[0]).getId();
    throw new Error(`unexpected ${method}`);
  };
  const fundingClient = {
    bitcoinjs, network, networkKey,
    async fetchUtxos() { return [{ txid: previous.getId(), vout: 0, confirmations: 1 }, { txid: node.collateralOutpoint.txid, vout: 0, confirmations: 100, address: payment.address, value: '1000000' }, { txid: '34'.repeat(32), vout: 0, confirmations: 1, assetInfo: {} }, { txid: '35'.repeat(32), vout: 0, confirmations: 0 }]; },
    async createTransaction(options, address, outputs, rate, xpub, unspent, forced) {
      assert.deepEqual(unspent.utxos, [{ txid: previous.getId(), vout: 0, confirmations: 1 }]);
      const psbt = new bitcoinjs.Psbt({ network });
      psbt.addInput({ hash: previous.getId(), index: 0, witnessUtxo: { script: payment.output, value: feeFunds } });
      if (forced) {
        assert.equal(forced.length, 1);
        psbt.addInput({ hash: forced[0].txid, index: forced[0].vout, witnessUtxo: { script: payment.output, value: BigInt(forced[0].value) } });
      }
      for (const output of outputs) psbt.addOutput({ script: output.script, value: BigInt(output.value.toString()) });
      const change = feeFunds - 10000n + (forced ? BigInt(forced[0].value) : 0n) - outputs.reduce((sum, o) => sum + BigInt(o.value.toString()), 0n);
      if (change > 0n) {
        psbt.addOutput({ address, value: change });
        psbt.addUnknownKeyValToOutput(outputs.length, { key: Buffer.from('address'), value: Buffer.from(address) });
      }
      return { psbt };
    },
  };
  const adapter = createSentryAdapter({ rpcCall, network: networkKey, genesisHash, sdk, fundingClient });
  return { adapter, rpcCall, fundingClient, record, genesisHash, operator, owner, ownerPayment, ownerRoot, pqOwnerKey, collateral, priorCollateral, payer, payment, previous, node, deployment, rpcCalls, setNEVM: (value) => { nevmAddress = value; } };
}

test('collateral capabilities follow the preparation flag reported by Core', async () => {
  for (const era of ['legacy-v3', 'pq-v4']) {
    const f = await fixture(era);
    for (const preparationActive of [false, true]) {
      f.deployment.preparationActive = preparationActive;
      const caps = await f.adapter.capabilities();
      assert.equal(caps.fundedRegistration, false);
      f.deployment.selectedFundingRegistration = true;
      assert.equal((await f.adapter.capabilities()).selectedFundingRegistration, false);
      delete f.deployment.selectedFundingRegistration;
      f.deployment.fundedRegistration = true;
      assert.equal((await f.adapter.capabilities()).fundedRegistration, preparationActive && era === 'pq-v4');
      assert.equal(caps.collateralRollover, preparationActive);
      for (const name of ['boundCollateralRegistration', 'selectedFundingRegistration']) {
        assert.equal(caps[name], false);
        f.deployment[name] = true;
        assert.equal((await f.adapter.capabilities())[name], preparationActive && era === 'pq-v4');
        delete f.deployment[name];
      }
      delete f.deployment.fundedRegistration;
    }
  }
});

for (const era of ['legacy-v3', 'pq-v4']) test(era + ': a new operator payout requires a registered operator reward', async () => {
  const f = await fixture(era, { preparationActive: true });
  const base = { operation: 'updateService', network: 'testnet', proTxHash: PROTX,
    xpub: 'vpub12345678901234567890', changeAddress: f.payment.address };
  const payout = { ...base, changes: { operatorPayoutAddress: sdk.sentryP2MRAddress('ab'.repeat(32), network.bech32) } };
  for (const reward of [undefined, null, false, '1', {}, [], NaN, Infinity, -Infinity, -0.01, 100.01, 0.001, 1.999]) {
    f.node.operatorReward = reward;
    await assert.rejects(f.adapter.prepare(payout), { code: 'invalid_operator_reward', status: 503 });
  }
  for (const reward of [0.01, 0.29, 99.99, 100]) {
    f.node.operatorReward = reward;
    const prepared = await f.adapter.prepare(payout);
    assert.equal(prepared.review.changes.operatorPayoutScript.next, '5220' + 'ab'.repeat(32));
  }
  f.node.operatorReward = 0;
  await assert.rejects(f.adapter.prepare(payout), { code: 'operator_reward_required', status: 422 });
  f.node.operatorPayoutAddress = payout.changes.operatorPayoutAddress;
  for (const reward of [0, undefined]) {
    f.node.operatorReward = reward;
    const removed = await f.adapter.prepare({ ...base, changes: { operatorPayoutAddress: '' } });
    assert.equal(removed.review.changes.operatorPayoutScript.next, '');
  }
});

test('a new P2MR reward address requires preparation for registration, registrar and service updates', async () => {
  const f = await fixture();
  const payoutAddress = sdk.sentryP2MRAddress('ab'.repeat(32), network.bech32);
  const base = { network: 'testnet', xpub: 'vpub12345678901234567890', changeAddress: f.payment.address };
  const requests = [
    { ...base, operation: 'register', collateralOutpoint: { txid: f.collateral.getId(), vout: 0 },
      changes: { service: f.node.service, ownerAddress: f.ownerPayment.address, votingAddress: f.ownerPayment.address,
        operatorPublicKey: f.operator.publicKey, payoutAddress, operatorRewardBasisPoints: 0 } },
    { ...base, operation: 'updateRegistrar', proTxHash: PROTX, changes: { payoutAddress } },
    { ...base, operation: 'updateService', proTxHash: PROTX, changes: { operatorPayoutAddress: payoutAddress } },
  ];
  for (const request of requests) await assert.rejects(f.adapter.prepare(request), { code: 'P2MR_PAYOUT_INACTIVE' });
  f.node.payoutAddress = f.node.operatorPayoutAddress = payoutAddress;
  await f.adapter.prepare(requests[1]);
  const preserved = await f.adapter.prepare({ ...requests[2], changes: { service: '1.2.3.5:18369' } });
  assert.equal(preserved.review.changes.operatorPayoutScript.next, '5220' + 'ab'.repeat(32));
  f.node.payoutAddress = f.payment.address;
  f.node.operatorPayoutAddress = '';
  f.deployment.preparationActive = true;
  for (const request of requests) await f.adapter.prepare(request);
  const pq = await fixture('pq-v4', { preparationActive: false });
  await assert.rejects(pq.adapter.prepare(requests[2]), { code: 'P2MR_PAYOUT_INACTIVE' });
  pq.deployment.preparationActive = true;
  await pq.adapter.prepare(requests[2]);
});

for (const use of ['payout', 'funding']) test(`a preparation rollback rechecks P2MR ${use} during authorization, submission and retry`, async () => {
  const f = await fixture('legacy-v3', { preparationActive: true });
  const p2mrAddress = sdk.sentryP2MRAddress('ab'.repeat(32), network.bech32);
  const payoutAddress = use === 'payout' ? p2mrAddress : f.payment.address;
  const changeAddress = use === 'funding' ? p2mrAddress : f.payment.address;
  const code = use === 'payout' ? 'P2MR_PAYOUT_INACTIVE' : 'P2MR_FUNDING_INACTIVE';
  const collateralOutpoint = { txid: f.collateral.getId(), vout: 0 };
  const prepared = await f.adapter.prepare({ operation: 'register', network: 'testnet', collateralOutpoint,
    changes: { service: f.node.service, ownerAddress: f.ownerPayment.address, votingAddress: f.ownerPayment.address,
      operatorPublicKey: f.operator.publicKey, payoutAddress, operatorRewardBasisPoints: 0 },
    xpub: 'vpub12345678901234567890', changeAddress });
  const context = { ...await f.adapter.context('testnet', undefined, collateralOutpoint),
    previousTransactions: [f.previous.toHex()], maxFeeSatoshis: '1000000' };
  const collateralKey = await sdk.importSentryAuthorityKey('collateral', 'secp256k1', '01'.repeat(32));
  const authorization = await sdk.signSentryManagementOperation(prepared.request, context, collateralKey);
  const row = { network: 'testnet', protx_hash: collateralOutpoint.txid, prepared };
  const authorized = await f.adapter.authorize(row, authorization);
  const psbt = bitcoinjs.Psbt.fromBase64(authorized.psbt.psbt, { network });
  psbt.signAllInputs(f.payer); psbt.finalizeAllInputs();
  const submitted = await f.adapter.validateSigned(row, psbt.toBase64());
  f.deployment.preparationActive = false;
  await assert.rejects(f.adapter.authorize(row, authorization), { code });
  await assert.rejects(f.adapter.validateSigned(row, psbt.toBase64()), { code });
  await assert.rejects(f.adapter.validateStored({ ...row, signed_hex: submitted.transactionHex, txid: submitted.txid }), { code });
});

for (const era of ['legacy-v3', 'pq-v4']) test(`${era}: prepare -> operator authorization -> fee signing -> exact-byte submission and readback`, async () => {
  const f = await fixture(era);
  const prepared = await f.adapter.prepare({ network: 'testnet', proTxHash: PROTX,
    changes: { nevmAddress: `0x${'56'.repeat(20)}` }, xpub: 'vpub12345678901234567890', changeAddress: f.payment.address });
  const context = { chain: prepared.request.chain, node: f.node, previousTransactions: [f.previous.toHex()], maxFeeSatoshis: '1000000' };
  const authorization = await sdk.signSentryOperation(prepared.request, context, f.operator);
  const row = { network: 'testnet', protx_hash: PROTX, prepared };
  const authorized = await f.adapter.authorize(row, authorization);
  const psbt = bitcoinjs.Psbt.fromBase64(authorized.psbt.psbt, { network });
  const finalOutput = psbt.txOutputs[psbt.txOutputs.length - 1];
  assert.equal(finalOutput.script[0], 0x6a);
  assert.equal(Buffer.from(psbt.data.outputs[0].unknownKeyVals[0].value).toString(), f.payment.address);
  assert.equal(psbt.data.outputs[1].unknownKeyVals, undefined);
  psbt.signAllInputs(f.payer); psbt.finalizeAllInputs();
  const verified = await f.adapter.validateSigned(row, psbt.toBase64());
  assert.equal(await f.adapter.broadcast(verified.transactionHex), verified.txid);
  assert.equal(f.rpcCalls.filter((call) => call.method === 'sendrawtransaction').length, 1);
  f.setNEVM(prepared.review.changes.nevmAddress.next);
  assert.deepEqual(await f.adapter.readback({ ...row, txid: verified.txid }), { confirmed: true, matches: true });
  await assert.rejects(f.adapter.authorize(row, authorization), /node_state_changed/);
  f.setNEVM('');
  const wrong = bitcoinjs.Psbt.fromBase64(authorized.psbt.psbt, { network });
  wrong.setLocktime(10); wrong.signAllInputs(f.payer); wrong.finalizeAllInputs();
  // lockTime is transaction semantics outside Core's operator digest. The
  // backend still binds it to the exact prepared unsigned transaction.
  await assert.rejects(f.adapter.validateSigned(row, wrong.toBase64()));
});

test('an active operator requires the SHA global and scheduled child profiles', async () => {
  const { adapter, record } = await fixture('pq-v4');
  const valid = { ...record };
  for (const change of [{ recordVersion: 1 }, { profile: 2 }, { publicKey: '10'.repeat(32) },
    { childKeyCommitment: '01000100' + valid.childKeyCommitment.slice(8) }]) {
    Object.assign(record, valid, change);
    await assert.rejects(adapter.context('testnet', PROTX), { code: 'invalid_authority_record' });
  }
});

test('context keeps active PQ owners without requiring a removed legacy owner address', async () => {
  const f = await fixture('pq-v4', { pqOwner: true });
  const context = await f.adapter.context('testnet', PROTX);
  assert.equal(context.node.ownerKeyId, '00'.repeat(20));
  assert.deepEqual(context.node.pqOwnerRecord, { commitment: f.ownerRoot, leafVersion: 0xc6, keyVersion: 1, activatedHeight: 5, derivationNonce: '00'.repeat(32) });
});

test('the configured public collateral route returns only the registered transaction with witness stripped', async () => {
  const f = await fixture();
  for (let i = 0; i < 256; ++i) f.priorCollateral.addOutput(f.payment.output, 1000n);
  const stripped = f.priorCollateral.toHex();
  f.node.collateralOutpoint.txid = f.priorCollateral.getId();
  f.priorCollateral.setWitness(0, [Buffer.alloc(1024, 1)]);
  const adapter = createConfiguredSentryAdapter({ rpcCall: f.rpcCall, network: 'testnet', genesisHash: GENESIS, fundingClient: f.fundingClient });
  const app = express();
  app.use('/api/sentry/v1', createSentryRouter({
    management: createSentryManagement({ adapter }),
    sessionMw: { requireAuth: (_req, res) => res.sendStatus(401) },
  }));
  const lookup = (network, proTxHash) => request(app).get('/api/sentry/v1/collateral-transaction').query({ network, proTxHash });
  await lookup('testnet', PROTX).expect(200, { hex: stripped });
  assert.deepEqual(f.rpcCalls.filter(({ method }) => method === 'getrawtransaction').map(({ args }) => args), [[f.node.collateralOutpoint.txid, false]]);
  await lookup('testnet', f.previous.getId()).expect(404, { error: 'node_not_found' });
  await lookup('mainnet', PROTX).expect(409, { error: 'network_unavailable' });
  assert.equal(f.rpcCalls.filter(({ method }) => method === 'getrawtransaction').length, 1);
});

test('after activation the existing ECDSA owner can enroll the first P2MR owner and must preserve payout', async () => {
  const f = await fixture('pq-v4', { pqOwner: false });
  const base = { network: 'testnet', proTxHash: PROTX, xpub: 'vpub12345678901234567890', changeAddress: f.payment.address };
  const ownerAddress = sdk.sentryP2MRAddress('cb'.repeat(32), network.bech32);
  for (const operation of ['updateRegistrar', 'updateService', 'registerOperator', 'rotateOperator', 'revoke']) {
    await assert.rejects(f.adapter.prepare({ ...base, operation, changes: {} }), /owner_enrollment_required/);
  }
  await assert.rejects(f.adapter.prepare({ ...base, operation: 'updateRegistrar',
    changes: { ownerAddress, payoutAddress: f.ownerPayment.address } }), { code: 'INVALID_OWNER_ENROLLMENT' });
  const prepared = await f.adapter.prepare({ ...base, operation: 'updateRegistrar', changes: { ownerAddress } });
  const context = { ...await f.adapter.context('testnet', PROTX), shrincsOwnerReleaseProfile: ownerProfile(f), registeredCollateralTransactionHex: f.priorCollateral.toHex(),
    previousTransactions: [f.previous.toHex()], maxFeeSatoshis: '1000000' };
  const signed = await sdk.signSentryManagementOperation(prepared.request, context, f.owner);
  await f.adapter.authorize({ network: 'testnet', protx_hash: PROTX, prepared }, signed);
});

test('ordinary funded registration proves the cold policy before signing the fee PSBT', async () => {
  const f = await fixture('pq-v4', { preparationActive: true, feeFunds: 2100000n });
  const roleAddress = (role, key) => sdk.sentryP2MRAddress(sdk.sentryP2MRRoot(GENESIS, role, key), network.bech32);
  const collateralAddress = roleAddress('collateral', '37'.repeat(48));
  const cold = sdk.sentryColdKeyCommitment(GENESIS, '37'.repeat(48));
  const body = { network: 'testnet', operation: 'register', changes: {
    service: '1.2.3.5:18369', collateralAddress, collateralKeyCommitment: cold, ownerAddress: roleAddress('owner', '24'.repeat(48)),
    votingAddress: roleAddress('voting', '4a'.repeat(48)), payoutAddress: f.payment.address, operatorRewardBasisPoints: 0,
  }, xpub: 'vpub12345678901234567890', changeAddress: f.payment.address };
  await assert.rejects(f.adapter.prepare(body), { code: 'operation_not_supported' });
  f.deployment.fundedRegistration = true;
  const management = createSentryManagement({ adapter: f.adapter, repository: {
    create: (_userId, _network, _node, prepared) => prepared,
  } });
  const { collateralKeyCommitment, ...withoutCommitment } = body.changes;
  await assert.rejects(management.prepare(1, { ...body, changes: withoutCommitment }), { code: 'invalid_collateral' });
  await assert.rejects(f.adapter.prepare({ ...body, changes: withoutCommitment }), { code: 'invalid_collateral' });
  const boundRoot = sdk.boundCollateralP2MRRoot(GENESIS, cold, f.ownerRoot);
  for (const changes of [
    { ...body.changes, collateralAddress: sdk.sentryP2MRAddress(boundRoot, network.bech32) },
    { ...body.changes, collateralKeyCommitment: '53'.repeat(32) },
  ]) {
    await assert.rejects(f.adapter.prepare({ ...body, changes }), { code: 'collateral_commitment_mismatch' });
  }
  const prepared = await management.prepare(1, body);
  assert.equal(prepared.review.authorizations.length, 0);
  const row = { network: 'testnet', prepared };
  delete f.deployment.fundedRegistration;
  await assert.rejects(f.adapter.authorize(row, prepared.request), { code: 'operation_not_supported' });
  f.deployment.fundedRegistration = true;
  const { psbt } = await f.adapter.authorize(row, prepared.request);
  const signed = bitcoinjs.Psbt.fromBase64(psbt.psbt, { network });
  signed.signAllInputs(f.payer); signed.finalizeAllInputs();
  const validated = await f.adapter.validateSigned(row, signed.toBase64());
  assert.equal(validated.fields.collateralAddress, collateralAddress);
  assert.equal(validated.fields.fundingCollateralKeyCommitment, collateralKeyCommitment);
  assert.equal(validated.fields.collateralSatoshis, '1000000');
  const stored = { ...row, signed_hex: validated.transactionHex, txid: validated.txid };
  await f.adapter.validateStored(stored);
  delete f.deployment.fundedRegistration;
  const admissionCalls = f.rpcCalls.filter(({ method }) => method === 'testmempoolaccept').length;
  await assert.rejects(f.adapter.validateStored(stored), { code: 'operation_not_supported' });
  assert.equal(f.rpcCalls.filter(({ method }) => method === 'testmempoolaccept').length, admissionCalls);
});

test('registration readback matches Core’s empty service without accepting a later endpoint', async () => {
  const f = await fixture('pq-v4', { enrolled: false });
  const row = { network: 'testnet', txid: PROTX,
    prepared: { request: { operation: 'register' }, finalFields: { service: '::' } } };
  f.node.service = '[::]:0';
  assert.deepEqual(await f.adapter.readback(row), { confirmed: true, matches: true });
  f.node.service = '1.2.3.4:18369';
  assert.deepEqual(await f.adapter.readback(row), { confirmed: true, matches: false });
});

test('pre-funded bound registration approves with the bootstrap owner and signs only fee inputs', async () => {
  const f = await fixture('pq-v4', { preparationActive: true });
  f.deployment.boundCollateralRegistration = true;
  const cold = sdk.sentryColdKeyCommitment(GENESIS, '53'.repeat(48));
  const root = sdk.boundCollateralP2MRRoot(GENESIS, cold, f.ownerRoot);
  f.collateral.outs[0].script = Buffer.from('5220' + root, 'hex');
  // A funding transaction can carry many prior input witnesses. Registration uses its txid and output.
  f.collateral.setWitness(0, Array.from({length: 12}, () => Buffer.alloc(5777, 1)));
  const outpoint = { txid: f.collateral.getId(), vout: 0 };
  const body = { network: 'testnet', operation: 'register', collateralOutpoint: outpoint,
    xpub: 'vpub12345678901234567890', changeAddress: f.payment.address,
    changes: { service: '1.2.3.5:18369', payoutAddress: f.payment.address, operatorRewardBasisPoints: 0,
      votingAddress: sdk.sentryP2MRAddress('a7'.repeat(32), network.bech32),
      boundCollateral: { coldKeyCommitment: cold, bootstrapOwnerRoot: f.ownerRoot } } };
  const prepared = await f.adapter.prepare(body);
  assert(sdk.isSentryOwnerDraft(prepared.request));
  const context = { ...await f.adapter.context('testnet', undefined, outpoint), shrincsOwnerReleaseProfile: ownerProfile(f),
    previousTransactions: [f.previous.toHex()], maxFeeSatoshis: '1000000' };
  const stripped = bitcoinjs.Transaction.fromHex(context.registration.collateralTransactionHex);
  assert.equal(stripped.getId(), outpoint.txid);
  assert.equal(stripped.hasWitnesses(), false);
  const derived = sdk.bindSentryOwnerDraft(prepared.request, context, { pqOwnerOpening: f.pqOwnerKey.publicKey,
    pqOwnerCommitment: 'a9'.repeat(32), pqOwnerDerivationNonce: '4d'.repeat(32) });
  const signed = await sdk.signSentryManagementOperation(derived, context, f.pqOwnerKey, 'owner', ownerCrypto);
  const row = { network: 'testnet', prepared };
  const response = await f.adapter.authorize(row, signed);
  const psbt = bitcoinjs.Psbt.fromBase64(response.psbt.psbt, { network });
  assert.equal(psbt.inputCount, 1);
  assert.equal(Buffer.from(psbt.txInputs[0].hash).reverse().toString('hex'), f.previous.getId());
  psbt.signAllInputs(f.payer);
  psbt.finalizeAllInputs();
  const tx = psbt.extractTransaction();
  assert.equal((await f.adapter.validateSigned(row, psbt.toBase64())).txid, tx.getId());
  delete f.deployment.boundCollateralRegistration;
  await assert.rejects(f.adapter.validateStored({ ...row, signed_hex: tx.toHex(), txid: tx.getId() }), { code: 'operation_not_supported' });
});

test('selecting confirmed PAYMENT principal forces it into the registration and selects a separate fee input', async () => {
  const f = await fixture('pq-v4', { preparationActive: true });
  f.deployment.fundedRegistration = true;
  f.deployment.selectedFundingRegistration = true;
  const paymentAddress = sdk.sentryP2MRAddress('c1'.repeat(32), network.bech32);
  const paymentScript = Buffer.from('5220' + 'c1'.repeat(32), 'hex');
  const principal = bitcoinjs.Transaction.fromHex(f.previous.toHex());
  principal.outs[0] = { script: paymentScript, value: 1000000n };
  const fee = bitcoinjs.Transaction.fromHex(principal.toHex());
  fee.outs[0].value = 100000n;
  const coins = new Map([principal, fee].map(tx => [tx.getId(), tx]));
  const rpc = async (method, args) => {
    const coin = coins.get(args?.[0]);
    if (coin && method === 'getrawtransaction') return coin.toHex();
    if (coin && method === 'gettxout') return { confirmations: 2, scriptPubKey: { hex: paymentScript.toString('hex') } };
    return f.rpcCall(method, args);
  };
  const lib = new syscoinjs.SyscoinJSLib(null, undefined, network);
  const fundingClient = { ...f.fundingClient,
    fetchUtxos: async address => { assert.equal(address, paymentAddress);
      return [principal, fee].map(tx => ({ txid: tx.getId(), vout: 0, confirmations: 2, value: String(tx.outs[0].value) })); },
    createTransaction: (options, change, outputs, rate, address, utxos, forced) =>
      lib.createTransaction(options, change, outputs, rate, address, utxos, undefined, forced),
  };
  const adapter = createSentryAdapter({ rpcCall: rpc, network: 'testnet', genesisHash: GENESIS, sdk, fundingClient });
  const cold = sdk.sentryColdKeyCommitment(GENESIS, '37'.repeat(48));
  const root = sdk.sentryCollateralRootFromCommitment(GENESIS, Buffer.from(cold, 'hex').reverse().toString('hex'));
  const body = { network: 'testnet', operation: 'register', feeRate: 1, xpub: paymentAddress, changeAddress: paymentAddress,
    fundingOutpoint: { txid: principal.getId(), vout: 0 },
    changes: { service: '1.2.3.5:18369', collateralAddress: sdk.sentryP2MRAddress(root, network.bech32),
      collateralKeyCommitment: cold, votingAddress: sdk.sentryP2MRAddress('71'.repeat(32), network.bech32),
      ownerAddress: sdk.sentryP2MRAddress(f.ownerRoot, network.bech32), payoutAddress: f.payment.address, operatorRewardBasisPoints: 0 } };
  const prepared = await adapter.prepare(body);
  assert.deepEqual(prepared.request.fundingOutpoint, body.fundingOutpoint);
  const tx = sdk.decodeSentryTransaction(prepared.request.transactionHex);
  assert.deepEqual(new Set(tx.inputs.map(input => input.txid)), new Set(coins.keys()));
  assert(tx.outputs.some(output => output.scriptHex === '5220' + root && output.valueSatoshis === '1000000'));
  const ready = await adapter.authorize({ network: 'testnet', prepared }, prepared.request);
  assert.equal(bitcoinjs.Psbt.fromBase64(ready.psbt.psbt, {network}).inputCount, 2);
  delete f.deployment.selectedFundingRegistration;
  const registration = bitcoinjs.Transaction.fromHex(prepared.request.transactionHex);
  await assert.rejects(adapter.validateStored({ network: 'testnet', prepared, signed_hex: registration.toHex(), txid: registration.getId() }),
    { code: 'operation_not_supported' });
});

test('a PQ vote obtains its collateral key commitment from the confirmed bound output', async () => {
  const f = await fixture('pq-v4', { preparationActive: true });
  const cold = sdk.sentryColdKeyCommitment(GENESIS, '22'.repeat(48));
  const bootstrap = '34'.repeat(32), voter = '48'.repeat(32), proposal = '97'.repeat(32);
  const root = sdk.boundCollateralP2MRRoot(GENESIS, cold, bootstrap);
  const story = JSON.stringify({ type: 1, name: 'payout' });
  let collateralScript = '5220' + root;
  const rpc = async (method, args) => {
    if (method === 'gobject_get') return { Hash: proposal, ObjectType: 1, fLocalValidity: true, fCachedValid: true,
      fCachedDelete: false, DataString: story, DataHex: Buffer.from(story).toString('hex') };
    if (method === 'gettxout') return { confirmations: 2, scriptPubKey: { hex: collateralScript } };
    if (method === 'getblockhash' && args[0] !== 0) return 'ff'.repeat(32);
    assert.notEqual(method, 'getrawtransaction', 'votes get registration membership from the active list');
    const result = await f.rpcCall(method, args);
    if (method === 'protx_capabilities') result.activationHeight = 1;
    if (method === 'protx_info') Object.assign(result.state, { pqOwnerKeyEnrollmentHeight: 1,
      votingAddress: sdk.sentryP2MRAddress(voter, network.bech32), pqVotingCommitment: voter,
      pqVotingKeyVersion: 1, pqVotingKeyActivationHeight: 1,
      boundCollateralKeyCommitment: cold, boundCollateralOwnerRoot: bootstrap });
    return result;
  };
  const adapter = createSentryAdapter({ rpcCall: rpc, network: 'testnet', genesisHash: GENESIS, sdk, fundingClient: f.fundingClient });
  const context = await adapter.votingContext('testnet', proposal, [PROTX]);
  assert.deepEqual(context.nodes[0].boundCollateral, { coldKeyCommitment: cold, bootstrapOwnerRoot: bootstrap });
  collateralScript = '5220' + voter;
  await assert.rejects(adapter.votingContext('testnet', proposal, [PROTX]), { code: 'collateral_commitment_mismatch' });
});

test('collateral rollover enforces old P2WPKH input, public target, equal principal, and wallet-bound owner opening', async () => {
  const f = await fixture('pq-v4', { preparationActive: true, pqOwner: true });
  const commitment = '1345' + '32'.repeat(30);
  const root = sdk.sentryCollateralRootFromCommitment(GENESIS, Buffer.from(commitment, 'hex').reverse().toString('hex'));
  const collateralAddress = sdk.sentryP2MRAddress(root, network.bech32);
  const current = await f.adapter.context('testnet', PROTX, { address: collateralAddress });
  assert.equal(current.node.rolloverCollateralInputScript, 'p2wpkh');
  const request = { network: 'testnet', proTxHash: PROTX, operation: 'updateRegistrar', xpub: 'vpub12345678901234567890',
    changeAddress: f.payment.address, changes: { collateralAddress, collateralKeyCommitment: commitment } };
  await assert.rejects(f.adapter.prepare({ ...request, changes: { ...request.changes, collateralKeyCommitment: '51'.repeat(32) } }), /collateral_commitment_mismatch/);
  const prepared = await f.adapter.prepare(request);
  const details = sdk.inspectSentryOwnerDraft(prepared.request);
  assert.equal(details.rollover.valueSatoshis, '1000000');
  assert.equal(details.rollover.scriptHex, '5220' + root);
  assert(!prepared.request.transactionHex.includes(f.pqOwnerKey.publicKey));
  const context = { ...current, shrincsOwnerReleaseProfile: ownerProfile(f), previousTransactions: [f.previous.toHex(), f.priorCollateral.toHex()], maxFeeSatoshis: '1000000' };
  const opened = sdk.bindSentryOwnerDraft(prepared.request, context, { pqOwnerOpening: f.pqOwnerKey.publicKey,
    pqOwnerCommitment: sdk.sentryP2MRRoot(GENESIS, 'owner', '59'.repeat(48)), pqOwnerDerivationNonce: '07'.repeat(32) });
  const authority = await sdk.signSentryManagementOperation(opened, context, f.pqOwnerKey, 'owner', ownerCrypto);
  assert.equal(authority.complete, true);
  const row = { network: 'testnet', protx_hash: PROTX, prepared };
  const { psbt } = await f.adapter.authorize(row, authority);
  const signed = bitcoinjs.Psbt.fromBase64(psbt.psbt, { network });
  signed.signAllInputs(f.payer); signed.finalizeAllInputs();
  const valid = await f.adapter.validateSigned(row, signed.toBase64());
  assert.equal(valid.fields.collateralAddress, collateralAddress);
  await f.adapter.validateStored({ ...row, signed_hex: valid.transactionHex, txid: valid.txid });
  await assert.rejects(f.adapter.validateStored({ ...row, protx_hash: '19'.repeat(32), signed_hex: valid.transactionHex, txid: valid.txid }), /registered_collateral_spend/);
});

test('banned nodes may restore service but cannot change their NEVM address', async () => {
  const f = await fixture('legacy-v3', { banned: true });
  const base = { network: 'testnet', proTxHash: PROTX, xpub: 'vpub12345678901234567890', changeAddress: f.payment.address };
  await assert.rejects(f.adapter.prepare({ ...base, changes: { nevmAddress: `0x${'56'.repeat(20)}` } }), /node_banned/);
  const prepared = await f.adapter.prepare({ ...base, changes: { service: '1.2.3.5:18369' } });
  assert.equal(prepared.review.changes.service.next, '1.2.3.5:18369');
  assert.equal(prepared.review.changes.nevmAddress.next, '');
});

test('operator preparation requires owner and new operator proof before fee PSBT', async () => {
  const f = await fixture('legacy-v3', { preparationActive: true, enrolled: false });
  const candidate = await sdk.deriveSentryOperatorKey('shrincs-sha256', '04'.repeat(48), GENESIS);
  const prepared = await f.adapter.prepare({ operation: 'registerOperator', network: 'testnet', proTxHash: PROTX,
    changes: { operatorPublicKey: candidate.publicKey, childKeyCommitment: '01000200eb0010000100000064000000' + '66'.repeat(32) + '77'.repeat(32), keyVersion: 1 },
    xpub: 'vpub12345678901234567890', changeAddress: f.payment.address });
  const context = { ...await f.adapter.context('testnet', PROTX), shrincsOwnerReleaseProfile: ownerProfile(f), registeredCollateralTransactionHex: f.priorCollateral.toHex(),
    previousTransactions: [f.previous.toHex()], maxFeeSatoshis: '1000000' };
  const row = { network: 'testnet', protx_hash: PROTX, prepared };
  const ownerSigned = await sdk.signSentryManagementOperation(prepared.request, context, f.owner);
  assert.equal(ownerSigned.complete, false);
  await assert.rejects(f.adapter.authorize(row, ownerSigned), /invalid_node_authorization/);
  const key = await sdk.importSentryAuthorityKey('operator', candidate.scheme, candidate.secretKey, undefined, GENESIS);
  const complete = await sdk.signSentryManagementOperation({ ...prepared.request, transactionHex: ownerSigned.transactionHex }, context, key);
  assert.equal(complete.complete, true);
  await f.adapter.authorize(row, complete);
});

test('operator preparation checks the confirmed collateral before offering the candidate for approval', async () => {
  const candidate = await sdk.deriveSentryOperatorKey('shrincs-sha256', '04'.repeat(48), GENESIS);
  const f = await fixture('legacy-v3', { preparationActive: true, enrolled: false, collateralPublicKey: candidate.publicKey });
  // The collateral can come from a historical batch larger than a Sentry update.
  for (let i = 0; i < 256; ++i) f.priorCollateral.addOutput(f.payment.output, 1000n);
  f.node.collateralOutpoint.txid = f.priorCollateral.getId();
  await assert.rejects(f.adapter.prepare({ operation: 'registerOperator', network: 'testnet', proTxHash: PROTX,
    changes: { operatorPublicKey: candidate.publicKey, childKeyCommitment: '01000200eb0010000100000064000000' + '66'.repeat(32) + '77'.repeat(32), keyVersion: 1 },
    xpub: 'vpub12345678901234567890', changeAddress: f.payment.address }), { code: 'KEY_REUSE' });
  assert(f.rpcCalls.some(({ method, args }) => method === 'getrawtransaction' && args[0] === f.priorCollateral.getId() && args[1] === false));
});

test('legacy registration and owner update use separate required authorities before fee signing', async () => {
  const f = await fixture();
  const collateralKey = await sdk.importSentryAuthorityKey('collateral', 'secp256k1', '01'.repeat(32));
  const registration = await f.adapter.prepare({ operation: 'register', network: 'testnet', collateralOutpoint: { txid: f.collateral.getId(), vout: 0 },
    changes: { service: '1.2.3.4:18369', ownerAddress: f.ownerPayment.address, votingAddress: f.ownerPayment.address, operatorPublicKey: f.operator.publicKey,
      payoutAddress: f.payment.address, operatorRewardBasisPoints: 0 }, xpub: 'vpub12345678901234567890', changeAddress: f.payment.address });
  const registrationContext = await f.adapter.context('testnet', undefined, registration.collateralOutpoint);
  const signedRegistration = await sdk.signSentryManagementOperation(registration.request,
    { ...registrationContext, previousTransactions: [f.previous.toHex()], maxFeeSatoshis: '1000000' }, collateralKey);
  assert.equal(signedRegistration.complete, true);
  const registrationRow = { network: 'testnet', protx_hash: f.collateral.getId(), prepared: registration };
  const authorized = await f.adapter.authorize(registrationRow, signedRegistration);
  const funded = bitcoinjs.Psbt.fromBase64(authorized.psbt.psbt, { network }); funded.signAllInputs(f.payer); funded.finalizeAllInputs();
  await f.adapter.validateSigned(registrationRow, funded.toBase64());
  const update = await f.adapter.prepare({ operation: 'updateRegistrar', network: 'testnet', proTxHash: PROTX,
    changes: { payoutAddress: f.ownerPayment.address }, xpub: 'vpub12345678901234567890', changeAddress: f.payment.address });
  const updateContext = await f.adapter.context('testnet', PROTX);
  const signed = await sdk.signSentryManagementOperation(update.request, { ...updateContext, previousTransactions: [f.previous.toHex()], maxFeeSatoshis: '1000000' }, f.owner);
  assert.equal(signed.complete, true);
  await f.adapter.authorize({ network: 'testnet', protx_hash: PROTX, prepared: update }, signed);
});

for (const era of ['legacy-v3', 'pq-v4']) test(`${era}: revocation requires the registered operator key`, async () => {
  const f = await fixture(era);
  const prepared = await f.adapter.prepare({ operation: 'revoke', network: 'testnet', proTxHash: PROTX,
    changes: { reason: 1 }, xpub: 'vpub12345678901234567890', changeAddress: f.payment.address });
  const context = { ...await f.adapter.context('testnet', PROTX), previousTransactions: [f.previous.toHex()], maxFeeSatoshis: '1000000' };
  const key = await sdk.importSentryAuthorityKey('operator', f.operator.scheme, f.operator.secretKey, undefined, GENESIS);
  const signed = await sdk.signSentryManagementOperation(prepared.request, context, key);
  assert.equal(signed.complete, true);
  await f.adapter.authorize({ network: 'testnet', protx_hash: PROTX, prepared }, signed);
});

for (const releaseNetwork of ['regtest', 'testnet', 'mainnet']) test(
  `${releaseNetwork} HD registration requires the same-tip release suite, scopes fee sizing and reserves distinct change`, async () => {
  const f = await fixture('pq-v4', { preparationActive: true, releaseNetwork });
  const { genesisHash } = f;
  const network = f.fundingClient.network;
  const changeAddress = sdk.sentryP2MRAddress('d3'.repeat(32), network.bech32);
  f.deployment.fundedRegistration = true;
  f.deployment.selectedFundingRegistration = true;
  const paymentAddress = sdk.sentryP2MRAddress('c1'.repeat(32), network.bech32);
  const paymentScript = Buffer.from('5220' + 'c1'.repeat(32), 'hex');
  const principal = bitcoinjs.Transaction.fromHex(f.previous.toHex());
  principal.outs[0] = { script: paymentScript, value: 1200000n };
  const fee = bitcoinjs.Transaction.fromHex(principal.toHex());
  fee.outs[0].value = 100000n;
  const coins = new Map([principal, fee].map(tx => [tx.getId(), tx]));
  const rpc = async (method, args) => {
    const coin = coins.get(args?.[0]);
    if (coin && method === 'getrawtransaction') return coin.toHex();
    if (coin && method === 'gettxout') return { confirmations: 2, scriptPubKey: { hex: paymentScript.toString('hex') } };
    return f.rpcCall(method, args);
  };
  const lib = new syscoinjs.SyscoinJSLib(null, undefined, network);
  const fundingClient = { ...f.fundingClient,
    fetchUtxos: async address => { assert.equal(address, paymentAddress);
      return [principal, fee].map(tx => ({ txid: tx.getId(), vout: 0, confirmations: 2, value: String(tx.outs[0].value) })); },
    createTransaction: (options, change, outputs, rate, address, utxos, forced) => {
      assert.deepEqual(options.shrincsPayment, {
        status: { chain: { mainnet: 'main', testnet: 'test', regtest: 'regtest' }[releaseNetwork], blocks: 10, p2mr: {
          genesisHash, nextBlockHeight: 11, preparationActive: true, shrincsPaymentActive: true, paymentSignatureSuite: 'shrincs-sha256-v1',
        } }, addresses: [paymentAddress],
      });
      assert.equal(options.regtestShrincsPaymentAddresses, undefined);
      assert.equal(utxos.utxos.length, change === address ? 2 : 1);
      assert.equal(syscoinjs.utils.sanitizeBlockbookUTXOs(address, utxos, network, options).utxos[0].type, 'P2MR_SHRINCS_STATELESS');
      return lib.createTransaction(options, change, outputs, rate, address, utxos, undefined, forced);
    },
  };
  const adapter = createSentryAdapter({ rpcCall: rpc, network: releaseNetwork, genesisHash, sdk, fundingClient });
  const cold = sdk.sentryColdKeyCommitment(genesisHash, '37'.repeat(48));
  const root = sdk.sentryCollateralRootFromCommitment(genesisHash, Buffer.from(cold, 'hex').reverse().toString('hex'));
  const body = { network: releaseNetwork, operation: 'register', feeRate: 1, xpub: paymentAddress, changeAddress, fundingProfile: 'p2mr-hd-v1',
    fundingOutpoint: { txid: principal.getId(), vout: 0 },
    changes: { service: '1.2.3.5:18369', collateralAddress: sdk.sentryP2MRAddress(root, network.bech32),
      collateralKeyCommitment: cold, votingAddress: sdk.sentryP2MRAddress('71'.repeat(32), network.bech32),
      ownerAddress: sdk.sentryP2MRAddress(f.ownerRoot, network.bech32), payoutAddress: f.payment.address, operatorRewardBasisPoints: 0 } };
  await assert.rejects(adapter.prepare(body), { code: 'selected_p2mr_account_required' });
  const imported = { ...body, fundingProfile: undefined, changeAddress: paymentAddress };
  await assert.rejects(adapter.prepare(imported), { code: 'selected_p2mr_account_required' });
  const next = { genesisHash, nextBlockHeight: 11, preparationActive: true, shrincsPaymentActive: true,
    paymentSignatureSuite: 'shrincs-sha256-v1', shrincsOwnerActive: true };
  f.deployment.p2mr = { ...next, paymentSignatureSuite: undefined };
  f.deployment.shrincsOwnerActive = true;
  await assert.rejects(adapter.prepare(body), { code: 'selected_p2mr_account_required' });
  if (releaseNetwork === 'testnet') {
    for (const invalid of [{ genesisHash: '12'.repeat(32) }, { preparationActive: false },
      { shrincsPaymentActive: false }, { paymentSignatureSuite: 'unknown' }, { nextBlockHeight: 12 }]) {
      f.deployment.p2mr = { ...next, ...invalid };
      assert.equal((await adapter.capabilities()).shrincsPaymentActive, false);
    }
    f.deployment.p2mr = next;
    f.deployment.infoBlocks = 11;
    assert.equal((await adapter.capabilities()).shrincsPaymentActive, false);
    delete f.deployment.infoBlocks;
    f.deployment.nextBlockHeight = 12;
    assert.equal((await adapter.capabilities()).shrincsPaymentActive, false);
    delete f.deployment.nextBlockHeight;
    f.deployment.infoBlockHash = 'af'.repeat(32);
    assert.equal((await adapter.capabilities()).shrincsPaymentActive, false);
    delete f.deployment.infoBlockHash;
    f.deployment.preparationActive = false;
    assert.equal((await adapter.capabilities()).shrincsPaymentActive, false);
    f.deployment.preparationActive = true;
    f.deployment.p2mr = { ...next, shrincsOwnerActive: false };
    assert.equal((await adapter.capabilities()).allowShrincsOwner, false);
    f.deployment.p2mr = next;
    f.deployment.shrincsOwnerActive = false;
    const paymentOnly = await adapter.capabilities();
    assert.equal(paymentOnly.shrincsPaymentActive, true);
    assert.equal(paymentOnly.allowShrincsOwner, false);
    f.deployment.shrincsOwnerActive = true;
  }
  f.deployment.p2mr = { ...next };
  const flags = await adapter.capabilities();
  assert.equal(flags.shrincsPaymentActive, true);
  const publicNetwork = releaseNetwork !== 'regtest';
  assert.equal(flags.schemes.includes('shrincs-sha256'), publicNetwork);
  assert.equal(flags.allowShrincsOwner, publicNetwork);
  assert.equal(Object.hasOwn(flags, 'shrincsPaymentStatus'), false);
  const context = await adapter.context(releaseNetwork, undefined, { address: body.changes.collateralAddress, vout: 0 });
  assert.equal(Object.hasOwn(context, 'shrincsPaymentStatus'), false);
  await assert.rejects(adapter.prepare({ ...body, changeAddress: paymentAddress }), { code: 'bad_change_address' });
  await assert.rejects(adapter.prepare({ ...body, fundingOutpoint: undefined }), { code: 'selected_p2mr_account_required' });
  const changes = { ...body.changes, ownerLeafVersion: 0xc6 };
  if (!publicNetwork) {
    await assert.rejects(adapter.prepare(body), { code: 'operation_not_supported' });
    await assert.rejects(adapter.prepare({ ...body, changes }), { code: 'operation_not_supported' });
    return;
  }
  const prepared = await adapter.prepare(body);
  const tx = sdk.decodeSentryTransaction(prepared.request.transactionHex);
  assert.deepEqual(tx.inputs.map(input => input.txid), [principal.getId()]);
  assert.ok(tx.outputs.some(o => o.scriptHex === '5220' + 'd3'.repeat(32)));
  assert.equal(prepared.usesShrincsFunding, true);
  const owner = await adapter.prepare({ ...body, changes });
  assert.equal(owner.usesShrincsOwner, true);
  assert.equal(sdk.inspectSentryManagementOperation(owner.request).requiresShrincsOwner, true);
  assert.equal(prepared.request.transactionHex, owner.request.transactionHex);
  const fixed = await adapter.prepare(imported);
  assert.equal(fixed.usesShrincsFunding, true);
  assert.ok(sdk.decodeSentryTransaction(fixed.request.transactionHex).outputs.some(o => o.scriptHex === paymentScript.toString('hex')));
  const priced = bitcoinjs.Transaction.fromHex(prepared.request.transactionHex);
  priced.setWitness(0, [Buffer.alloc(5777), Buffer.alloc(48), Buffer.alloc(68), Buffer.alloc(33)]);
  const actualFee = 1200000n - priced.outs.reduce((sum, output) => sum + output.value, 0n);
  assert.ok(actualFee >= BigInt(priced.virtualSize()), 'quoted fee must cover the full stateless spending witness');
  const realBuild = fundingClient.createTransaction;
  fundingClient.createTransaction = async (...args) => {
    const funded = await realBuild(...args);
    funded.psbt.addOutput({ address: f.payment.address, value: 1n });
    return funded;
  };
  await assert.rejects(adapter.prepare(body), { code: 'invalid_funding_outputs' });
  fundingClient.createTransaction = realBuild;
  f.deployment.p2mr.nextBlockHeight = 12;
  assert.equal((await adapter.capabilities()).schemes.includes('shrincs-sha256'), false);
  await assert.rejects(adapter.validateStored({ network: releaseNetwork, prepared, signed_hex: prepared.request.transactionHex,
    txid: bitcoinjs.Transaction.fromHex(prepared.request.transactionHex).getId() }), { code: 'operation_not_supported' });
});

for (const releaseNetwork of ['mainnet', 'testnet']) test(`${releaseNetwork} SHRINCS owner enrollment refreshes the profile at authorization`, async () => {
  const f = await fixture('pq-v4', { preparationActive: true, pqOwner: false, releaseNetwork });
  const main = releaseNetwork === 'mainnet';
  f.deployment.shrincsOwnerActive = true;
  f.deployment.p2mr = { genesisHash: f.genesisHash, nextBlockHeight: 11, preparationActive: true, shrincsPaymentActive: true,
    paymentSignatureSuite: 'shrincs-sha256-v1', shrincsOwnerActive: true };
  const root = sdk.sentryP2MRRoot(f.genesisHash, 'owner', '42'.repeat(48), 0xc6);
  const ownerAddress = sdk.sentryP2MRAddress(root, f.fundingClient.network.bech32);
  const prepared = await f.adapter.prepare({ operation: 'updateRegistrar', network: releaseNetwork, proTxHash: PROTX,
    xpub: (main ? 'zpub' : 'vpub') + '12345678901234567890', changeAddress: f.payment.address,
    changes: { ownerAddress, nextOwnerLeafVersion: 0xc6 } });
  assert.equal(prepared.usesShrincsOwner, true);
  const context = { ...await f.adapter.context(releaseNetwork, PROTX), registeredCollateralTransactionHex: f.priorCollateral.toHex(),
    previousTransactions: [f.previous.toHex()], maxFeeSatoshis: '1000000' };
  assert.equal(Object.hasOwn(context, 'shrincsOwnerReleaseProfile'), false);
  const profile = sdk.readShrincsOwnerReleaseProfile(main ? 57 : 5700, await f.rpcCall('getblockchaininfo'));
  const signed = await sdk.signSentryManagementOperation(prepared.request, { ...context, shrincsOwnerReleaseProfile: profile }, f.owner);
  const row = { network: releaseNetwork, protx_hash: PROTX, prepared };
  await f.adapter.authorize(row, signed);
  f.deployment.p2mr.shrincsOwnerActive = false;
  await assert.rejects(f.adapter.authorize(row, signed), { code: 'operation_not_supported' });
});

test('management recognizes the owner type and suite emitted by Core', async () => {
  const f = await fixture('pq-v4', { preparationActive: true, releaseNetwork: 'testnet' });
  const root = sdk.sentryP2MRRoot(f.genesisHash, 'owner', '41'.repeat(48), 0xc6);
  let suite = 'shrincs-sha256';
  const rpc = async (method, args) => {
    const reply = await f.rpcCall(method, args);
    if (method === 'protx_info') Object.assign(reply.state, {
      ownerKeyType: 'shrincs-sha256', pqOwnerSuite: suite, pqOwnerCommitment: root,
      ownerAddress: sdk.sentryP2MRAddress(root, 'tsys'),
    });
    return reply;
  };
  const adapter = createSentryAdapter({ rpcCall: rpc, network: 'testnet', genesisHash: f.genesisHash, sdk, fundingClient: f.fundingClient });
  const context = await adapter.context('testnet', PROTX);
  assert.equal(context.node.pqOwnerRecord.leafVersion, 0xc6);
  assert.equal(context.node.pqOwnerRecord.commitment, root);
  suite = 'slh-shake-128s';
  await assert.rejects(adapter.context('testnet', PROTX), { code: 'invalid_authority_record' });
});


test('legacy owners omit every PQ owner field in Core RPC responses', async () => {
  const f = await fixture();
  let fields = { ownerKeyType: 'ecdsa' };
  const rpcCall = async (method, args) => {
    const response = await f.rpcCall(method, args);
    if (method === 'protx_info') Object.assign(response.state, fields);
    return response;
  };
  const adapter = createSentryAdapter({ rpcCall, network: 'testnet', genesisHash: f.genesisHash, sdk, fundingClient: f.fundingClient });
  assert.equal((await adapter.context('testnet', PROTX)).node.pqOwnerRecord, undefined);
  for (const [name, value] of Object.entries({
    pqOwnerSuite: null, pqOwnerKeyVersion: 0, pqOwnerCommitment: '', pqOwnerDerivationNonce: null,
    pqOwnerKeyActivationHeight: 0, pqOwnerKeyEnrollmentHeight: 0,
  })) {
    fields = { ownerKeyType: 'ecdsa', [name]: value };
    await assert.rejects(adapter.context('testnet', PROTX), { code: 'invalid_authority_record' });
  }
});

test('private Sentry initialization isolates failures and requires the exact regtest genesis', async () => {
  const f = await fixture('legacy-v3', { privateChain: true });
  let attempts = 0;
  const options = { network: 'regtest', genesisHash: f.genesisHash, rpcCall: f.rpcCall,
    createRegtestFundingClient() { attempts++; throw new Error('fixture initialization failed'); } };
  assert.equal(createConfiguredSentryAdapter({ ...options, genesisHash: GENESIS }), null);
  assert.equal(attempts, 0);
  assert.equal(createConfiguredSentryAdapter(options), null);
  assert.equal(attempts, 1);
  const configured = createConfiguredSentryAdapter({ ...options, createRegtestFundingClient: () => f.fundingClient });
  assert.equal((await configured.capabilities()).network, 'regtest');
});
