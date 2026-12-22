const { openDatabase } = require('./db');
const { createGuardianWatch } = require('./guardianWatch');
const {
  guardianRpc,
  bits,
  TOPIC,
  PROXY,
  IMPL,
  configuredGuardianRpc,
} = require('./guardianRpc');
const { id, toBeHex, toQuantity, ZeroHash } = require('ethers');
const account = '0x' + '11'.repeat(20);
const other = '0x' + '22'.repeat(20);
const genesis = id('start');
const request = id('request');
const time = 1800000000;

test('enrollment requires the v33 proxy and the compiled message-capable runtime at one block', async () => {
  const runtime = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '../tests/fixtures/guardian-v33.hex'),
    'utf8'
  ).trim();
  const implementation = '0x70b7426e91eeecda5f91dccd43165d074a93e6ce';
  const target = (addr) => '0x363d3d373d3d3d363d73' + addr.slice(2) + '5af43d82803e903d91602b57fd5bf3';
  const block = { number: '0x0', hash: genesis, parentHash: ZeroHash, timestamp: toQuantity(time) };
  let proxy = target(implementation);
  let code = runtime;
  const rpc = guardianRpc(async (method, params) => {
    if (method === 'eth_chainId') return '0x167d';
    if (method === 'eth_getBlockByNumber') return block;
    expect(params.at(-1)).toEqual({ blockHash: genesis, requireCanonical: true });
    if (method === 'eth_getCode') {
      if (params[0] === account) return proxy;
      expect(params[0]).toBe(implementation);
      return code;
    }
    if (method === 'eth_getStorageAt') return ZeroHash;
    if (method === 'eth_call' && params[0].data === id('freezeUntil()').slice(0, 10))
      return toBeHex(time + 60, 32);
    throw Error(method);
  }, genesis);
  const accepted = await rpc.enroll(account);
  expect(accepted.events).toEqual([expect.objectContaining({ kind: 'frozen', freezeUntil: time + 60 })]);
  proxy = target('0xa0dd91464fa6603deb78245996041a6decdad8fb');
  await expect(rpc.enroll(account)).rejects.toThrow('unsupported_account');
  proxy = target(implementation);
  code = runtime + '00';
  await expect(rpc.enroll(account)).rejects.toThrow('guardian_incomplete_block');
});

function fixture() {
  const db = openDatabase(':memory:');
  const blocks = [
    {
      number: '0x0',
      hash: genesis,
      parentHash: ZeroHash,
      timestamp: toQuantity(time),
      transactions: [],
    },
  ];
  let clock = time * 1000,
    finalized = 0;
  const batches = new Map();
  const calls = [];
  const source = async (method, [key]) => {
    calls.push(method);
    if (method === 'eth_chainId') return '0x167d';
    if (method === 'eth_getBlockByNumber')
      return key === 'latest'
        ? blocks.at(-1)
        : blocks[key === 'finalized' ? finalized : Number(key)];
    if (method === 'eth_getBlockReceipts') return batches.get(key);
    throw Error(method);
  };
  const rpc = guardianRpc(source, genesis);
  const mailer = { sendGuardianAlert: jest.fn(async () => {}) };
  const log = jest.fn();
  const open = () =>
    createGuardianWatch({
      db,
      rpc,
      mailer,
      now: () => clock,
      log,
      users: {
        findById: (i) => ({ emailVerified: true, email: i + '@example.org' }),
      },
    });
  const watch = open();
  const anchor = { block: { height: 0, hash: genesis } };
  const user = db.prepare(
    'INSERT INTO users(id,email,stored_auth,salt_v,email_verified,created_at,updated_at) VALUES (?,?,?,?,1,1,1)'
  );
  const add = (n, address = account, enrollment = anchor) => {
    user.run(n, n + '@example.org', 'x', 'x');
    watch.add(n, address, '', enrollment);
  };
  function append(kind, address = account, status = 1, tag = '', digest = request) {
    const h = blocks.length;
    const tx = id('tx' + h + tag);
    const meta = {
      blockNumber: toQuantity(h),
      blockHash: id('b' + h + tag),
      transactionHash: tx,
      transactionIndex: '0x0',
    };
    const topics = [TOPIC, toBeHex(kind, 32), digest];
    const logsBloom = toBeHex(
      [address, ...topics].reduce((mask, x) => mask | bits(x), 0n),
      256
    );
    const log = {
      ...meta,
      topics,
      address,
      logIndex: '0x0',
      data: toBeHex(kind === 5 ? time + h + 604800 : [2, 6].includes(kind) ? time + 5 : 0, 32),
    };
    const receipt = {
      ...meta,
      logs: [log],
      status: toQuantity(status),
      logsBloom,
      frameReceipts: [{ logs: [log] }],
    };
    batches.set(meta.blockHash, [receipt]);
    blocks.push({
      hash: meta.blockHash,
      number: meta.blockNumber,
      parentHash: blocks.at(-1).hash,
      transactions: [tx],
      timestamp: toQuantity(time + h),
      logsBloom,
    });
    return receipt;
  }
  function recovery() {
    const r = append(7);
    const kind = toBeHex(8, 32);
    r.logs.push({ ...r.logs[0], topics: [TOPIC, kind, request], logIndex: '0x1' });
    r.logsBloom = toBeHex(BigInt(r.logsBloom) | bits(kind), 256);
    blocks.at(-1).logsBloom = r.logsBloom;
    return r;
  }
  const get = () => watch.read(1).watches[0];
  const sent = () =>
    mailer.sendGuardianAlert.mock.calls.map(([m]) => m.event.kind);
  return {
    db,
    add,
    get,
    append,
    recovery,
    open,
    watch,
    rpc,
    source,
    blocks,
    calls,
    batches,
    mailer,
    sent,
    log,
    advance: (ms) => (clock += ms),
    finalize: (h) => (finalized = h),
  };
}

