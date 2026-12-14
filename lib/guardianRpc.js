const { getAddress, id, keccak256, toQuantity, ZeroHash } = require('ethers');
const { rpcTransport, number, word } = require('./recoveryRpc');

const CHAIN = 5757;
const TOPIC = id('GuardianActivity(uint8,bytes32,uint256)');
const IMPL = '0x4ef5f15fe8625cc3f852896ad4ab530aad491cb7';
const RUNTIME =
  '0x021a1cd738c893926d662427c1d2cecb14f42021afa72750a1c19992e1c055bf';
const PROXY =
  '0x363d3d373d3d3d363d73' + IMPL.slice(2) + '5af43d82803e903d91602b57fd5bf3';
const KINDS = [
  null,
  'policy',
  'queued',
  'approved',
  'cancelled',
  'frozen',
  'recovery',
  'consent',
  'recovered',
  'retired',
];

function bits(value) {
  const hash = keccak256(value);
  return [2, 6, 10].reduce(
    (mask, start) =>
      mask | (1n << (BigInt('0x' + hash.slice(start, start + 4)) & 2047n)),
    0n
  );
}
const MASK = bits(TOPIC);

function check(ok) {
  if (!ok) throw Error('guardian_incomplete_block');
}

function decode(log, block) {
  if (log.topics[0]?.toLowerCase() !== TOPIC || log.topics.length !== 3) return;
  // A different contract can emit this topic with unrelated data. Match the
  // emitting proxy in the local account index before trusting an alert.
  const kind = KINDS[Number(BigInt(word(log.topics[1])))];
  if (!kind || !/^0x[0-9a-f]{64}$/i.test(log.data)) return;
  const detail = Number(BigInt(log.data));
  if (!Number.isSafeInteger(detail)) return;
  const request = word(log.topics[2]);
  return {
    account: getAddress(log.address).toLowerCase(),
    kind,
    request: request === ZeroHash ? null : request,
    txHash: word(log.transactionHash),
    observedAt: block.timestamp,
    // Consent can allow recovery before the fallback time in detail.
    readyAt: kind === 'queued' ? detail : null,
  };
}

function guardianRpc(call, genesis) {
  const origin = word(genesis);
  if (origin === ZeroHash) throw Error('guardian_genesis_required');
  const block = async (height) => {
    const ref = typeof height === 'number' ? toQuantity(height) : height;
    const b = await call('eth_getBlockByNumber', [ref, false]);
    check(b && (typeof height !== 'number' || number(b.number) === height));
    return {
      height: number(b.number),
      hash: word(b.hash),
      parent: word(b.parentHash),
      timestamp: number(b.timestamp),
      bloom: b.logsBloom,
      txs: b.transactions,
    };
  };
  async function head(cursor) {
    const top = await block('latest');
    if (cursor && top.hash === cursor.hash && top.height === cursor.height)
      return top;
    const [chain, start] = await Promise.all([
      call('eth_chainId', []),
      block(0),
    ]);
    check(number(chain) === CHAIN && start.hash === origin);
    return top;
  }
  async function assertCanonical(b) {
    check((await block(b.height)).hash === b.hash);
  }
  async function snapshot(account, b) {
    const at = { blockHash: b.hash, requireCanonical: true };
    const read = (method, ...args) => call(method, [...args, at]);
    const [proxy, implementation] = await Promise.all([
      read('eth_getCode', account),
      read('eth_getCode', IMPL),
    ]);
    // The replacement can predate the proxy and its implementation.
    if (proxy === '0x') return undefined;
    check(keccak256(implementation) === RUNTIME);
    if (proxy.toLowerCase() !== PROXY) throw Error('unsupported_account');
    // An existing queue or freeze may have started before enrollment.
    const [flags, queue, time] = await Promise.all(
      [6, 7, 8].map((slot) =>
        read('eth_getStorageAt', account, toQuantity(slot)).then(word)
      )
    );
    const frozen = (BigInt(flags) & (1n << 240n)) !== 0n;
    const readyAt = number(time);
    const queued = queue !== ZeroHash && b.timestamp < readyAt + 7 * 86400;
    return frozen || queued
      ? {
          kind: frozen ? 'frozen' : 'queued',
          request: frozen ? null : queue,
          readyAt: frozen ? null : readyAt,
          txHash: null,
          observedAt: b.timestamp,
        }
      : null;
  }
  async function enroll(account) {
    const b = await head();
    const event = await snapshot(account, b);
    if (event === undefined) throw Error('unsupported_account');
    await assertCanonical(b);
    return { block: b, event };
  }

  async function events(b) {
    const { txs, bloom } = b;
    check(Array.isArray(txs));
    if (!txs.length) {
      check(!bloom || BigInt(bloom) === 0n);
      return [];
    }
    // Only the matched Server's eth_* view derives a bloom from Frame logs.
    // A missing or stripped bloom cannot prove a negative.
    const usable = /^0x[0-9a-f]{512}$/i.test(bloom) && BigInt(bloom) !== 0n;
    if (usable && (BigInt(bloom) & MASK) !== MASK) return [];
    const receipts = await call('eth_getBlockReceipts', [b.hash]);
    check(Array.isArray(receipts) && receipts.length === txs.length);
    const found = [];
    let index = 0,
      combined = 0n;
    for (const [i, r] of receipts.entries()) {
      const tx = word(txs[i]);
      const matches = (item) =>
        word(item.blockHash) === b.hash &&
        number(item.blockNumber) === b.height &&
        number(item.transactionIndex) === i &&
        word(item.transactionHash) === tx;
      check(
        matches(r) &&
          Array.isArray(r.logs) &&
          /^0x[0-9a-f]{512}$/i.test(r.logsBloom)
      );
      const rb = BigInt(r.logsBloom);
      combined |= rb;
      if ((rb & MASK) !== MASK && rb !== 0n) {
        index += r.logs.length;
        continue;
      }
      // A failed application can still have a successful rollover. Inspect
      // the surviving top-level logs exactly once, regardless of receipt status.
      let calculated = 0n;
      for (const log of r.logs) {
        check(
          !log.removed &&
            matches(log) &&
            number(log.logIndex) === index++ &&
            Array.isArray(log.topics) &&
            log.topics.length <= 4
        );
        calculated |= bits(getAddress(log.address));
        for (const topic of log.topics) calculated |= bits(word(topic));
        const event = decode(log, b);
        if (event && event.kind === 'approved') {
          const outcome = number(r.status);
          check(outcome <= 1);
          event.succeeded = outcome === 1;
        }
        if (event) found.push(event);
      }
      check(rb === calculated);
    }
    check(!usable || combined === BigInt(bloom));
    return found;
  }
  return {
    head,
    block,
    assertCanonical,
    enroll,
    snapshot,
    events,
    genesis: origin,
  };
}

function configuredGuardianRpc(env = process.env) {
  const { GUARDIAN_RPC_URL: url, GUARDIAN_GENESIS_HASH: genesis } = env;
  if (!url && !genesis) return null;
  if (!url || !genesis) throw Error('guardian_profile_incomplete');
  const parsed = new URL(url);
  if (
    parsed.protocol !== 'https:' &&
    !(
      parsed.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
    )
  )
    throw Error('guardian_rpc_https_required');
  return guardianRpc(rpcTransport(url, 64 * 1024 * 1024), genesis);
}

module.exports = {
  CHAIN,
  TOPIC,
  PROXY,
  IMPL,
  RUNTIME,
  bits,
  guardianRpc,
  configuredGuardianRpc,
};
