import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import express from 'express';
import request from 'supertest';
const sdk = await import(process.env.SENTRY_SDK_TEST_MODULE || '@sidhujag/sysweb3-sentry');
const require = createRequire(import.meta.url);
const syscoinjs = require('syscoinjs-lib');
const { createSentryAdapter, createConfiguredSentryAdapter } = require('../lib/sentryAdapter');
const { createSentryManagement } = require('../lib/sentryManagement');
const { createSentryRouter } = require('../routes/sentry');
const bitcoinjs = syscoinjs.utils.bitcoinjs;
const network = syscoinjs.utils.syscoinNetworks.testnet;
const ECPair = require('ecpair').ECPairFactory(require('@bitcoinerlab/secp256k1'));
const GENESIS = '12'.repeat(32);
const PROTX = '23'.repeat(32);

async function fixture(era = 'legacy-v3', { preparationActive = false, enrolled = true, pqOwner = era === 'pq-v4', banned = false, feeFunds = 1000000n, collateralPublicKey } = {}) {
  const operator = era === 'legacy-v3'
    ? await sdk.importSentryOperatorKey('bls-basic', '00'.repeat(31) + '01')
    : await sdk.deriveSentryOperatorKey('slh-dsa-shake-128s', '03'.repeat(48));
  const payer = ECPair.fromPrivateKey(Buffer.from('01'.repeat(32), 'hex'));
  const owner = await sdk.importSentryAuthorityKey('owner', 'secp256k1', '02'.repeat(32));
  const ownerPayment = bitcoinjs.payments.p2wpkh({ pubkey: Buffer.from(owner.publicKey, 'hex'), network });
  const payment = bitcoinjs.payments.p2wpkh({ pubkey: payer.publicKey, network });
  const previous = new bitcoinjs.Transaction();
  previous.addInput(Buffer.alloc(32), 0xffffffff, 0xffffffff, Buffer.from('0101', 'hex'));
  previous.addOutput(payment.output, feeFunds);
  const collateral = bitcoinjs.Transaction.fromHex(previous.toHex()); collateral.locktime = 1;
  const priorCollateral = bitcoinjs.Transaction.fromHex(collateral.toHex()); priorCollateral.locktime = 2;
  if (collateralPublicKey) priorCollateral.outs[0].script = Buffer.from('5220' + sdk.sentryP2MRRoot(GENESIS, 'collateral', collateralPublicKey), 'hex');
  const pqOwnerKey = pqOwner ? await sdk.importSentryAuthorityKey('owner', 'slh-dsa-shake-128s',
    (await sdk.deriveSentryOperatorKey('slh-dsa-shake-128s', '06'.repeat(48))).secretKey) : undefined;
  const ownerRoot = pqOwnerKey && sdk.sentryP2MRRoot(GENESIS, 'owner', pqOwnerKey.publicKey);
  const rpcCalls = [];
  const deployment = { preparationActive };
  let nevmAddress = '';
  const record = {
    publicKey: operator.publicKey, keyVersion: 1, recordVersion: 1, profile: 1,
    hasGlobalKey: true, active: true, revokedHeight: -1,
    childKeyCommitment: '01000200eb0010000100000064000000' + '66'.repeat(32) + '77'.repeat(32), activatedHeight: 1, genesisHash: GENESIS,
    height: 10, blockHash: 'ff'.repeat(32),
  };
  const node = { proTxHash: PROTX, operatorPublicKey: operator.publicKey, service: '1.2.3.4:18369',
    payoutAddress: payment.address, operatorPayoutAddress: '',
    nevmAddress, operatorPayoutScript: '', collateralOutpoint: { txid: priorCollateral.getId(), vout: 0 },
    ...(pqOwner ? { pqOwnerRecord: { commitment: ownerRoot, keyVersion: 1, activatedHeight: 5, derivationNonce: '00'.repeat(32) } } : {}),
    ...(era === 'pq-v4' ? { globalKeyVersion: 1, pqRecord: { version: 1, profile: 1, keyVersion: 1, publicKey: operator.publicKey, childKeyCommitmentHex: record.childKeyCommitment, activatedHeight: 1 } } : {}),
  };
  const rpcCall = async (method, args) => {
    rpcCalls.push({ method, args });
    if (method === 'getblockchaininfo') return { chain: 'test' };
    if (method === 'getblockhash') return GENESIS;
    if (method === 'protx_capabilities') return { version: 1, genesisHash: GENESIS, network: 'test', era, height: 10, blockHash: 'ff'.repeat(32), requiredCollateralSatoshis: '1000000', ...deployment };
    if (method === 'protx_info') return { proTxHash: PROTX, collateralHash: node.collateralOutpoint.txid, collateralIndex: 0, state: { pubKeyOperator: operator.publicKey, ownerAddress: pqOwner ? sdk.sentryP2MRAddress(ownerRoot, network.bech32) : ownerPayment.address,
      ...(pqOwner ? { ownerKeyType: 'slh-dsa', pqOwnerCommitment: ownerRoot, pqOwnerKeyVersion: 1, pqOwnerKeyActivationHeight: 5, pqOwnerDerivationNonce: '00'.repeat(32) } : {}),
      votingAddress: payment.address, payoutAddress: node.payoutAddress, operatorPayoutAddress: node.operatorPayoutAddress,
      PoSeBanHeight: banned ? 10 : -1, confirmedHash: '45'.repeat(32), service: node.service, nevmAddress } };
    if (method === 'protx_operator_key_info') { assert.deepEqual(args, [PROTX, true]); return enrolled ? record : { hasGlobalKey: false, active: false, revokedHeight: -1, genesisHash: GENESIS, height: 10, blockHash: 'ff'.repeat(32) }; }
    if (method === 'protx_list') return [{ proTxHash: PROTX, collateralHash: node.collateralOutpoint.txid, collateralIndex: 0 }];
    if (method === 'getrawtransaction') return args[1] === true ? { txid: args[0], blockhash: 'ff'.repeat(32), confirmations: 1 } : args[0] === collateral.getId() ? collateral.toHex()
      : args[0] === priorCollateral.getId() ? priorCollateral.toHex() : previous.toHex();
    if (method === 'gettxout') return { confirmations: 10, scriptPubKey: { hex: Buffer.from(args[0] === priorCollateral.getId() ? priorCollateral.outs[0].script : payment.output).toString('hex') } };
    if (method === 'testmempoolaccept') return [{ allowed: true }];
    if (method === 'sendrawtransaction') return bitcoinjs.Transaction.fromHex(args[0]).getId();
    throw new Error(`unexpected ${method}`);
  };
  const fundingClient = {
    bitcoinjs, network, networkKey: 'testnet',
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
  const adapter = createSentryAdapter({ rpcCall, network: 'testnet', genesisHash: GENESIS, sdk, fundingClient });
  return { adapter, rpcCall, fundingClient, operator, owner, ownerPayment, ownerRoot, pqOwnerKey, collateral, priorCollateral, payer, payment, previous, node, deployment, rpcCalls, setNEVM: (value) => { nevmAddress = value; } };
}

test('collateral capabilities follow the preparation flag reported by Core', async () => {
  for (const era of ['legacy-v3', 'pq-v4']) {
    const f = await fixture(era);
    for (const preparationActive of [false, true]) {
      f.deployment.preparationActive = preparationActive;
      const caps = await f.adapter.capabilities();
      assert.equal(caps.fundedRegistration, preparationActive && era === 'pq-v4');
      assert.equal(caps.collateralRollover, preparationActive);
    }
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
  const pq = await fixture('pq-v4');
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

test('context keeps active PQ owners without requiring a removed legacy owner address', async () => {
  const f = await fixture('pq-v4', { pqOwner: true });
  const context = await f.adapter.context('testnet', PROTX);
  assert.equal(context.node.ownerKeyId, '00'.repeat(20));
  assert.deepEqual(context.node.pqOwnerRecord, { commitment: f.ownerRoot, keyVersion: 1, activatedHeight: 5, derivationNonce: '00'.repeat(32) });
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
  const context = { ...await f.adapter.context('testnet', PROTX), registeredCollateralTransactionHex: f.priorCollateral.toHex(),
    previousTransactions: [f.previous.toHex()], maxFeeSatoshis: '1000000' };
  const signed = await sdk.signSentryManagementOperation(prepared.request, context, f.owner);
  await f.adapter.authorize({ network: 'testnet', protx_hash: PROTX, prepared }, signed);
});

test('funded P2MR registration builds a signable fee PSBT with exactly the selected collateral', async () => {
  const f = await fixture('pq-v4', { preparationActive: true, feeFunds: 2100000n });
  const roleAddress = (role, key) => sdk.sentryP2MRAddress(sdk.sentryP2MRRoot(GENESIS, role, key), network.bech32);
  const collateralAddress = roleAddress('collateral', '37'.repeat(32));
  const prepared = await f.adapter.prepare({ network: 'testnet', operation: 'register', changes: {
    service: '1.2.3.5:18369', collateralAddress, ownerAddress: roleAddress('owner', '24'.repeat(32)),
    votingAddress: roleAddress('voting', '4a'.repeat(32)), payoutAddress: f.payment.address, operatorRewardBasisPoints: 0,
  }, xpub: 'vpub12345678901234567890', changeAddress: f.payment.address });
  assert.equal(prepared.review.authorizations.length, 0);
  const row = { network: 'testnet', prepared };
  const { psbt } = await f.adapter.authorize(row, prepared.request);
  const signed = bitcoinjs.Psbt.fromBase64(psbt.psbt, { network });
  signed.signAllInputs(f.payer); signed.finalizeAllInputs();
  const validated = await f.adapter.validateSigned(row, signed.toBase64());
  assert.equal(validated.fields.collateralAddress, collateralAddress);
  assert.equal(validated.fields.collateralSatoshis, '1000000');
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
  const context = { ...current, previousTransactions: [f.previous.toHex(), f.priorCollateral.toHex()], maxFeeSatoshis: '1000000' };
  const opened = sdk.bindSentryOwnerDraft(prepared.request, context, { pqOwnerOpening: f.pqOwnerKey.publicKey,
    pqOwnerCommitment: sdk.sentryP2MRRoot(GENESIS, 'owner', '59'.repeat(32)), pqOwnerDerivationNonce: '07'.repeat(32) });
  const authority = await sdk.signSentryManagementOperation(opened, context, f.pqOwnerKey);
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
  const candidate = await sdk.deriveSentryOperatorKey('slh-dsa-shake-128s', '04'.repeat(48));
  const prepared = await f.adapter.prepare({ operation: 'registerOperator', network: 'testnet', proTxHash: PROTX,
    changes: { operatorPublicKey: candidate.publicKey, childKeyCommitment: '01000200eb0010000100000064000000' + '66'.repeat(32) + '77'.repeat(32), keyVersion: 1 },
    xpub: 'vpub12345678901234567890', changeAddress: f.payment.address });
  const context = { ...await f.adapter.context('testnet', PROTX), registeredCollateralTransactionHex: f.priorCollateral.toHex(),
    previousTransactions: [f.previous.toHex()], maxFeeSatoshis: '1000000' };
  const row = { network: 'testnet', protx_hash: PROTX, prepared };
  const ownerSigned = await sdk.signSentryManagementOperation(prepared.request, context, f.owner);
  assert.equal(ownerSigned.complete, false);
  await assert.rejects(f.adapter.authorize(row, ownerSigned), /invalid_node_authorization/);
  const key = await sdk.importSentryAuthorityKey('operator', candidate.scheme, candidate.secretKey);
  const complete = await sdk.signSentryManagementOperation({ ...prepared.request, transactionHex: ownerSigned.transactionHex }, context, key);
  assert.equal(complete.complete, true);
  await f.adapter.authorize(row, complete);
});

test('operator preparation checks the confirmed collateral before offering the candidate for approval', async () => {
  const candidate = await sdk.deriveSentryOperatorKey('slh-dsa-shake-128s', '04'.repeat(48));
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
  const key = await sdk.importSentryAuthorityKey('operator', f.operator.scheme, f.operator.secretKey);
  const signed = await sdk.signSentryManagementOperation(prepared.request, context, key);
  assert.equal(signed.complete, true);
  await f.adapter.authorize({ network: 'testnet', protx_hash: PROTX, prepared }, signed);
});