test('one range and receipt scan regardless of watch count, ignoring unregistered emitters and duplicate nested logs', async () => {
  const f = fixture();
  await f.watch.tick();
  expect(f.calls).toHaveLength(0);
  f.add(1);
  for (let n = 2; n <= 1001; n++) f.add(n, other);
  f.append(2);
  f.append(3, account, 0);
  f.append(6, IMPL);
  await f.watch.tick();
  expect(f.get()).toMatchObject({
    lastBlock: 3,
    status: 'active',
    latest: { kind: 'approved', succeeded: false },
  });
  expect(f.sent()).toEqual(['queued', 'approved']);
  expect(
    f.calls.filter((name) => name === 'eth_getBlockReceipts')
  ).toHaveLength(3);
  expect(f.calls.length).toBeLessThan(15);
  f.calls.length = 0;
  await f.open().tick();
  expect(f.calls).toEqual(['eth_getBlockByNumber']);
  expect(f.sent()).toHaveLength(2);
  f.db.close();
});

test('a rewind can replace a declined recovery with guardian removal alone', async () => {
  const f = fixture();
  f.add(1);
  f.append(6).logs[0].data = toBeHex(time + 300, 32);
  await f.watch.tick();
  expect(f.get().latest).toMatchObject({ kind: 'recovery', request, readyAt: time + 300 });
  expect(f.get().latest).not.toHaveProperty('expiresAt');
  f.append(9).logs[0].data = toBeHex(3, 32);
  await f.watch.tick();
  expect(f.get().latest).toMatchObject({ kind: 'retired', request, readyAt: null });
  f.blocks.splice(1);
  f.append(5, account, 1, 'fork');
  f.append(9, account, 1, 'fork', ZeroHash);
  await f.open().tick();
  expect(f.get().latest).toMatchObject({ kind: 'retired', request: null });
  expect(f.sent()).toEqual(['recovery', 'retired', 'reorg', 'frozen', 'retired']);
  f.db.close();
});

test.each([
  'missing',
  'omitted',
  'wrong-block',
  'log-index',
  'reordered',
  'removed',
  'gap',
])('incomplete %s never advances the cursor', async (defect) => {
  const f = fixture();
  f.add(1);
  f.append(2);
  const r = f.append(3);
  const saved = structuredClone(r);
  if (defect === 'missing') f.batches.set(r.blockHash, []);
  if (defect === 'omitted') r.logs = [];
  if (defect === 'wrong-block') r.logs[0].blockHash = ZeroHash;
  if (defect === 'log-index') r.logs[0].logIndex = '0x1';
  if (defect === 'reordered') r.transactionIndex = '0x1';
  if (defect === 'removed') r.logs[0].removed = true;
  if (defect === 'gap') f.blocks[2].parentHash = ZeroHash;
  await f.watch.tick();
  expect(f.get()).toMatchObject({
    lastBlock: 0,
    status: 'degraded',
    latest: null,
  });
  expect(f.sent()).toHaveLength(0);
  f.batches.set(saved.blockHash, [saved]);
  f.blocks[2].parentHash = f.blocks[1].hash;
  await f.open().tick();
  expect(f.sent()).toEqual(['queued', 'approved']);
  f.db.close();
});

