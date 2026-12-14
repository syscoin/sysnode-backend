const { getAddress, getBytes, id, keccak256, toQuantity, ZeroHash } = require('ethers');
const { rpcTransport, number, word } = require('./recoveryRpc');

const CHAIN = 5757;
const TOPIC = id('GuardianActivity(uint8,bytes32,uint256)');
const IMPL = '0xa0dd91464fa6603deb78245996041a6decdad8fb';
const RUNTIME =
  '0x26d57fbb680f28dfd35f2521feb693d0a31491719ce0b78082239c2c1b59d9f6';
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
  'recoveryApproval',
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
    readyAt: kind === 'queued' || kind === 'recovery' ? detail : null,
    ...(kind === 'frozen' && { freezeUntil: detail }),
  };
}

// Only the constructor immutables vary across deployments of this module.
// Verify every occurrence before hashing the zeroed solc runtime template.
const MODULE_HASH =
  '0x1126f52df398f956c20e8155e9d9fbd937759316d7d103d2135fabd37279b527';
const IMMUTABLES = [
  [513, 1545, 1969, 2164, 2620, 2784, 3048, 3448, 3582, 3711, 4093, 4222],
  [297, 3843],
  [595, 1504],
  [350, 1721, 3396],
];
function moduleWindow(code, account) {
  const runtime = Buffer.from(getBytes(code));
  const [owner, threshold, delay, window] = IMMUTABLES.map((offsets) => {
    const value = runtime.toString('hex', offsets[0], offsets[0] + 32);
    for (const start of offsets) {
      check(value.length === 64 && runtime.toString('hex', start, start + 32) === value);
      runtime.fill(0, start, start + 32);
    }
    return BigInt('0x' + value);
  });
  check(keccak256(runtime) === MODULE_HASH && owner === BigInt(account));
  check(threshold === 1n && delay > 0n && delay < 2n ** 48n && window > 0n && window < 2n ** 48n);
  return Number(window);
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
    const view = (to, signature) => read('eth_call', { to, data: id(signature).slice(0, 10) });
    const [module, epoch, queue, time, until] = await Promise.all([
      ...[3, 4, 7, 8].map((slot) =>
        read('eth_getStorageAt', account, toQuantity(slot)).then(word)
      ),
      view(account, 'freezeUntil()').then(word),
    ]);
    const seen = { observedAt: b.timestamp, txHash: null };
    const alerts = [];
    const freezeUntil = number(until);
    const readyAt = number(time);
    if (b.timestamp < freezeUntil) {
      alerts.push({ ...seen, kind: 'frozen', request: null, freezeUntil });
    } else if (queue !== ZeroHash && b.timestamp < readyAt + 7 * 86400) {
      alerts.push({ ...seen, kind: 'queued', request: queue, readyAt });
    }
    // A proposal can coexist with either a queue or an emergency freeze.
    if (module !== ZeroHash) {
      check(BigInt(module) < 2n ** 160n);
      const to = '0x' + module.slice(-40);
      const window = moduleWindow(await read('eth_getCode', to), account);
      const [state, required] = await Promise.all([
        view(to, 'recoveryState()'),
        view(account, 'requiresSpendingKey()').then(word).then(number),
      ]);
      check(/^0x[0-9a-f]{256}$/i.test(state) && required <= 1);
      const [current, request, opens, expires] = state.slice(2).toLowerCase()
        .match(/.{64}/g).map((field) => '0x' + field);
      check(current === epoch);
      const readyAt = number(opens), expiresAt = number(expires);
      if (request === ZeroHash) check(!readyAt && !expiresAt);
      else {
        check(readyAt > 0 && expiresAt === readyAt + window);
        if (b.timestamp < expiresAt) alerts.push({
          ...seen, kind: 'recovery', request, readyAt, expiresAt,
          requireSpendingKey: Boolean(required),
        });
      }
    }
    return alerts;
  }
  async function enroll(account) {
    const b = await head();
    const events = await snapshot(account, b);
    if (events === undefined) throw Error('unsupported_account');
    await assertCanonical(b);
    return { block: b, events };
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
      let calculated = 0n, approvals;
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
        // Required approval and recovery commit atomically in one receipt.
        if (event?.kind === 'recoveryApproval') {
          (approvals ??= new Set()).add(event.account + event.request);
          continue;
        }
        if (event?.kind === 'recovered' && approvals?.delete(event.account + event.request))
          event.approved = true;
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
