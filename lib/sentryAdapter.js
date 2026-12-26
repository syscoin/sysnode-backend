'use strict';
const { MAX_STANDARD_WEIGHT, MAX_TX_HEX_LENGTH, signedPsbtLimit } = require('./sentryBodyLimits');
const BN = require('bn.js');
const crypto = require('crypto');
const { failure } = require('./sentryManagement');
const { _internal, SYSCOIN_REGTEST_GENESIS } = require('./proposalPsbt');

// This is deliberately not a JSON-RPC proxy. Method names and argument
// shapes are chosen here; no URL, RPC method or operator secret comes from
// a browser. The configured service is the trusted chain observation source.
const METHODS = new Set(['getblockchaininfo', 'getblockhash', 'gettxout', 'protx_capabilities', 'protx_operator_key_info', 'protx_info', 'protx_list', 'getrawtransaction', 'gobject_get', 'testmempoolaccept', 'sendrawtransaction']);
const PQ_OWNER_FIELDS = ['pqOwnerSuite', 'pqOwnerKeyVersion', 'pqOwnerCommitment', 'pqOwnerDerivationNonce',
  'pqOwnerKeyActivationHeight', 'pqOwnerKeyEnrollmentHeight'];

function createSentryAdapter({ rpcCall, network, genesisHash, sdk, fundingClient, maxFeeSatoshis = '1000000', now = Date.now }) {
  if (!/^[a-f0-9]{64}$/.test(genesisHash || '')) throw failure('sentry_config_invalid');
  const bitcoinjs = fundingClient.bitcoinjs;
  const call = (method, args = [], options) => {
    if (!METHODS.has(method)) throw failure('rpc_method_forbidden');
    return options === undefined ? rpcCall(method, args) : rpcCall(method, args, options);
  };
  const assertNetwork = async (requested, options) => {
    if (requested !== network) throw failure('network_unavailable', 409);
    const [info, observedGenesis, capabilities] = await Promise.all([
      call('getblockchaininfo', [], options), call('getblockhash', [0], options),
      call('protx_capabilities', [], options).catch(() => { throw failure('core_sentry_capabilities_required', 503); }),
    ]);
    if (observedGenesis !== genesisHash || info.chain !== ({ mainnet: 'main', testnet: 'test', regtest: 'regtest' })[network]) throw failure('network_mismatch', 503);
    if (capabilities.version !== 1 || capabilities.genesisHash !== genesisHash || capabilities.network !== info.chain ||
        !Number.isSafeInteger(capabilities.height) || capabilities.height < 0 || !/^[a-f0-9]{64}$/.test(capabilities.blockHash || '')) throw failure('core_sentry_capabilities_required', 503);
    const era = capabilities.era;
    if (!['legacy-v3', 'pq-v4'].includes(era)) throw failure('protocol_not_supported', 503);
    const next = info.p2mr;
    const sameTip = info.blocks === capabilities.height && capabilities.height < Number.MAX_SAFE_INTEGER &&
      next?.nextBlockHeight === info.blocks + 1 && capabilities.nextBlockHeight === next.nextBlockHeight &&
      info.bestblockhash === capabilities.blockHash;
    const shrincsPaymentActive = sameTip && next.genesisHash === genesisHash && capabilities.preparationActive === true &&
      next.preparationActive === true && next.shrincsPaymentActive === true && next.paymentSignatureSuite === 'shrincs-sha256-v1';
    const shrincsOwnerReleaseProfile = shrincsPaymentActive && capabilities.shrincsOwnerActive === true
      ? sdk.readShrincsOwnerReleaseProfile({ mainnet: 57, testnet: 5700 }[network], info) : undefined;
    // This copy is solely for local fee sizing. Do not place Core status in a
    // context returned to the wallet, signing response, or persisted approval.
    const shrincsPaymentStatus = shrincsPaymentActive ? { chain: info.chain, blocks: info.blocks, p2mr: {
      genesisHash, nextBlockHeight: next.nextBlockHeight, preparationActive: true, shrincsPaymentActive: true,
      paymentSignatureSuite: next.paymentSignatureSuite,
    } } : undefined;
    return { chain: { genesisHash, era }, shrincsPaymentStatus, shrincsOwnerReleaseProfile,
      capabilities: { ...capabilities, shrincsPaymentActive, shrincsOwnerActive: !!shrincsOwnerReleaseProfile } };
  };
  const networkEncoding = { bech32Hrp: fundingClient.network.bech32, pubKeyHash: fundingClient.network.pubKeyHash, scriptHash: fundingClient.network.scriptHash };
  const script = (address) => {
    if (!address) return '';
    if (typeof address === 'string' && address.toLowerCase().startsWith(networkEncoding.bech32Hrp + '1z')) {
      try { return '5220' + sdk.sentryP2MRRootFromAddress(address, networkEncoding.bech32Hrp); }
      catch { throw failure('invalid_authority_address'); }
    }
    return Buffer.from(bitcoinjs.address.toOutputScript(address, fundingClient.network)).toString('hex');
  };
  const registeredRoot = (address, root) => {
    if (typeof root !== 'string' || !/^[0-9a-f]{64}$/.test(root) || /^0+$/.test(root) ||
        script(address) !== '5220' + root) throw failure('invalid_authority_address');
    return root;
  };
  const keyId = (address) => {
    const value = script(address);
    if (/^0014[0-9a-f]{40}$/.test(value)) return value.slice(4);
    if (/^76a914[0-9a-f]{40}88ac$/.test(value)) return value.slice(6, -4);
    throw failure('invalid_authority_address');
  };
  function authenticatedBoundCollateral(state, coin) {
    const coldKeyCommitment = state.boundCollateralKeyCommitment;
    const bootstrapOwnerRoot = state.boundCollateralOwnerRoot;
    if (coldKeyCommitment === undefined && bootstrapOwnerRoot === undefined) return undefined;
    if ([coldKeyCommitment, bootstrapOwnerRoot].some(value => typeof value !== 'string' || !/^(?!0+$)[a-f0-9]{64}$/.test(value)))
      throw failure('invalid_collateral', 503);
    const root = sdk.boundCollateralP2MRRoot(genesisHash, coldKeyCommitment, bootstrapOwnerRoot);
    if (!(coin?.confirmations > 0) || coin.scriptPubKey?.hex !== '5220' + root) throw failure('collateral_commitment_mismatch', 409);
    return { coldKeyCommitment, bootstrapOwnerRoot };
  }
  function checkRegisteredHeight(state, height) {
    // protx_info reads the deterministic list at Core's active tip. The enclosing context rechecks that tip.
    if (!Number.isSafeInteger(state.registeredHeight) || state.registeredHeight < 0 || state.registeredHeight > height)
      throw failure('node_not_confirmed', 409);
  }
  async function votingContext(requested, proposalHash, proTxHashes, requestedBlock) {
    const hash = /^[a-f0-9]{64}$/;
    if (typeof proposalHash !== 'string' || !hash.test(proposalHash) || /^0+$/.test(proposalHash) || !Array.isArray(proTxHashes) || !proTxHashes.length || proTxHashes.length > 20 ||
        proTxHashes.some((value) => typeof value !== 'string' || !hash.test(value) || /^0+$/.test(value)) || new Set(proTxHashes).size !== proTxHashes.length) {
      throw failure('invalid_voting_nodes');
    }
    const controller = new AbortController();
    const options = { signal: controller.signal, timeout: 10_000, maxContentLength: 64 * 1024 };
    const read = (method, args = []) => {
      if (controller.signal.aborted) throw failure('sentry_context_timeout', 503);
      return call(method, args, options);
    };
    let timeout;
    const deadline = new Promise((_, reject) => {
      timeout = setTimeout(() => { reject(failure('sentry_context_timeout', 503)); controller.abort(); }, 10_000);
    });
    const observe = async () => {
      const initial = await assertNetwork(requested, options);
      // Core votes use the active tip. Provider transactions use the next block's rules.
      const { height, activationHeight } = initial.capabilities;
      if (initial.chain.era === 'pq-v4' && (!Number.isSafeInteger(activationHeight) || activationHeight < 0))
        throw failure('core_sentry_capabilities_required', 503);
      const pq = initial.chain.era === 'pq-v4' && height >= activationHeight;
      const chain = { ...initial.chain, era: pq ? 'pq-v4' : 'legacy-v3' };
      let signingBlock;
      if (pq) {
        const signedHeight = requestedBlock?.height ?? height - 6;
        if (!Number.isSafeInteger(signedHeight) || signedHeight < activationHeight || signedHeight > height - 6)
          throw failure('signing_block_unavailable', 409);
        const signedHash = await read('getblockhash', [signedHeight]);
        if (typeof signedHash !== 'string' || !hash.test(signedHash) || /^0+$/.test(signedHash) ||
            (requestedBlock && requestedBlock.hash !== signedHash)) throw failure('signing_block_unavailable', 409);
        signingBlock = { height: signedHeight, hash: signedHash };
      } else if (requestedBlock) throw failure('unexpected_signing_block', 422);
      let raw;
      try { raw = await read('gobject_get', [proposalHash]); }
      catch (error) {
        if (error?.code === -8 && error.message === 'Unknown governance object') throw failure('proposal_not_found', 404);
        throw error;
      }
      if (raw?.Hash !== proposalHash || raw.ObjectType !== 1 || raw.fLocalValidity !== true || raw.fCachedValid !== true || raw.fCachedDelete !== false ||
          typeof raw.DataString !== 'string' || Buffer.byteLength(raw.DataString, 'utf8') > 512 ||
          raw.DataHex !== Buffer.from(raw.DataString, 'utf8').toString('hex')) throw failure('invalid_voting_proposal', 422);
      let data;
      try { data = JSON.parse(raw.DataString); } catch { throw failure('invalid_voting_proposal', 422); }
      if (!data || Array.isArray(data) || data.type !== 1 || typeof data.name !== 'string' || !/^[a-zA-Z0-9_-]{1,40}$/.test(data.name)) throw failure('invalid_voting_proposal', 422);
      const proposal = { name: data.name };
      if (data.url !== undefined) {
        if (typeof data.url !== 'string' || data.url.length > 512 || /\s/.test(data.url)) throw failure('invalid_voting_proposal', 422);
        // Core permits URI schemes that must never become a clickable wallet
        // link. Preserve a valid proposal's ability to receive votes, but omit
        // its optional URL unless it is a safe public web address.
        let url;
        try { url = new URL(data.url); } catch { /* Core-valid relative or non-web URI. */ }
        if (url && ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) proposal.url = data.url;
      }
      const nodes = new Array(proTxHashes.length);
      let cursor = 0;
      await Promise.all(Array.from({ length: Math.min(4, proTxHashes.length) }, async () => {
        while (cursor < proTxHashes.length) {
          const index = cursor++;
          const proTxHash = proTxHashes[index];
          const node = await read('protx_info', [proTxHash]);
          const state = node?.state;
          if (node?.proTxHash !== proTxHash || !state || typeof node.collateralHash !== 'string' || !hash.test(node.collateralHash) ||
              !Number.isSafeInteger(node.collateralIndex) || node.collateralIndex < 0 || node.collateralIndex > 0x7fffffff ||
              typeof state.confirmedHash !== 'string' || !hash.test(state.confirmedHash) || /^0+$/.test(state.confirmedHash) ||
              ((pq || state.PoSeBanHeight !== undefined) && state.PoSeBanHeight !== -1)) throw failure('invalid_voting_node', 422);
          checkRegisteredHeight(state, signingBlock?.height ?? height);
          const identity = { proTxHash, collateralOutpoint: { txid: node.collateralHash, vout: node.collateralIndex }, valid: true };
          if (pq) {
            const ownerEnrolledHeight = state.pqOwnerKeyEnrollmentHeight;
            if (!ownerLeafVersion(state) || !Number.isInteger(state.pqOwnerKeyVersion) ||
                state.pqOwnerKeyVersion < 1 || state.pqOwnerKeyVersion > 0xffffffff ||
                !Number.isSafeInteger(ownerEnrolledHeight) || ownerEnrolledHeight < 0 || ownerEnrolledHeight > signingBlock.height ||
                !Number.isSafeInteger(state.pqOwnerKeyActivationHeight) || state.pqOwnerKeyActivationHeight < ownerEnrolledHeight ||
                state.pqOwnerKeyActivationHeight > height) throw failure('owner_not_enrolled_at_signing_block', 409);
            const ownerCommitment = registeredRoot(state.ownerAddress, state.pqOwnerCommitment);
            const votingKeyVersion = state.pqVotingKeyVersion;
            const votingKeyActivatedHeight = state.pqVotingKeyActivationHeight;
            if (!Number.isSafeInteger(votingKeyVersion) || votingKeyVersion < 1 || votingKeyVersion > 0xffffffff ||
                !Number.isSafeInteger(votingKeyActivatedHeight) || votingKeyActivatedHeight < 0 || votingKeyActivatedHeight > signingBlock.height)
              throw failure('voting_key_not_active_at_signing_block', 409);
            if (state.boundCollateralKeyCommitment !== undefined || state.boundCollateralOwnerRoot !== undefined) {
              const coin = await read('gettxout', [node.collateralHash, node.collateralIndex, true]);
              identity.boundCollateral = authenticatedBoundCollateral(state, coin);
            }
            nodes[index] = { ...identity, votingKeyId: registeredRoot(state.votingAddress, state.pqVotingCommitment), votingKeyVersion, votingKeyActivatedHeight, ownerEnrolledHeight, ownerCommitment };
          } else {
            nodes[index] = { ...identity, votingKeyId: keyId(state.legacyVotingAddress ?? state.votingAddress) };
          }
        }
      }));
      const final = await assertNetwork(requested, options);
      if (final.capabilities.height !== initial.capabilities.height || final.capabilities.blockHash !== initial.capabilities.blockHash || final.chain.era !== initial.chain.era) throw failure('chain_context_changed', 409);
      return { chain, now: Math.floor(now() / 1000), proposalHash, proposal, ...(signingBlock ? { signingBlock } : {}), nodes };
    };
    try { return await Promise.race([observe(), deadline]); }
    finally { clearTimeout(timeout); controller.abort(); }
  }
  function ownerLeafVersion(state) {
    if (state.ownerKeyType === 'shrincs-sha256' && state.pqOwnerSuite === 'shrincs-sha256') return 0xc6;
    if ((state.ownerKeyType === undefined || state.ownerKeyType === 'ecdsa') &&
        PQ_OWNER_FIELDS.every(field => !Object.hasOwn(state, field))) return undefined;
    throw failure('invalid_authority_record', 503);
  }
  function registrationModes(chain, capabilities) {
    const active = chain.era === 'pq-v4' && capabilities.preparationActive === true;
    const fundedRegistration = active && capabilities.fundedRegistration === true;
    return { fundedRegistration, allowShrincsOwner: capabilities.shrincsOwnerActive === true, shrincsPaymentActive: capabilities.shrincsPaymentActive === true,
      boundCollateralRegistration: active && capabilities.boundCollateralRegistration === true,
      selectedFundingRegistration: fundedRegistration && capabilities.selectedFundingRegistration === true };
  }
  function requireRegistrationModes(modes, fundedAddress, fundingOutpoint, bootstrapOwnerRoot) {
    if ((fundedAddress && !modes.fundedRegistration) ||
        (fundingOutpoint && !modes.selectedFundingRegistration) ||
        (bootstrapOwnerRoot && !modes.boundCollateralRegistration)) throw failure('operation_not_supported');
  }
  function requireShrincsModes(prepared, modes) {
    if ((prepared.usesShrincsFunding && !modes.shrincsPaymentActive) ||
        (prepared.usesShrincsOwner && !modes.allowShrincsOwner)) throw failure('operation_not_supported', 409);
  }
  async function context(requested, proTxHash, collateral) {
    return resolveContext(requested, proTxHash, collateral, await assertNetwork(requested));
  }
  async function resolveContext(requested, proTxHash, collateral, { chain, capabilities }) {
    const p2mrActive = capabilities.preparationActive === true;
    if (collateral && !proTxHash) {
      if (!/^[1-9][0-9]*$/.test(capabilities.requiredCollateralSatoshis || '')) throw failure('core_sentry_capabilities_required', 503);
      const modes = registrationModes(chain, capabilities);
      if (!Number.isSafeInteger(collateral.vout) || collateral.vout < 0 || collateral.vout > 0xffffffff) throw failure('invalid_collateral');
      if (collateral.address) {
        const approvedCollateralScript = script(collateral.address);
        if (collateral.txid || chain.era !== 'pq-v4' || !/^5220[0-9a-f]{64}$/.test(approvedCollateralScript)) throw failure('invalid_collateral');
        return { chain, network: networkEncoding, p2mrActive, ...modes, allowOwnerPreparation: p2mrActive, approvedCollateralScript, registration: {
          collateralVout: collateral.vout, requiredCollateralSatoshis: capabilities.requiredCollateralSatoshis } };
      }
      if (!/^[a-f0-9]{64}$/.test(collateral.txid || '')) throw failure('invalid_collateral');
      const coin = await call('gettxout', [collateral.txid, collateral.vout, true]);
      if (!coin || !(coin.confirmations > 0)) throw failure('collateral_not_confirmed_or_spent', 409);
      const registrations = await call('protx_list', ['registered', true]);
      if (!Array.isArray(registrations)) throw failure('node_list_unavailable', 503);
      if (registrations.some((entry) => entry.collateralHash === collateral.txid && entry.collateralIndex === collateral.vout)) throw failure('collateral_already_registered', 409);
      const collateralTransactionHex = await readCollateralTransaction(collateral);
      return { chain, network: networkEncoding, p2mrActive, ...modes, allowOwnerPreparation: p2mrActive, registration: { collateralTransactionHex,
        collateralVout: collateral.vout, requiredCollateralSatoshis: capabilities.requiredCollateralSatoshis } };
    }
    const raw = await call('protx_info', [proTxHash]);
    const state = raw.state;
    if (!state || raw.proTxHash !== proTxHash) throw failure('node_not_found', 404);
    // Preserve explicit unavailable states; management never treats a banned
    // or not-yet-confirmed node as ready merely because a key was imported.
    checkRegisteredHeight(state, capabilities.height);
    const suite = ownerLeafVersion(state);
    const isPqOwner = suite !== undefined;
    const isPqVoter = state.pqVotingKeyVersion > 0;
    const validVersion = (version, height) => Number.isSafeInteger(version) && version > 0 && version <= 0xffffffff &&
      Number.isSafeInteger(height) && height >= 0 && height <= capabilities.height;
    if ((isPqOwner && (!validVersion(state.pqOwnerKeyVersion, state.pqOwnerKeyActivationHeight) ||
        !/^[a-f0-9]{64}$/.test(state.pqOwnerDerivationNonce || ''))) ||
        (isPqVoter && (!validVersion(state.pqVotingKeyVersion, state.pqVotingKeyActivationHeight) ||
          (!state.votingAddress && state.pqVotingCommitment !== '00'.repeat(32))))) throw failure('invalid_authority_record', 503);
    const node = {
      proTxHash,
      operatorPublicKey: state.pubKeyOperator,
      service: state.service,
      operatorPayoutScript: script(state.operatorPayoutAddress),
      nevmAddress: state.nevmAddress || '',
      collateralOutpoint: { txid: raw.collateralHash, vout: raw.collateralIndex },
      confirmedHash: state.confirmedHash,
      poseBanHeight: state.PoSeBanHeight,
      revocationReason: state.revocationReason,
      ownerKeyId: isPqOwner
        ? '00'.repeat(20) : keyId(state.ownerAddress),
      votingKeyId: isPqVoter
        ? (state.legacyVotingAddress ? keyId(state.legacyVotingAddress) : '00'.repeat(20)) : (state.votingAddress ? keyId(state.votingAddress) : '00'.repeat(20)),
      payoutScript: script(state.payoutAddress),
      ...(isPqOwner ? { pqOwnerRecord: {
        commitment: registeredRoot(state.ownerAddress, state.pqOwnerCommitment),
        leafVersion: suite,
        keyVersion: state.pqOwnerKeyVersion, activatedHeight: state.pqOwnerKeyActivationHeight, derivationNonce: state.pqOwnerDerivationNonce } } : {}),
      ...(isPqVoter ? { pqVotingCommitment: state.votingAddress
        ? registeredRoot(state.votingAddress, state.pqVotingCommitment) : state.pqVotingCommitment } : {}),
    };
    if (chain.era === 'pq-v4' || capabilities.preparationActive === true) {
      const coin = await call('gettxout', [raw.collateralHash, raw.collateralIndex, true]);
      const boundCollateral = authenticatedBoundCollateral(state, coin);
      if (boundCollateral) node.boundCollateral = boundCollateral;
      if (coin?.confirmations > 0 && /^0014[a-f0-9]{40}$/.test(coin.scriptPubKey?.hex || ''))
        node.rolloverCollateralInputScript = 'p2wpkh';
      let key;
      try { key = await call('protx_operator_key_info', [proTxHash, true]); }
      catch (error) {
        if (error?.code !== -8 || error?.message !== 'Masternode has no active global key') throw error;
      }
      if (key) {
        if (key.genesisHash !== genesisHash || key.height !== capabilities.height || key.blockHash !== capabilities.blockHash) throw failure('chain_context_changed', 409);
        if (typeof key.hasGlobalKey !== 'boolean' || typeof key.active !== 'boolean') throw failure('core_sentry_capabilities_required', 503);
        if (key.hasGlobalKey) {
          if (key.recordVersion !== 2 || key.profile !== 1 ||
              typeof key.publicKey !== 'string' || !/^(?!0+$)[0-9a-f]{96}$/.test(key.publicKey) ||
              typeof key.childKeyCommitment !== 'string' || !/^01000200[0-9a-f]{152}$/.test(key.childKeyCommitment))
            throw failure('invalid_authority_record', 503);
          node.globalKeyVersion = key.keyVersion;
          node.operatorRevoked = key.active === false || key.revoked === true;
          node.pqRecord = { version: key.recordVersion, profile: key.profile, publicKey: key.publicKey,
            keyVersion: key.keyVersion, childKeyCommitmentHex: key.childKeyCommitment, activatedHeight: key.activatedHeight };
          if (chain.era === 'pq-v4') node.operatorPublicKey = key.publicKey;
        } else if (chain.era === 'pq-v4') node.operatorPublicKey = '';
      } else if (chain.era === 'pq-v4') node.operatorPublicKey = '';
    }
    const final = await assertNetwork(requested);
    if (final.capabilities.height !== capabilities.height || final.capabilities.blockHash !== capabilities.blockHash)
      throw failure('chain_context_changed', 409);
    let approvedCollateralScript;
    if (collateral) {
      if (collateral.txid || !collateral.address || node.rolloverCollateralInputScript !== 'p2wpkh') throw failure('unsupported_collateral_rollover');
      approvedCollateralScript = script(collateral.address);
      if (!/^5220[0-9a-f]{64}$/.test(approvedCollateralScript)) throw failure('invalid_collateral');
    }
    return { chain, node, network: networkEncoding, operatorReward: raw.operatorReward, p2mrActive, ...(approvedCollateralScript ? { approvedCollateralScript } : {}),
      allowShrincsOwner: capabilities.shrincsOwnerActive === true,
      shrincsPaymentActive: capabilities.shrincsPaymentActive === true,
      allowOperatorPreparation: capabilities.preparationActive === true,
      allowOwnerPreparation: capabilities.preparationActive === true };
  }
  async function priorTransactions(tx) {
    const ids = [...new Set(tx.ins.map((input) => Buffer.from(input.hash).reverse().toString('hex')))];
    if (!ids.length || ids.length > 32) throw failure('funding_input_limit');
    return Promise.all(ids.map((id) => call('getrawtransaction', [id, false])));
  }
  async function collateralTransaction(requested, proTxHash) {
    const metadata = { timeout: 10_000, maxContentLength: 64 * 1024 };
    await assertNetwork(requested, metadata);
    const node = await call('protx_info', [proTxHash], metadata);
    if (node?.proTxHash !== proTxHash || !node.state) throw failure('node_not_found', 404);
    if (typeof node.collateralHash !== 'string' || !/^[0-9a-f]{64}$/.test(node.collateralHash) ||
        !Number.isSafeInteger(node.collateralIndex) || node.collateralIndex < 0 || node.collateralIndex > 0xffffffff)
      throw failure('invalid_collateral', 503);
    return { hex: await readCollateralTransaction({ txid: node.collateralHash, vout: node.collateralIndex }) };
  }
  async function readCollateralTransaction(outpoint) {
    // The largest Core transaction fits in 4 MB of bytes plus the JSON-RPC envelope in hex.
    const raw = await call('getrawtransaction', [outpoint.txid, false], { timeout: 10_000, maxContentLength: 8_001_024 });
    const hex = sdk.stripSentryCollateralWitness(raw, outpoint);
    if (hex.length > 2_000_000) throw failure('collateral_transaction_too_large', 503);
    return hex;
  }
  async function signingContext(request, current, previousTransactions, { shrincsOwnerReleaseProfile }) {
    const result = { ...current, previousTransactions, maxFeeSatoshis };
    if (request.operation === 'updateService') return result;
    // Keep activation evidence local and refresh it again before accepting a signed draft.
    if (shrincsOwnerReleaseProfile) result.shrincsOwnerReleaseProfile = shrincsOwnerReleaseProfile;
    const inspection = sdk.isSentryOwnerDraft(request)
      ? sdk.inspectSentryOwnerDraft(request) : sdk.inspectSentryManagementOperation(request);
    // A rollover already supplies the registered collateral as a verified input.
    if (inspection.requiresRegisteredCollateral && !inspection.rollover)
      result.registeredCollateralTransactionHex = await readCollateralTransaction(current.node.collateralOutpoint);
    return result;
  }
  const decode = (hex) => bitcoinjs.Transaction.fromHex(hex);
  function psbtFor(tx, fundingPsbt) {
    const original = bitcoinjs.Psbt.fromBase64(fundingPsbt, { network: fundingClient.network });
    const result = new bitcoinjs.Psbt({ network: fundingClient.network });
    result.setVersion(tx.version); result.setLocktime(tx.locktime);
    tx.ins.forEach((input, index) => result.addInput({
      ...original.data.inputs[index], hash: input.hash, index: input.index, sequence: input.sequence,
    }));
    tx.outs.forEach((output) => result.addOutput({ script: output.script, value: output.value }));
    // The SDK moves the zero-value payload to the last output. Match public
    // address metadata by the actual script/value, never by an old index.
    tx.outs.forEach((output, index) => {
      const originalIndex = original.txOutputs.findIndex((candidate) =>
        candidate.value === output.value && Buffer.from(candidate.script).equals(Buffer.from(output.script)));
      const metadata = original.data.outputs[originalIndex];
      if (metadata?.unknownKeyVals) metadata.unknownKeyVals.forEach((entry) => result.addUnknownKeyValToOutput(index, entry));
    });
    return result;
  }
  async function liveReview(row, transactionHex) {
    const isService = row.prepared.request.operation === 'updateService';
    const observation = await assertNetwork(row.network);
    const current = row.prepared.collateralOutpoint
      ? await resolveContext(row.network, undefined, row.prepared.collateralOutpoint, observation)
      : await resolveContext(row.network, row.protx_hash, row.prepared.rolloverAddress ? { address: row.prepared.rolloverAddress } : undefined, observation);
    requireRegistrationModes(current, row.prepared.collateralOutpoint?.address, row.prepared.request.fundingOutpoint, row.prepared.request.bootstrapOwnerRoot);
    requireShrincsModes(row.prepared, current);
    const anchor = ({ chain, node, registration, approvedCollateralScript }) =>
      ({ chain, ...(node ? { node } : {}), ...(registration ? { registration } : {}), ...(approvedCollateralScript ? { approvedCollateralScript } : {}) });
    if (JSON.stringify(anchor(current)) !== JSON.stringify(row.prepared.anchor)) throw failure('node_state_changed', 409);
    const tx = decode(transactionHex);
    const previousTransactions = await priorTransactions(tx);
    const request = { ...row.prepared.request, transactionHex };
    const reviewContext = await signingContext(request, current, previousTransactions, observation);
    const review = isService ? sdk.reviewSentryOperation(request, reviewContext) : sdk.reviewSentryManagementOperation(request, reviewContext);
    if (isService && review.authorizationHash !== row.prepared.review.authorizationHash) throw failure('operation_changed', 409);
    if (!isService && !sdk.matchesSentryManagementIntent(row.prepared.request, request)) throw failure('operation_changed', 409);
    const expected = sdk.decodeSentryTransaction(row.prepared.request.transactionHex);
    const actual = sdk.decodeSentryTransaction(transactionHex);
    const feeIndependentShape = (transaction) => ({
      version: transaction.version, lockTime: transaction.lockTime,
      inputs: transaction.inputs.map(({ txid, vout, sequence }) => ({ txid, vout, sequence })),
      outputs: transaction.outputs.filter((output) => !output.scriptHex.startsWith('6a')),
    });
    if (JSON.stringify(feeIndependentShape(expected)) !== JSON.stringify(feeIndependentShape(actual))) throw failure('operation_changed', 409);
    const valid = isService ? await sdk.verifySentryOperation(request, reviewContext) : await sdk.verifySentryManagementOperation(request, reviewContext);
    if (!valid) throw failure('invalid_node_authorization');
    return { tx, request, reviewContext, fields: review.fields };
  }
  async function checkReservedInputs(tx, row) {
    const registrations = await call('protx_list', ['registered', true]);
    if (!Array.isArray(registrations)) throw failure('node_list_unavailable', 503);
    const inputIds = new Set(tx.ins.map((input) => Buffer.from(input.hash).reverse().toString('hex') + ':' + input.index));
    const old = row.prepared.anchor?.node?.collateralOutpoint;
    for (const entry of registrations) {
      if (!inputIds.has(entry.collateralHash + ':' + entry.collateralIndex)) continue;
      if (!row.prepared.rolloverAddress || entry.proTxHash !== row.protx_hash || entry.collateralHash !== old?.txid || entry.collateralIndex !== old?.vout)
        throw failure('registered_collateral_spend');
    }
  }
  return {
    votingContext,
    collateralTransaction,
    async capabilities() {
      const { chain, capabilities } = await assertNetwork(network);
      const management = sdk.getSentryManagementCapabilities();
      const preparationActive = capabilities.preparationActive === true;
      return { version: 1, network, chain, preparationActive, ...sdk.getSentryCapabilities(),
        keyRoles: management.roles, schemes: management.schemes.filter((scheme) => scheme !== 'shrincs-sha256' || capabilities.shrincsOwnerActive === true),
        ...registrationModes(chain, capabilities), collateralRollover: preparationActive,
        operations: ['register', 'updateService', 'updateRegistrar', 'revoke',
        ...(capabilities.preparationActive || chain.era === 'pq-v4' ? ['registerOperator'] : []), ...(chain.era === 'pq-v4' ? ['rotateOperator'] : [])], providers: [{ id: 'self-hosted', name: 'Self-hosted', supported: true }, { id: 'nodehub', name: 'NodeHub', supported: false, reason: 'Provider integration is not configured. Keys remain in Pali.' }] };
    },
    context,
    async prepare(body) {
      const operation = body.operation || 'updateService';
      const fundedAddress = operation === 'register' ? body.changes.collateralAddress : undefined;
      const rolloverAddress = operation === 'updateRegistrar' ? body.changes.collateralAddress : undefined;
      const collateral = fundedAddress ? { address: fundedAddress, vout: 0 } : body.collateralOutpoint;
      const observation = await assertNetwork(body.network);
      const current = operation === 'register' ? await resolveContext(body.network, undefined, collateral, observation)
        : await resolveContext(body.network, body.proTxHash, rolloverAddress ? { address: rolloverAddress } : undefined, observation);
      if (current.chain.era === 'pq-v4' && current.node && !current.node.pqOwnerRecord &&
          (operation !== 'updateRegistrar' || !body.changes.ownerAddress)) throw failure('owner_enrollment_required', 409);
      requireRegistrationModes(current, fundedAddress, body.fundingOutpoint, body.changes.boundCollateral?.bootstrapOwnerRoot);
      const singlePayment = typeof body.xpub === 'string' && body.xpub.toLowerCase().startsWith(networkEncoding.bech32Hrp + '1z');
      const hdReceive = body.fundingProfile === 'p2mr-hd-v1';
      if (hdReceive && (!singlePayment || !body.fundingOutpoint)) throw failure('selected_p2mr_account_required');
      if (singlePayment) {
        if (!current.shrincsPaymentActive || !/^5220[0-9a-f]{64}$/.test(script(body.xpub)))
          throw failure('selected_p2mr_account_required');
        if (hdReceive) {
          // Only the wallet can authenticate that this distinct change output was locally reserved.
          if (!/^5220[0-9a-f]{64}$/.test(script(body.changeAddress)) || script(body.xpub) === script(body.changeAddress))
            throw failure('bad_change_address');
        } else if (body.xpub !== body.changeAddress) {
          throw failure('selected_p2mr_account_required');
        }
      } else {
        if (body.fundingOutpoint) throw failure('selected_p2mr_account_required');
        _internal.assertXpubMatchesNetwork(body.xpub, network);
      }
      _internal.assertChangeAddress(bitcoinjs, body.changeAddress, fundingClient.network, network);
      const feeRate = _internal.normalizeFeeRate(body.feeRate);
      const registrations = await call('protx_list', ['registered', true]);
      if (!Array.isArray(registrations)) throw failure('node_list_unavailable', 503);
      const changes = { ...body.changes };
      const requestedSuite = operation === 'register' ? changes.ownerLeafVersion : changes.nextOwnerLeafVersion;
      delete changes.collateralAddress;
      delete changes.collateralKeyCommitment;
      const keyCommitment = body.changes.collateralKeyCommitment;
      if (fundedAddress || rolloverAddress) {
        if (typeof keyCommitment !== 'string' || !/^(?!0+$)[0-9a-f]{64}$/.test(keyCommitment)) throw failure('invalid_collateral');
        const raw = Buffer.from(keyCommitment, 'hex').reverse().toString('hex');
        if (current.approvedCollateralScript !== '5220' + sdk.sentryCollateralRootFromCommitment(genesisHash, raw))
          throw failure('collateral_commitment_mismatch');
      }
      if (fundedAddress) {
        if (singlePayment && (current.approvedCollateralScript === script(body.xpub) || current.approvedCollateralScript === script(body.changeAddress))) throw failure('collateral_commitment_mismatch');
        changes.fundingCollateralKeyCommitment = keyCommitment;
        if (body.fundingOutpoint) changes.fundingOutpoint = body.fundingOutpoint;
      }
      let rolloverSource;
      if (rolloverAddress) {
        const old = current.node.collateralOutpoint;
        if (!registrations.some((entry) => entry.proTxHash === body.proTxHash && entry.collateralHash === old.txid && entry.collateralIndex === old.vout))
          throw failure('node_state_changed', 409);
        const prior = decode(await call('getrawtransaction', [old.txid, false]));
        const output = prior.outs[old.vout];
        if (prior.getId() !== old.txid || !output || !/^0014[0-9a-f]{40}$/.test(Buffer.from(output.script).toString('hex'))) throw failure('unsupported_collateral_rollover');
        rolloverSource = { ...old, scriptHex: Buffer.from(output.script).toString('hex'), valueSatoshis: String(output.value) };
        changes.collateralRollover = { outputIndex: 0, keyCommitment };
      }
      for (const name of ['ownerAddress', 'votingAddress']) {
        if (!Object.hasOwn(changes, name)) continue;
        const role = name === 'ownerAddress' ? 'Owner' : 'Voting';
        if (name === 'votingAddress' && changes[name] === 'revoke' && operation === 'updateRegistrar' && current.chain.era === 'pq-v4') {
          changes.pqVotingCommitment = '00'.repeat(32);
        } else {
          const output = script(changes[name]);
          if (current.chain.era === 'pq-v4' || /^5220[0-9a-f]{64}$/.test(output)) {
            if (!/^5220[0-9a-f]{64}$/.test(output) || (current.chain.era !== 'pq-v4' && !current.allowOwnerPreparation)) throw failure('invalid_authority_address');
            changes['pq' + role + 'Commitment'] = output.slice(4);
          } else {
            if (operation !== 'register' && name === 'ownerAddress') throw failure('invalid_authority_address');
            changes[name === 'ownerAddress' ? 'ownerKeyId' : 'votingKeyId'] = keyId(changes[name]);
          }
        }
        delete changes[name];
      }
      if (!current.allowShrincsOwner && (requestedSuite === 0xc6 || changes.pqOwnerCommitment || changes.boundCollateral ||
          (current.node?.pqOwnerRecord && ['updateRegistrar', 'registerOperator', 'rotateOperator'].includes(operation))))
        throw failure('operation_not_supported');
      if (Object.hasOwn(changes, 'payoutAddress')) { changes.payoutScript = script(changes.payoutAddress); delete changes.payoutAddress; }
      if (operation === 'updateRegistrar' && current.allowOwnerPreparation &&
          (changes.pqOwnerCommitment || changes.pqVotingCommitment || current.node.pqOwnerRecord || rolloverSource)) changes.ownerPreparation = true;
      if (operation === 'registerOperator' || operation === 'rotateOperator') {
        changes.mode = operation === 'registerOperator' ? 'initial' : 'rotate';
        changes.candidate = { version: 2, profile: 1, keyVersion: changes.keyVersion,
          publicKey: changes.operatorPublicKey, childKeyCommitmentHex: changes.childKeyCommitment, activatedHeight: 0 };
        delete changes.keyVersion; delete changes.operatorPublicKey; delete changes.childKeyCommitment;
      }
      if (Object.hasOwn(changes, 'operatorPayoutAddress')) {
        if (changes.operatorPayoutAddress) {
          const reward = current.operatorReward;
          // Core reports basis points as a percentage. Round-trip because 0.29 * 100 is not an integer.
          if (!Number.isFinite(reward) || reward < 0 || reward > 100 || Math.round(reward * 100) / 100 !== reward)
            throw failure('invalid_operator_reward', 503);
          if (reward === 0) throw failure('operator_reward_required');
        }
        changes.operatorPayoutScript = script(changes.operatorPayoutAddress);
        delete changes.operatorPayoutAddress;
      }
      if (Object.hasOwn(changes, 'nevmAddress')) {
        changes.nevmAddress = changes.nevmAddress.toLowerCase();
        if (changes.nevmAddress !== current.node.nevmAddress) {
          if (!/^[a-f0-9]{64}$/.test(current.node.confirmedHash || '') || /^0+$/.test(current.node.confirmedHash)) throw failure('node_not_confirmed', 409);
          if (current.node.poseBanHeight !== -1) throw failure('node_banned', 409);
        }
        if (changes.nevmAddress) {
          if (registrations.some((node) => node.proTxHash !== body.proTxHash && node.state?.nevmAddress?.toLowerCase() === changes.nevmAddress)) throw failure('nevm_address_in_use', 409);
        }
      }
      if (['updateService', 'revoke'].includes(operation) && current.chain.era === 'pq-v4' && (!current.node.pqRecord || current.node.operatorRevoked)) throw failure('operator_enrollment_required', 409);
      const builder = { updateService: sdk.buildSentryServiceUpdate, register: sdk.buildSentryRegistration,
        updateRegistrar: sdk.buildSentryRegistrarUpdate, revoke: sdk.buildSentryRevocation,
        registerOperator: sdk.buildSentryOperatorUpdate, rotateOperator: sdk.buildSentryOperatorUpdate }[operation];
      if (!builder) throw failure('operation_not_supported');
      const buildArgs = { ...current, ...changes, ...(collateral ? { collateralOutpoint: fundedAddress
        ? { txid: '00'.repeat(32), vout: 0 } : collateral } : {}) };
      const fundedOutput = current.approvedCollateralScript ? { scriptHex: current.approvedCollateralScript,
        valueSatoshis: rolloverSource?.valueSatoshis ?? current.registration.requiredCollateralSatoshis } : undefined;
      const placeholder = builder({ ...buildArgs,
        inputs: [body.fundingOutpoint || { txid: 'ff'.repeat(32), vout: 0 }], outputs: fundedOutput ? [fundedOutput] : [],
      });
      const payload = operation !== 'updateService' ? sdk.sentryManagementFundingScript(placeholder) :
        decode(placeholder.transactionHex).outs.at(-1).script;
      if (!fundingClient.fetchUtxos) throw failure('sentry_funding_unavailable', 503);
      const rawFunding = await fundingClient.fetchUtxos(body.xpub);
      const fundingOutputs = Array.isArray(rawFunding) ? rawFunding : rawFunding?.utxos;
      if (!Array.isArray(fundingOutputs) || fundingOutputs.length > 10000) throw failure('invalid_funding_response', 503);
      const reserved = new Set(registrations.map((entry) => `${entry.collateralHash}:${entry.collateralIndex}`));
      if (body.collateralOutpoint) reserved.add(`${body.collateralOutpoint.txid}:${body.collateralOutpoint.vout}`);
      // Blockbook omits the address on its address-scoped UTXO response.
      let available = fundingOutputs.map(entry => singlePayment && !entry.address ? { ...entry, address: body.xpub } : entry)
        .filter(entry => !entry.assetInfo && entry.confirmations > 0 && !reserved.has(`${entry.txid || entry.txId}:${entry.vout}`) &&
          (!singlePayment || entry.address === body.xpub));
      if (!available.length) throw failure('no_unreserved_fee_funds');
      let forcedInputs;
      if (body.fundingOutpoint) {
        const { txid, vout } = body.fundingOutpoint;
        const input = available.find((entry) => (entry.txid || entry.txId) === txid && entry.vout === vout);
        if (!input) throw failure('collateral_not_in_selected_wallet', 409);
        const [raw, coin] = await Promise.all([call('getrawtransaction', [txid, false]), call('gettxout', [txid, vout, true])]);
        const prior = decode(raw);
        const output = prior.outs[vout];
        if (prior.getId() !== txid || !output || !(coin?.confirmations > 0) || coin.asset_guid !== undefined ||
            String(input.value) !== String(output.value) || Buffer.from(output.script).toString('hex') !== script(input.address) ||
            coin.scriptPubKey?.hex !== script(input.address)) throw failure('collateral_not_in_selected_wallet', 409);
        forcedInputs = [input];
        if (hdReceive) available = [input];
      }
      if (rolloverSource) {
        const input = fundingOutputs.find((entry) => (entry.txid || entry.txId) === rolloverSource.txid && entry.vout === rolloverSource.vout);
        if (!input || input.assetInfo || !(input.confirmations > 0) || String(input.value) !== rolloverSource.valueSatoshis ||
            script(input.address) !== rolloverSource.scriptHex) throw failure('collateral_not_in_selected_wallet', 409);
        forcedInputs = [input];
      }
      const outputs = [{ script: Buffer.from(payload), value: new BN(0) }];
      if (fundedOutput) outputs.unshift({ script: Buffer.from(fundedOutput.scriptHex, 'hex'), value: new BN(fundedOutput.valueSatoshis) });
      const txOptions = { rbf: false };
      if (singlePayment) txOptions.shrincsPayment = { status: observation.shrincsPaymentStatus, addresses: [body.xpub] };
      const funded = await fundingClient.createTransaction(txOptions, body.changeAddress,
        outputs, feeRate, body.xpub, { utxos: available, assets: [] }, forcedInputs);
      if (!funded?.psbt) throw failure('funding_failed');
      const fundingPsbt = funded.psbt.toBase64();
      const unsigned = funded.psbt.__CACHE.__TX;
      if (hdReceive && unsigned.ins.length !== 1) throw failure('selected_funding_missing', 503);
      if (body.fundingOutpoint && unsigned.ins.filter((input) => input.index === body.fundingOutpoint.vout &&
          Buffer.from(input.hash).reverse().toString('hex') === body.fundingOutpoint.txid).length !== 1) throw failure('selected_funding_missing', 503);
      const spendOutputs = unsigned.outs.filter((output) => output.script[0] !== 0x6a)
        .map((output) => ({ valueSatoshis: String(output.value), scriptHex: Buffer.from(output.script).toString('hex') }));
      if (hdReceive) {
        const metadata = unsigned.outs.filter(output => output.script[0] === 0x6a);
        const changeScript = script(body.changeAddress);
        const collateralOutputs = spendOutputs.filter(output => output.scriptHex === fundedOutput?.scriptHex &&
          output.valueSatoshis === fundedOutput.valueSatoshis);
        const changeOutputs = spendOutputs.filter(output => output.scriptHex === changeScript);
        if (metadata.length !== 1 || String(metadata[0].value) !== '0' || !Buffer.from(metadata[0].script).equals(Buffer.from(payload)) ||
            collateralOutputs.length !== 1 || changeOutputs.length > 1 || spendOutputs.length !== 1 + changeOutputs.length)
          throw failure('invalid_funding_outputs', 503);
      }
      if (fundedOutput) {
        const index = spendOutputs.findIndex((output) => output.scriptHex === fundedOutput.scriptHex && output.valueSatoshis === fundedOutput.valueSatoshis);
        if (index < 0) throw failure('funded_collateral_missing', 503);
        if (rolloverSource) buildArgs.collateralRollover.outputIndex = index;
        else buildArgs.collateralOutpoint.vout = collateral.vout = current.registration.collateralVout = index;
      }
      const request = builder({ ...buildArgs,
        inputs: unsigned.ins.map((input) => ({ txid: Buffer.from(input.hash).reverse().toString('hex'), vout: input.index, sequence: input.sequence })),
        outputs: spendOutputs,
        lockTime: unsigned.locktime,
      });
      const previousTransactions = await priorTransactions(decode(request.transactionHex));
      if (singlePayment) {
        const parents = new Map(previousTransactions.map(raw => { const tx = decode(raw); return [tx.getId(), tx]; }));
        const selectedFunds = new Map(available.map(entry => [`${entry.txid || entry.txId}:${entry.vout}`, entry]));
        for (const input of unsigned.ins) {
          const id = Buffer.from(input.hash).reverse().toString('hex');
          const output = parents.get(id)?.outs[input.index];
          const entry = selectedFunds.get(`${id}:${input.index}`);
          const rollover = rolloverSource && id === rolloverSource.txid && input.index === rolloverSource.vout;
          const expected = rollover ? rolloverSource.scriptHex : (entry && script(entry.address));
          const value = rollover ? rolloverSource.valueSatoshis : entry?.value;
          if (!output || !expected || Buffer.from(output.script).toString('hex') !== expected || String(output.value) !== String(value))
            throw failure('collateral_not_in_selected_wallet', 409);
        }
      }
      const reviewContext = await signingContext(request, current, previousTransactions, observation);
      const review = operation === 'updateService' ? sdk.reviewSentryOperation(request, reviewContext)
        : sdk.isSentryOwnerDraft(request) ? sdk.reviewSentryOwnerDraft(request, reviewContext)
        : sdk.reviewSentryManagementOperation(request, reviewContext);
      return { request, review, fundingPsbt, p2mrActive: current.p2mrActive,
        ...(singlePayment ? { usesShrincsFunding: true } : {}),
        ...([review.fields?.ownerLeafVersion, review.fields?.nextOwnerLeafVersion].some(v => Number(v) === 0xc6)
          ? { usesShrincsOwner: true } : {}),
        anchor: { chain: current.chain, ...(current.node ? { node: current.node } : {}), ...(current.registration ? { registration: current.registration } : {}),
          ...(current.approvedCollateralScript ? { approvedCollateralScript: current.approvedCollateralScript } : {}) },
        ...(collateral ? { collateralOutpoint: collateral } : {}), ...(rolloverAddress ? { rolloverAddress } : {}) };
    },
    async authorize(row, authorization) {
      const validator = row.prepared.request.operation === 'updateService' ? sdk.validateSentryOperationRequest : sdk.validateSentryManagementRequest;
      validator({ ...row.prepared.request, transactionHex: authorization?.transactionHex });
      const { tx } = await liveReview(row, authorization.transactionHex);
      await checkReservedInputs(tx, row);
      const selected = row.prepared.request.fundingOutpoint;
      if (selected) {
        const coin = await call('gettxout', [selected.txid, selected.vout, true]);
        if (!(coin?.confirmations > 0)) throw failure('collateral_not_confirmed_or_spent', 409);
      }
      return { psbt: { psbt: psbtFor(tx, row.prepared.fundingPsbt).toBase64(), assets: '[]' }, feeSatoshis: row.prepared.review.feeSatoshis };
    },
    async validateSigned(row, signedPsbt) {
      if (typeof signedPsbt !== 'string' || signedPsbt.length > signedPsbtLimit(row.prepared)) throw failure('invalid_signed_transaction');
      const psbt = bitcoinjs.Psbt.fromBase64(signedPsbt, { network: fundingClient.network });
      const tx = psbt.extractTransaction();
      if (tx.weight() > MAX_STANDARD_WEIGHT) throw failure('invalid_signed_transaction');
      const { fields } = await liveReview(row, tx.toHex());
      await checkReservedInputs(tx, row);
      const accepted = await call('testmempoolaccept', [[tx.toHex()]]);
      if (!Array.isArray(accepted) || accepted.length !== 1 || !accepted[0].allowed) throw failure('transaction_rejected', 422);
      return { transactionHex: tx.toHex(), txid: tx.getId(), fields };
    },
    async validateStored(row) {
      const { chain, capabilities } = await assertNetwork(row.network);
      if (typeof row.signed_hex !== 'string' || row.signed_hex.length > MAX_TX_HEX_LENGTH) throw failure('stored_transaction_invalid', 409);
      const tx = decode(row.signed_hex);
      if (tx.weight() > MAX_STANDARD_WEIGHT || tx.getId() !== row.txid) throw failure('stored_transaction_invalid', 409);
      requireRegistrationModes(registrationModes(chain, capabilities), row.prepared.collateralOutpoint?.address,
        row.prepared.request.fundingOutpoint, row.prepared.request.bootstrapOwnerRoot);
      requireShrincsModes(row.prepared, registrationModes(chain, capabilities));
      // Recheck payout and funding rules when a reorg crosses the preparation boundary.
      if (capabilities.preparationActive !== true && row.prepared.p2mrActive) await liveReview(row, row.signed_hex);
      await checkReservedInputs(tx, row);
      const accepted = await call('testmempoolaccept', [[row.signed_hex]]);
      if (!Array.isArray(accepted) || accepted.length !== 1 || !accepted[0].allowed) throw failure('transaction_rejected', 422);
    },
    broadcast: (hex) => call('sendrawtransaction', [hex]),
    async readback(row) {
      let tx;
      try { tx = await call('getrawtransaction', [row.txid, true]); }
      catch (error) {
        // Core also uses -5 when txindex is disabled or still syncing. Only
        // its definitive indexed not-found response is absence; transport,
        // protocol and index failures leave the journal unchanged.
        if (error?.code === -5 && error.message === 'No such mempool or blockchain transaction. Use gettransaction for wallet transactions.') {
          await assertNetwork(row.network);
          return { confirmed: false, matches: false };
        }
        throw error;
      }
      if (tx?.txid !== row.txid) throw failure('sentry_rpc_response_mismatch', 503);
      // Core checks the mempool before txindex. Only a mempool hit omits both
      // block fields. An indexed transaction in a disconnected block has zero confirmations.
      const inMempool = tx.blockhash === undefined && tx.confirmations === undefined;
      if (!inMempool && (typeof tx.blockhash !== 'string' || !/^[a-f0-9]{64}$/.test(tx.blockhash) ||
          !Number.isSafeInteger(tx.confirmations) || tx.confirmations < 0)) {
        throw failure('sentry_rpc_response_mismatch', 503);
      }
      if (inMempool || tx.confirmations === 0) {
        await assertNetwork(row.network);
        return { confirmed: false, matches: false, known: inMempool };
      }
      const operation = row.prepared.request.operation;
      const observed = await context(row.network, operation === 'register' ? row.txid : row.protx_hash);
      const fields = row.prepared.finalFields ?? row.prepared.review.fields;
      if (row.prepared.rolloverAddress) {
        const { rollover } = sdk.inspectSentryManagementOperation({ ...row.prepared.request, transactionHex: row.signed_hex });
        if (!rollover || observed.node.collateralOutpoint.txid !== row.txid || observed.node.collateralOutpoint.vout !== rollover.outputIndex)
          return { confirmed: true, matches: false };
      }
      if (fields?.pqOwnerCommitment && !/^0+$/.test(fields.pqOwnerCommitment)) {
        const current = observed.node.pqOwnerRecord;
        const expectedVersion = (row.prepared.anchor?.node?.pqOwnerRecord?.keyVersion ?? 0) + 1;
        if (current?.commitment !== fields.pqOwnerCommitment || current.keyVersion !== expectedVersion ||
            ((fields.nextOwnerLeafVersion || fields.ownerLeafVersion) &&
              current.leafVersion !== Number(fields.nextOwnerLeafVersion || fields.ownerLeafVersion)) ||
            current.derivationNonce !== (fields.pqOwnerDerivationNonce || '00'.repeat(32)))
          return { confirmed: true, matches: false };
      }
      if (operation === 'revoke') return { confirmed: true, matches: observed.node.poseBanHeight >= 0 && observed.node.revocationReason === Number(row.prepared.review.fields.reason) };
      if (operation === 'registerOperator' || operation === 'rotateOperator') return { confirmed: true,
        matches: observed.node.pqRecord?.publicKey === fields.operatorPublicKey &&
          observed.node.pqRecord?.keyVersion === Number(fields.globalKeyVersion) };
      if (operation === 'register' || operation === 'updateRegistrar') {
        if (operation === 'register' && row.prepared.collateralOutpoint) {
          const expected = row.prepared.collateralOutpoint;
          const observedOutpoint = observed.node.collateralOutpoint;
          if (observedOutpoint.txid !== (expected.address ? row.txid : expected.txid) || observedOutpoint.vout !== expected.vout)
            return { confirmed: true, matches: false };
        }
        const expected = Object.entries({ ownerKeyId: fields.ownerKeyId, votingKeyId: fields.votingKeyId,
          service: fields.service, payoutScript: fields.payoutAddress ? script(fields.payoutAddress) : undefined,
          operatorPublicKey: fields.operatorPublicKey, pqVotingCommitment: fields.pqVotingCommitment });
        // An unset CService is rendered as :: by the SDK and [::]:0 by protx_info.
        return { confirmed: true, matches: expected.every(([key, value]) => !value ||
          (key === 'service' && value === '::' && observed.node.service === '[::]:0') ||
          (observed.node[key] ?? (key === 'pqVotingCommitment' ? '00'.repeat(32) : '')).toLowerCase() === value.toLowerCase()) };
      }
      const intended = row.prepared.review.changes;
      return { confirmed: true, matches: ['service', 'operatorPayoutScript', 'nevmAddress'].every((key) => observed.node[key].toLowerCase() === intended[key].next.toLowerCase()) };
    },
  };
}
function createConfiguredSentryAdapter({ rpcCall, network, genesisHash, fundingClient, createRegtestFundingClient }) {
  if (!network || !genesisHash) return null;
  if (network === 'regtest' && createRegtestFundingClient) {
    if (genesisHash !== SYSCOIN_REGTEST_GENESIS) return null;
    try {
      fundingClient = createRegtestFundingClient();
    } catch {
      console.error('[sentry] Regtest funding client initialization failed; Sentry management is disabled');
      return null;
    }
  }
  if (!fundingClient) return null;
  let loaded;
  const load = () => {
    if (!loaded) loaded = import('@sidhujag/sysweb3-sentry').then((sdk) =>
      createSentryAdapter({ rpcCall, network, genesisHash, sdk, fundingClient }));
    return loaded;
  };
  return Object.fromEntries(['capabilities', 'context', 'votingContext', 'collateralTransaction', 'prepare', 'authorize', 'validateSigned', 'validateStored', 'broadcast', 'readback']
    .map((method) => [method, async (...args) => (await load())[method](...args)]));
}
function createSentryRpc(client) {
  return async (method, args = [], options) => {
    if (!METHODS.has(method)) throw failure('rpc_method_forbidden');
    const id = crypto.randomUUID();
    let data;
    try { data = (await client.instance.post(client.url, { jsonrpc: '1.0', id, method, params: args }, options)).data; }
    catch (error) {
      if (!error?.response?.data?.error) throw failure('sentry_rpc_unavailable', 503);
      data = error.response.data;
    }
    if (!data || data.id !== id) throw failure('sentry_rpc_response_mismatch', 503);
    if (data.error) throw Object.assign(new Error(data.error.message), { code: data.error.code });
    return data.result;
  };
}
module.exports = { createSentryAdapter, createConfiguredSentryAdapter, createSentryRpc, METHODS };