test('reorg retracts the handed-off observation, replays the replacement, and preserves the final checkpoint', async () => {
  const f = fixture();
  f.add(1);
  f.append(2);
  f.append(3);
  f.finalize(1);
  await f.watch.tick();
  f.blocks.pop();
  f.append(4, account, 1, 'new');
  await f.watch.tick();
  expect(f.sent()).toEqual(['queued', 'approved', 'reorg', 'cancelled']);
  expect(f.get().latest.kind).toBe('cancelled');
  f.blocks.splice(1);
  f.append(3, account, 1, 'new');
  f.append(6, account, 1, 'fork');
  await f.watch.tick();
  expect(f.get()).toMatchObject({
    status: 'degraded',
    latest: { kind: 'cancelled' },
  });
  expect(f.sent()).toHaveLength(4);
  f.db.close();
});

test.each(['pending', 'delivered', 'retrying', 'overlapping'])(
  'a deeper rewind preserves one %s correction across restart',
  async (state) => {
    const f = fixture();
    f.add(1);
    // The first block may also contain an observation needing correction.
    f.append(5, state === 'overlapping' ? account : other);
    f.recovery();
    await f.watch.tick();
    expect(f.sent()).toEqual(
      state === 'overlapping' ? ['frozen', 'recovered'] : ['recovered']
    );
    const send = f.mailer.sendGuardianAlert;
    send.mockClear();

    f.blocks.pop();
    const replacement = f.append(1, other, 1, 'first');
    const pending = state === 'pending' || state === 'overlapping';
    if (pending) f.batches.delete(replacement.blockHash);
    if (state === 'retrying') send.mockRejectedValueOnce(Error('timeout'));
    await f.watch.tick();
    expect(f.get().lastBlock).toBe(pending ? 1 : 2);
    expect(f.sent()).toEqual(pending ? [] : ['reorg']);

    f.blocks.splice(1);
    f.append(1, other, 1, 'second');
    f.append(1, other, 1, 'second');
    const restarted = f.open();
    await restarted.tick();
    await restarted.tick();
    expect(f.sent()).toEqual(['reorg']);
    if (state === 'retrying') {
      f.advance(60001);
      await restarted.tick();
      expect(f.sent()).toEqual(['reorg', 'reorg']);
      expect(send.mock.calls[1][0].messageId).toBe(
        send.mock.calls[0][0].messageId
      );
    }
    expect(restarted.read(1).watches[0].status).toBe('active');
    f.db.close();
  }
);

test('a transient provider lag does not retract observations or skip newly added watches', async () => {
  const f = fixture();
  f.add(1);
  f.append(2);
  f.recovery();
  await f.watch.tick();
  const b = f.blocks.pop();
  await f.watch.tick();
  expect(f.get()).toMatchObject({ lastBlock: 2, status: 'degraded' });
  f.blocks.push(b);
  f.append(5);
  await f.watch.tick();
  expect(f.sent()).toEqual(['queued', 'recovered', 'frozen']);
  f.db.close();
});

test('retries survive restart, disable deletes the outbox, and slow mail does not pause ingestion', async () => {
  const f = fixture();
  f.add(1);
  f.mailer.sendGuardianAlert.mockRejectedValueOnce(Error('timeout'));
  f.append(2);
  await f.watch.tick();
  await f.watch.tick();
  expect(f.sent()).toEqual(['queued']);
  expect(f.get().status).toBe('degraded');
  f.advance(60001);
  const restarted = f.open();
  await restarted.tick();
  const [a, b] = f.mailer.sendGuardianAlert.mock.calls;
  expect(a[0].messageId).toBe(b[0].messageId);
  let resume;
  const smtp = new Promise((resolve) => {
    resume = resolve;
  });
  let started;
  const pending = new Promise((resolve) => {
    started = resolve;
  });
  f.mailer.sendGuardianAlert.mockImplementationOnce(() => {
    started();
    return smtp;
  });
  f.append(5);
  const run = restarted.tick();
  await pending;
  f.append(6);
  await restarted.tick();
  expect(restarted.read(1).watches[0].latest.kind).toBe('recovery');
  restarted.disable(1, f.get().id);
  resume();
  await run;
  await restarted.tick();
  expect(f.sent()).toEqual(['queued', 'queued', 'frozen']);
  expect(f.db.prepare('SELECT count(*) n FROM guardian_alerts').get().n).toBe(
    0
  );
  f.db.close();
});

