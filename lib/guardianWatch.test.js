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
  const add = (n, address = account) => {
    user.run(n, n + '@example.org', 'x', 'x');
    watch.add(n, address, '', anchor);
  };
  function append(kind, address = account, status = 1, tag = '') {
    const h = blocks.length;
    const tx = id('tx' + h + tag);
    const meta = {
      blockNumber: toQuantity(h),
      blockHash: id('b' + h + tag),
      transactionHash: tx,
      transactionIndex: '0x0',
    };
    const topics = [TOPIC, toBeHex(kind, 32), request];
    const logsBloom = toBeHex(
      [address, ...topics].reduce((mask, x) => mask | bits(x), 0n),
      256
    );
    const log = {
      ...meta,
      topics,
      address,
      logIndex: '0x0',
      data: toBeHex(kind === 2 ? time + 5 : 0, 32),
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
  const get = () => watch.read(1).watches[0];
  const sent = () =>
    mailer.sendGuardianAlert.mock.calls.map(([m]) => m.event.kind);
  return {
    db,
    add,
    get,
    append,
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

test('a transient provider lag does not retract observations or skip newly added watches', async () => {
  const f = fixture();
  f.add(1);
  f.append(2);
  f.append(7);
  await f.watch.tick();
  const b = f.blocks.pop();
  await f.watch.tick();
  expect(f.get()).toMatchObject({ lastBlock: 2, status: 'degraded' });
  f.blocks.push(b);
  f.append(5);
  await f.watch.tick();
  expect(f.sent()).toEqual(['queued', 'consent', 'frozen']);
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
  f.db
    .prepare(
      "INSERT INTO users(id,email,stored_auth,salt_v,email_verified,created_at,updated_at) VALUES (2,'new@example.org','x','x',1,1,1)"
    )
    .run();
  f.watch.add(2, other, 'late', {
    block,
    event: { kind: 'frozen', observedAt: time },
  });
  f.blocks.pop();
  f.append(6, other, 1, 'replacement');
  await f.watch.tick();
  expect(f.sent()).toEqual(['recovery']);
  expect(f.watch.read(2).watches[0].latest.kind).toBe('recovery');
  f.db.close();
});