test('first enrollment snapshot is rechecked and cannot enroll a different runtime or genesis', async () => {
  const f = fixture();
  expect(configuredGuardianRpc({})).toBeNull();
  expect(() =>
    configuredGuardianRpc({ GUARDIAN_RPC_URL: 'http://localhost' })
  ).toThrow('incomplete');
  await expect(guardianRpc(f.source, id('other')).head()).rejects.toThrow();
  const wrong = guardianRpc(
    async (method, args) =>
      method === 'eth_getCode'
        ? args[0] === IMPL
          ? '0x00'
          : PROXY
        : f.source(method, args),
    genesis
  );
  await expect(wrong.enroll(account)).rejects.toThrow();
  f.add(1);
  f.append(1);
  const block = await f.rpc.head();
  // A separate watch can be created at a newer height during catch-up.
  f.add(2, other, {
    block,
    events: [{ kind: 'frozen', observedAt: time }],
  });
  f.blocks.pop();
  f.append(6, other, 1, 'replacement');
  f.rpc.snapshot = jest
    .fn(async () => [{ kind: 'frozen', observedAt: time }])
    .mockRejectedValueOnce(Error('unavailable'));
  await f.watch.tick();
  expect(f.watch.read(2).watches[0]).toMatchObject({
    status: 'degraded',
    latest: null,
  });
  expect(f.sent()).toEqual([]);
  await f.watch.tick();
  expect(f.sent()).toEqual(['frozen', 'recovery']);
  expect(f.watch.read(2).watches[0].latest.kind).toBe('recovery');
  const missing = guardianRpc(
    (method, args) =>
      method === 'eth_getCode' ? '0x' : f.source(method, args),
    genesis
  );
  await expect(missing.enroll(account)).rejects.toThrow('unsupported_account');
  expect(await missing.snapshot(account, await missing.head())).toBeUndefined();
  f.db.close();
});

test.each(['queued', 'frozen', 'recovery'])(
  'a %s state that predates a replaced enrollment block remains visible',
  async (kind) => {
    const f = fixture();
    f.add(9, other);
    f.append(kind === 'queued' ? 2 : 5);
    f.append(1, IMPL);
    await f.watch.tick();
    const block = await f.rpc.head();
    const event = {
      kind,
      observedAt: block.timestamp,
      request: kind === 'frozen' ? null : request,
      txHash: null,
      readyAt: kind === 'frozen' ? null : time + 5,
    };
    f.add(1, account, { block, events: [event] });
    f.add(2, account, { block, events: [event] });
    await f.watch.tick();
    expect(f.sent()).toEqual([kind, kind]);
    f.rpc.snapshot = jest.fn(async () => [event]);
    f.blocks.pop();
    f.append(1, IMPL, 1, 'replacement');
    await f.open().tick();
    expect(f.get()).toMatchObject({ lastBlock: 2, latest: event });
    expect(f.sent()).toEqual([kind, kind, 'reorg', 'reorg', kind, kind]);
    await f.open().tick();
    expect(f.rpc.snapshot).toHaveBeenCalledTimes(1);
    expect(f.rpc.snapshot).toHaveBeenCalledWith(
      account,
      expect.objectContaining({ height: 2, hash: f.blocks[2].hash })
    );
    expect(f.watch.read(9).watches[0].latest).toBeNull();

    // A second fork still needs the enrollment boundary. An RPC failure
    // cannot turn an unknown snapshot into an empty one.
    f.blocks.pop();
    f.append(1, IMPL, 1, 'second');
    f.rpc.snapshot.mockRejectedValueOnce(Error('offline'));
    const again = f.open();
    await again.tick();
    expect(again.read(1).watches[0]).toMatchObject({
      lastBlock: 1,
      status: 'degraded',
    });
    expect(f.sent()).toHaveLength(6);
    // Returning to the first replacement must not skip a lost snapshot.
    f.blocks.pop();
    f.append(1, IMPL, 1, 'replacement');
    await again.tick();
    expect(again.read(1).watches[0]).toMatchObject({
      lastBlock: 2,
      status: 'active',
      latest: event,
    });
    expect(f.rpc.snapshot).toHaveBeenCalledTimes(3);
    expect(f.sent().slice(6)).toEqual(['reorg', 'reorg', kind, kind]);
    f.db.close();
  }
);

test.each([
  [2, request, ['queued']],
  [2, id('other request'), ['queued', 'queued']],
  [5, null, ['frozen']],
  [6, null, ['frozen', 'recovery']],
])(
  'a replacement log of kind %i displaces only an equivalent snapshot (%s)',
  async (kind, digest, expected) => {
    const f = fixture();
    f.append(1, other);
    const block = await f.rpc.head();
    f.add(1, account, { block });
    f.blocks.pop();
    const tx = f.append(kind, account, 1, 'replacement');
    f.rpc.snapshot = async () => [
      digest
        ? { kind: 'queued', request: digest, readyAt: time + 5 }
        : { kind: 'frozen', freezeUntil: time + 1 + 604800 },
    ];
    await f.watch.tick();
    expect(f.sent()).toEqual(expected);
    expect(f.get().latest.txHash).toBe(tx.transactionHash);
    f.db.close();
  }
);

test('a guardian change keeps both approval and policy logs until a reorg', async () => {
  const f = fixture();
  f.add(1);
  f.append(5);
  const tx = f.append(3);
  const policy = toBeHex(1, 32);
  tx.logs.push({
    ...tx.logs[0],
    topics: [TOPIC, policy, request],
    logIndex: '0x1',
    data: toBeHex(3600, 32),
  });
  tx.logsBloom = toBeHex(BigInt(tx.logsBloom) | bits(policy), 256);
  f.blocks.at(-1).logsBloom = tx.logsBloom;
  await f.watch.tick();
  expect(f.sent()).toEqual(['frozen', 'approved', 'policy']);
  expect(f.get().latest).toMatchObject({
    kind: 'policy',
    request,
    txHash: tx.transactionHash,
    readyAt: null,
  });

  f.blocks.pop();
  f.append(3, account, 0, 'reverted');
  const restarted = f.open();
  await restarted.tick();
  await restarted.tick();
  expect(f.sent().slice(3)).toEqual(['reorg', 'approved']);
  expect(f.get().latest).toMatchObject({ kind: 'approved', succeeded: false });
  f.db.close();
});

test('a cancellation identifies the queued digest and its own transaction', async () => {
  const f = fixture();
  f.add(1);
  f.append(2);
  f.append(4, other);
  const cancel = f.append(4);
  await f.watch.tick();
  expect(f.sent()).toEqual(['queued', 'cancelled']);
  expect(f.get().latest).toMatchObject({
    kind: 'cancelled',
    request,
    txHash: cancel.transactionHash,
    readyAt: null,
  });
  f.db.close();
});

test('a spending key completes only its own recovery in the same transaction', async () => {
  const f = fixture();
  f.add(1);
  f.append(7);
  f.append(8);
  const paired = f.recovery();
  await f.watch.tick();
  expect(f.sent()).toEqual(['recovered', 'recovered']);
  expect(f.mailer.sendGuardianAlert.mock.calls[0][0].event.approved).toBeUndefined();
  expect(f.get().latest).toMatchObject({ txHash: paired.transactionHash, approved: true });
  f.blocks.pop();
  f.append(8, account, 1, 'replacement');
  await f.open().tick();
  expect(f.sent()).toEqual(['recovered', 'recovered', 'reorg', 'recovered']);
  expect(f.get().latest.approved).toBeUndefined();
  f.db.close();
});

test('replacement preserves a pending payment and enriches one matching recovery alert', async () => {
  const f = fixture();
  f.append(1, other);
  f.add(1, account, { block: await f.rpc.head() });
  f.blocks.pop();
  const replacement = f.append(6, account, 1, 'replacement');
  f.rpc.snapshot = async () => [
    { kind: 'queued', request: id('payment'), readyAt: time + 2 },
    { kind: 'recovery', request, readyAt: time + 5, expiresAt: time + 20 },
  ];
  await f.open().tick();
  expect(f.sent()).toEqual(['queued', 'recovery']);
  expect(f.get().latest).toMatchObject({
    kind: 'recovery', request, expiresAt: time + 20, txHash: replacement.transactionHash,
  });
  f.db.close();
});
