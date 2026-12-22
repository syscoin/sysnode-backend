const moment = require('moment');
const data = require('../data/dataStore');
const express = require('express');
const request = require('supertest');

jest.mock('../services/rpcClient', () => {
  const mockCalls = {
    getNetworkInfo: jest.fn(),
    getBlockHeader: jest.fn(),
    getBlockCount: jest.fn(),
    getBlockStats: jest.fn(),
    getBlockHash: jest.fn(),
    getGovernanceInfo: jest.fn(),
    getSuperblockBudget: jest.fn(),
    masternode_count: jest.fn(),
  };
  const builder = (fn) => ({ call: () => fn() });
  const rpcServices = () => ({
    getNetworkInfo: () => builder(mockCalls.getNetworkInfo),
    getBlockHeader: (hash) => builder(() => mockCalls.getBlockHeader(hash)),
    getBlockCount: () => builder(mockCalls.getBlockCount),
    getBlockStats: (hash, stats) => builder(() => mockCalls.getBlockStats(hash, stats)),
    getBlockHash: (h) => builder(() => mockCalls.getBlockHash(h)),
    getGovernanceInfo: () => builder(mockCalls.getGovernanceInfo),
    // Core supports both getSuperblockBudget() and getSuperblockBudget(height).
    // Dispatch by arity so tests can distinguish the "current" call from the
    // projected sb1..sb5 calls.
    getSuperblockBudget: (height) =>
      builder(() =>
        height === undefined
          ? mockCalls.getSuperblockBudget()
          : mockCalls.getSuperblockBudget(height)
      ),
    masternode_count: () => builder(mockCalls.masternode_count),
  });
  return {
    client: { callRpc: jest.fn() },
    rpcServices,
    __mockCalls: mockCalls,
  };
});

jest.mock('axios');
const axios = require('axios');
const { __mockCalls: rpc } = require('../services/rpcClient');

const INITIAL_DATA_SNAPSHOT = JSON.parse(JSON.stringify(data));

const HAPPY_GECKO = {
  data: {
    market_data: {
      current_price: { usd: 0.12, btc: 0.0000018 },
      circulating_supply: 700_000_000,
      total_supply: 888_000_000,
      market_cap: { usd: 84_000_000, btc: 1_260 },
      total_volume: { usd: 1_000_000, btc: 15 },
      price_change_percentage_24h: -1.23,
    },
  },
};

function primeHappyRpc() {
  rpc.getNetworkInfo.mockResolvedValue({
    version: 5080200,
    subversion: '/Syscoin Core:5.0.8.2/',
    protocolversion: 70022,
  });
  rpc.getBlockCount.mockResolvedValue(2_000_000);
  rpc.getBlockHash.mockImplementation(async (h) => 'hash:' + h);
  rpc.getBlockStats.mockImplementation(async (hash) => ({
    blockhash: hash, height: Number(hash.split(':')[1]), subsidy: 6_702_877_373,
  }));
  rpc.getBlockHeader.mockImplementation(async (hash) => {
    const height = Number(hash.split(':')[1]);
    return { height, time: height === 0 ? 1456832400 : 1_700_000_600 - (2_000_000 - height) * 150 };
  });
  rpc.getGovernanceInfo.mockResolvedValue({
    lastsuperblock: 1_997_280,
    nextsuperblock: 2_014_800,
    superblockcycle: 17520,
    superblockmaturitywindow: 1728,
    proposalfee: 50,
  });
  rpc.getSuperblockBudget.mockResolvedValue(927_712);
  rpc.masternode_count.mockResolvedValue({ total: 1_500, enabled: 1_450 });
  axios.get.mockResolvedValue(HAPPY_GECKO);
}

function resetDataStoreToInitial() {
  for (const k of Object.keys(data)) delete data[k];
  Object.assign(data, JSON.parse(JSON.stringify(INITIAL_DATA_SNAPSHOT)));
}

// NOTE: we deliberately DO NOT call jest.resetModules() in beforeEach. The
// axios + rpcClient jest.mock() bindings at the top of this file are resolved
// against the cached module instance; resetModules() would cause sysMain to
// re-require fresh copies while the test's mock references still point at
// the stale ones, which silently decouples them. Instead we expose a
// __resetForTests() hook on sysMain to clear in-module state (currentTickMs,
// lastGoodAt, etc.) between tests.
process.env.NODE_ENV = 'test'; // suppress auto-start at require time
const sysMain = require('./sysMain');
const { getStatsMetadata } = require('../lib/statsSnapshot');
const statsApp = express();
statsApp.use(require('../routes/mnStats'));

describe('sysMain periodic aggregator', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    resetDataStoreToInitial();
    sysMain.__resetForTests();
  });

  afterEach(() => {
    sysMain.stop();
  });

  test('does NOT auto-start when NODE_ENV=test (tests drive the loop)', () => {
    // If it auto-started, currentTickMs would have changed or lastGoodAt would be set.
    expect(sysMain.getDiagnostics().lastGoodAt).toBe(0);
    expect(sysMain.getDiagnostics().currentTickMs).toBe(sysMain.BASE_TICK_MS);
  });

  test('reads the subsidy at the sampled hash and refreshes on a same-height replacement', async () => {
    primeHappyRpc();
    await sysMain.tick();
    expect(rpc.getBlockStats).toHaveBeenCalledWith('hash:2000000', ['blockhash', 'height', 'subsidy']);
    expect(data.blockSubsidySats).toBe(6_702_877_373);
    await sysMain.tick();
    expect(rpc.getBlockStats).toHaveBeenCalledTimes(1);

    rpc.getBlockHash.mockImplementation(async h => 'replacement:' + h);
    rpc.getBlockStats.mockResolvedValueOnce({ blockhash: 'hash:2000000', height: 2_000_000, subsidy: 6_702_877_373 });
    await sysMain.tick();
    expect(data.blockSubsidySats).toBeNull();
    const report = await request(statsApp).get('/mnstats').expect(200);
    expect(report.body.stats.mn_stats.roi).toBeNull();
    expect(report.body.stats.income_stats.sys.yearly).toBeNull();
    expect(report.body.stats.mn_stats.enabled).toBe('1,450');

    await sysMain.tick();
    expect(rpc.getBlockStats).toHaveBeenCalledTimes(3);
    expect(data.blockSubsidySats).toBe(6_702_877_373);
  });

  test.each([
    undefined, null, -1, 0.5, '6049346830', Number.MAX_SAFE_INTEGER + 1,
  ])('invalid subsidy %p leaves unrelated node data available', async subsidy => {
    primeHappyRpc();
    rpc.getBlockStats.mockResolvedValue({ blockhash: 'hash:2000000', height: 2_000_000, subsidy });
    expect((await sysMain.tick()).ok).toBe(true);
    expect(data.blockSubsidySats).toBeNull();
    expect(data.mnTotal).toBe(1_500);
  });

  test('an unavailable rate at a new height clears the previous estimate', async () => {
    primeHappyRpc();
    await sysMain.tick();
    rpc.getBlockCount.mockResolvedValue(2_000_001);
    rpc.getBlockStats.mockRejectedValueOnce(new Error('pruned'));
    await sysMain.tick();
    expect(data.blockSubsidySats).toBeNull();
    expect(data.currentBlock).toBe(2_000_001);
    rpc.getBlockStats.mockResolvedValueOnce({ blockhash: 'hash:2000001', height: 2_000_000, subsidy: 1 });
    await sysMain.tick();
    expect(data.blockSubsidySats).toBeNull();
    await sysMain.tick();
    expect(data.blockSubsidySats).toBe(6_702_877_373);
  });

  test('matches the observed fee-free Sentry payment at mainnet height 2364140', async () => {
    primeHappyRpc();
    const hash = '9d128d93dc62e2f2964eaf49d3d2ea37120caecb6a668bd565f87ab87912eb7d';
    const height = 2_364_140;
    rpc.getBlockCount.mockResolvedValue(height);
    rpc.getBlockHash.mockImplementation(async h => h === height ? hash : 'hash:' + h);
    rpc.getBlockHeader.mockImplementation(async h => {
      const n = h === hash ? height : Number(h.split(':')[1]);
      return { height: n, time: 1_400_000_000 + n * 150 };
    });
    rpc.getBlockStats.mockResolvedValue({ height, blockhash: hash, subsidy: 6_049_346_830 });
    rpc.getGovernanceInfo.mockResolvedValue({
      lastsuperblock: 2_347_680, nextsuperblock: 2_365_200,
      superblockcycle: 17_520, superblockmaturitywindow: 1_728, proposalfee: 50,
    });
    rpc.masternode_count.mockResolvedValue({ total: 3_130, enabled: 2_110 });
    expect((await sysMain.tick()).ok).toBe(true);
    expect(rpc.getBlockStats).toHaveBeenCalledWith(hash, ['blockhash', 'height', 'subsidy']);
    const response = await request(statsApp).get('/mnstats').expect(200);
    const report = response.body.stats;
    expect(report.mn_stats).toMatchObject({ enabled: '2,110', roi: '4.52%', roi_one: '6.10%', roi_two: '9.04%' });
    expect(report.income_stats.sys.yearly).toBe('4520.67 SYS');
  });

  test('successful tick atomically populates every expected dataStore field', async () => {
    primeHappyRpc();

    const res = await sysMain.tick();
    expect(res.ok).toBe(true);

    // Market fields (from CoinGecko)
    expect(data.sysUsd).toBe(0.12);
    expect(data.sysBtc).toBe(0.0000018);
    expect(data.circulatingSupply).toBe(700_000_000);
    expect(data.totalSupply).toBe(888_000_000);
    expect(data.marketCap).toBe(84_000_000);
    expect(data.volume).toBe(1_000_000);
    expect(data.priceChange).toBeCloseTo(-1.23);

    // Chain fields (from RPC)
    expect(data.version).toBe(5080200);
    expect(data.protocol).toBe(70022);
    expect(data.currentBlock).toBe(2_000_000);
    expect(typeof data.avgBlockTime).toBe('number');
    expect(data.avgBlockTime).toBeGreaterThan(0);

    // Governance fields
    expect(data.lastSuperBlock).toBe(1_997_280);
    expect(data.nextSuperBlock).toBe(2_014_800);
    expect(data.proposalFee).toBe(50);
    expect(data.budget).toBe(927_712);
    expect(typeof data.superBlockNextDate).toBe('string');
    expect(Number.isFinite(data.superBlockNextEpochSec)).toBe(true);
    expect(data.superBlockNextEpochSec).toBeGreaterThan(0);

    // Projected sb1..sb5 and their budgets
    for (const n of [1, 2, 3, 4, 5]) {
      expect(data[`sb${n}`]).toBe(2_014_800 + 17520 * n);
      expect(data[`sb${n}Budget`]).toBe('To be determined');
      expect(typeof data[`sb${n}EstDate`]).toBe('string');
    }

    // Masternode counts
    expect(data.mnTotal).toBe(1_500);
    expect(data.mnEnabled).toBe(1_450);
    expect(data.poseBanned).toBe(50);
  });

  test('successful tick resets the backoff to BASE_TICK_MS', async () => {
    primeHappyRpc();
    // Simulate a prior failure that ramped the backoff.
    rpc.getNetworkInfo.mockRejectedValueOnce(new Error('Core unavailable'));
    const failRes = await sysMain.tick();
    expect(failRes.ok).toBe(false);
    expect(sysMain.getDiagnostics().currentTickMs).toBeGreaterThan(sysMain.BASE_TICK_MS);

    // Happy path on next tick.
    axios.get.mockResolvedValueOnce(HAPPY_GECKO);
    const okRes = await sysMain.tick();
    expect(okRes.ok).toBe(true);
    expect(sysMain.getDiagnostics().currentTickMs).toBe(sysMain.BASE_TICK_MS);
  });

  test('cold CoinGecko 429 still publishes healthy Core stats and marks market unavailable', async () => {
    primeHappyRpc();
    axios.get.mockRejectedValue(new Error('Request failed with status code 429'));

    const res = await sysMain.tick();
    expect(res.ok).toBe(false);

    expect(res.coreOk).toBe(true);
    expect(data.currentBlock).toBe(2_000_000);
    expect(data.mnEnabled).toBe(1_450);
    expect(data.nextSuperBlock).toBe(2_014_800);
    expect(data.sysUsd).toBe(INITIAL_DATA_SNAPSHOT.sysUsd);
    expect(rpc.getNetworkInfo).toHaveBeenCalledTimes(1);
    expect(rpc.masternode_count).toHaveBeenCalledTimes(1);
    expect(getStatsMetadata().groups.market).toEqual({ status: 'unavailable', updated_at: null });
    for (const group of ['chain', 'node', 'governance']) {
      expect(getStatsMetadata().groups[group].status).toBe('ready');
    }
    expect(sysMain.getDiagnostics().currentTickMs).toBe(sysMain.BASE_TICK_MS);
    expect(sysMain.getDiagnostics().marketTickMs).toBe(sysMain.BASE_TICK_MS * 2);

    const response = await request(statsApp).get('/mnstats').expect(200);
    expect(response.body.stats.mn_stats.enabled).toBe('1,450');
    expect(response.body.stats.mn_stats.total_locked).toBe('150,000,000.00');
    expect(response.body.stats.mn_stats.roi).toMatch(/^\d+(?:\.\d+)?%$/);
    expect(response.body.stats.blockchain_stats.connections).toBe('2,000,000');
    expect(response.body.stats.superblock_stats.next_superblock).toContain('2014800');
    expect(response.body.stats.price_stats.price_usd).toBeNull();
    expect(response.body.stats.income_stats.usd.daily).toBeNull();
    expect(response.body.stats.income_stats.sys.daily).toContain(' SYS');
    expect(response.body.stats_meta.groups.market.status).toBe('unavailable');
    expect(JSON.stringify(response.body)).not.toMatch(/NaN|Infinity/);
  });

  test('cold route does not turn initial defaults into zero balances or Infinity', async () => {
    const response = await request(statsApp).get('/mnstats').expect(200);
    for (const group of Object.values(response.body.stats_meta.groups)) {
      expect(group).toEqual({ status: 'unavailable', updated_at: null });
    }
    expect(response.body.stats.mn_stats.enabled).toBeNull();
    expect(response.body.stats.mn_stats.total_locked).toBeNull();
    expect(response.body.stats.mn_stats.roi).toBeNull();
    expect(response.body.stats.blockchain_stats.connections).toBeNull();
    expect(response.body.stats.superblock_stats.next_superblock).toBeNull();
    expect(JSON.stringify(response.body)).not.toMatch(/NaN|Infinity/);
  });

  test('market backoff does not delay Core updates or retry the market on every Core tick', async () => {
    const clock = jest.spyOn(Date, 'now');
    let now = 1_700_000_000_000;
    clock.mockImplementation(() => now);
    try {
      primeHappyRpc();
      axios.get.mockRejectedValue(new Error('Request failed with status code 429'));
      await sysMain.tick();
      expect(axios.get).toHaveBeenCalledTimes(1);
      now += sysMain.BASE_TICK_MS;
      rpc.masternode_count.mockResolvedValueOnce({ total: 1_501, enabled: 1_451 });
      const second = await sysMain.tick();
      expect(second.marketSkipped).toBe(true);
      expect(data.mnEnabled).toBe(1_451);
      expect(axios.get).toHaveBeenCalledTimes(1);
      expect(getStatsMetadata().groups.node.updated_at).toBe(now);
      expect(sysMain.getDiagnostics().currentTickMs).toBe(sysMain.BASE_TICK_MS);

      now = sysMain.getDiagnostics().marketNextAt;
      await sysMain.tick();
      expect(axios.get).toHaveBeenCalledTimes(2);
      expect(sysMain.getDiagnostics().marketTickMs).toBe(80_000);
      expect(sysMain.getDiagnostics().currentTickMs).toBe(sysMain.BASE_TICK_MS);

      now = sysMain.getDiagnostics().marketNextAt;
      axios.get.mockResolvedValueOnce(HAPPY_GECKO);
      await sysMain.tick();
      expect(getStatsMetadata().groups.market).toEqual({ status: 'ready', updated_at: now });
      expect(sysMain.getDiagnostics().marketTickMs).toBe(sysMain.BASE_TICK_MS);
    } finally {
      clock.mockRestore();
    }
  });

  test('market exponential backoff is capped independently while Core continues normally', async () => {
    const clock = jest.spyOn(Date, 'now');
    let now = 1_700_000_000_000;
    clock.mockImplementation(() => now);
    try {
      primeHappyRpc();
      axios.get.mockRejectedValue(new Error('Request failed with status code 429'));
      const seen = [];
      for (let i = 0; i < 12; i++) {
        await sysMain.tick();
        seen.push(sysMain.getDiagnostics().marketTickMs);
        expect(sysMain.getDiagnostics().currentTickMs).toBe(sysMain.BASE_TICK_MS);
        now = sysMain.getDiagnostics().marketNextAt;
      }
      expect(axios.get).toHaveBeenCalledTimes(12);
      expect(Math.max(...seen)).toBe(sysMain.MAX_BACKOFF_MS);
      expect(seen[0]).toBe(sysMain.BASE_TICK_MS * 2);
    } finally {
      clock.mockRestore();
    }
  });

  test('known zero enabled nodes is displayed as zero with undefined reward ratios', async () => {
    primeHappyRpc();
    rpc.masternode_count.mockResolvedValue({ total: 2, enabled: 0 });
    await sysMain.tick();
    const response = await request(statsApp).get('/mnstats').expect(200);
    expect(response.body.stats_meta.groups.node.status).toBe('ready');
    expect(response.body.stats.mn_stats.enabled).toBe('0');
    expect(response.body.stats.mn_stats.total).toBe('2');
    expect(response.body.stats.mn_stats.total_locked).toBe('200,000.00');
    expect(response.body.stats.mn_stats.roi).toBeNull();
    expect(response.body.stats.mn_stats.payout_frequency).toBeNull();
    expect(response.body.stats.income_stats.sys.daily).toBeNull();
    expect(JSON.stringify(response.body)).not.toMatch(/NaN|Infinity/);
  });

  test('invalid Core counts do not poison an earlier atomic Core snapshot', async () => {
    primeHappyRpc();
    await sysMain.tick();
    const previous = getStatsMetadata().groups.node;
    const oldCount = data.mnEnabled;
    rpc.masternode_count.mockResolvedValue({ total: 10, enabled: 11 });
    const result = await sysMain.tick();
    expect(result.coreOk).toBe(false);
    expect(data.mnEnabled).toBe(oldCount);
    expect(getStatsMetadata().groups.node).toEqual({ ...previous, status: 'stale' });
    expect(getStatsMetadata().groups.chain.status).toBe('stale');
    expect(getStatsMetadata().groups.market.status).toBe('ready');
  });

  test('missing market quantities stay unavailable rather than becoming false zero prices', async () => {
    primeHappyRpc();
    axios.get.mockResolvedValue({ data: { market_data: { current_price: { usd: 0 }, total_supply: null } } });
    await sysMain.tick();
    const response = await request(statsApp).get('/mnstats').expect(200);
    expect(response.body.stats_meta.groups.market.status).toBe('ready');
    expect(response.body.stats.price_stats.price_usd).toBe('0.0000');
    expect(response.body.stats.price_stats.price_btc).toBeNull();
    expect(response.body.stats.price_stats.total_supply).toBeNull();
    expect(response.body.stats.price_stats.price_change).toBeNull();
  });

  test.each([{}, { current_price: { usd: null, btc: null }, circulating_supply: null }])(
    'an all-unusable HTTP200 market payload remains unavailable on cold start: %p',
    async (market_data) => {
      primeHappyRpc();
      axios.get.mockResolvedValue({ data: { market_data } });
      const result = await sysMain.tick();
      expect(result.coreOk).toBe(true);
      expect(result.marketOk).toBe(false);
      expect(getStatsMetadata().groups.market).toEqual({ status: 'unavailable', updated_at: null });
      const response = await request(statsApp).get('/mnstats').expect(200);
      expect(response.body.stats.price_stats.price_usd).toBeNull();
      expect(response.body.stats.mn_stats.enabled).toBe('1,450');
    }
  );

  test('an empty later market HTTP200 cannot replace the last usable market snapshot', async () => {
    primeHappyRpc();
    await sysMain.tick();
    const previous = getStatsMetadata().groups.market;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(sysMain.getDiagnostics().marketNextAt);
    try {
      axios.get.mockResolvedValueOnce({ data: { market_data: {} } });
      await sysMain.tick();
      expect(data.sysUsd).toBe(0.12);
      expect(data.circulatingSupply).toBe(700_000_000);
      expect(getStatsMetadata().groups.market).toEqual({ ...previous, status: 'stale' });
    } finally {
      clock.mockRestore();
    }
  });

  test.each(['resolve', 'reject'])('late market %s cannot overwrite newer values, metadata or retry state', async (outcome) => {
    primeHappyRpc();
    let finish;
    axios.get.mockReturnValueOnce(new Promise((resolve, reject) => {
      finish = outcome === 'resolve'
        ? () => resolve({ data: { market_data: { ...HAPPY_GECKO.data.market_data, current_price: { usd: 999, btc: 999 } } } })
        : () => reject(new Error('late obsolete market failure'));
    }));
    const oldTick = sysMain.tick();
    await new Promise((resolve) => setImmediate(resolve));
    rpc.masternode_count.mockResolvedValueOnce({ total: 1_600, enabled: 1_550 });
    expect((await sysMain.tick()).ok).toBe(true);
    const metadata = getStatsMetadata();
    const diagnostics = sysMain.getDiagnostics();
    finish();
    expect((await oldTick).stale).toBe(true);
    expect(data.sysUsd).toBe(0.12);
    expect(data.mnEnabled).toBe(1_550);
    expect(getStatsMetadata()).toEqual(metadata);
    expect(sysMain.getDiagnostics()).toEqual(diagnostics);
  });

  test.each(['Core', 'market'])('healthy source publishes without waiting for hung %s, and watchdog preserves it', async (hung) => {
    jest.useFakeTimers();
    try {
      primeHappyRpc();
      if (hung === 'Core') rpc.masternode_count.mockReturnValueOnce(new Promise(() => {}));
      else axios.get.mockReturnValueOnce(new Promise(() => {}));
      sysMain.start();
      for (let i = 0; i < 100; i++) await Promise.resolve();
      const healthyGroup = hung === 'Core' ? 'market' : 'node';
      const healthy = getStatsMetadata().groups[healthyGroup];
      expect(healthy.status).toBe('ready');
      if (hung === 'Core') expect(data.sysUsd).toBe(0.12);
      else expect(data.mnEnabled).toBe(1_450);
      expect(sysMain.getDiagnostics().lastCompletedGen).toBe(0);
      jest.advanceTimersByTime(sysMain.TICK_WATCHDOG_MS);
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(sysMain.getDiagnostics().watchdogFires).toBe(1);
      expect(getStatsMetadata().groups[healthyGroup]).toEqual(healthy);
      expect(getStatsMetadata().groups[hung === 'Core' ? 'node' : 'market'].status).toBe('unavailable');
    } finally {
      sysMain.stop();
      jest.useRealTimers();
    }
  });

  test('per-source fence rejects old market result while newer Core observation is still pending', async () => {
    primeHappyRpc();
    let oldMarket;
    let newCore;
    axios.get.mockReturnValueOnce(new Promise((resolve) => { oldMarket = resolve; }));
    const older = sysMain.tick();
    await new Promise((resolve) => setImmediate(resolve));
    rpc.masternode_count.mockReturnValueOnce(new Promise((resolve) => { newCore = resolve; }));
    const newer = sysMain.tick();
    await new Promise((resolve) => setImmediate(resolve));
    expect(getStatsMetadata().groups.market.status).toBe('ready');
    const marketSnapshot = getStatsMetadata().groups.market;
    oldMarket({ data: { market_data: { ...HAPPY_GECKO.data.market_data, current_price: { usd: 999, btc: 999 } } } });
    await older;
    expect(data.sysUsd).toBe(0.12);
    expect(getStatsMetadata().groups.market).toEqual(marketSnapshot);
    newCore({ total: 1_600, enabled: 1_550 });
    await newer;
    expect(data.mnEnabled).toBe(1_550);
  });

  test('stop fences a retired in-flight source before a restarted loop finishes', async () => {
    primeHappyRpc();
    let oldCore;
    let newCore;
    rpc.masternode_count.mockReturnValueOnce(new Promise((resolve) => { oldCore = resolve; }));
    sysMain.start();
    await new Promise((resolve) => setImmediate(resolve));
    sysMain.stop();
    rpc.masternode_count.mockReturnValueOnce(new Promise((resolve) => { newCore = resolve; }));
    sysMain.start();
    await new Promise((resolve) => setImmediate(resolve));
    oldCore({ total: 9999, enabled: 9999 });
    await new Promise((resolve) => setImmediate(resolve));
    expect(getStatsMetadata().groups.node.status).toBe('unavailable');
    expect(data.mnTotal).toBe(INITIAL_DATA_SNAPSHOT.mnTotal);
    newCore({ total: 1_600, enabled: 1_550 });
    await new Promise((resolve) => setImmediate(resolve));
    expect(data.mnTotal).toBe(1_600);
    expect(getStatsMetadata().groups.node.status).toBe('ready');
  });

  test('CoinGecko 429 does NOT wipe a previously good snapshot', async () => {
    primeHappyRpc();
    const firstTick = await sysMain.tick();
    expect(firstTick.ok).toBe(true);

    const good = {
      sysUsd: data.sysUsd,
      nextSuperBlock: data.nextSuperBlock,
      superBlockNextEpochSec: data.superBlockNextEpochSec,
      mnEnabled: data.mnEnabled,
      sb3Budget: data.sb3Budget,
    };

    const previousMarket = getStatsMetadata().groups.market;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(sysMain.getDiagnostics().marketNextAt);
    axios.get.mockRejectedValueOnce(new Error('Request failed with status code 429'));
    const failTick = await sysMain.tick();
    clock.mockRestore();
    expect(failTick.ok).toBe(false);

    // Previous good values persist verbatim.
    expect(data.sysUsd).toBe(good.sysUsd);
    expect(data.nextSuperBlock).toBe(good.nextSuperBlock);
    expect(data.superBlockNextEpochSec).toBeGreaterThanOrEqual(good.superBlockNextEpochSec);
    expect(data.mnEnabled).toBe(good.mnEnabled);
    expect(data.sb3Budget).toBe(good.sb3Budget);
    expect(getStatsMetadata().groups.market).toEqual({ ...previousMarket, status: 'stale' });
  });

  test('RPC failure does not partially mutate Core snapshot, but healthy market remains available', async () => {
    // CoinGecko succeeds, chain-head succeeds, but governance fails.
    primeHappyRpc();
    rpc.getGovernanceInfo.mockRejectedValue(new Error('Core unavailable'));
    rpc.masternode_count.mockResolvedValue({ total: 1, enabled: 1 });

    const res = await sysMain.tick();
    expect(res.ok).toBe(false);

    for (const key of ['version', 'currentBlock', 'nextSuperBlock', 'mnEnabled']) {
      expect(data[key]).toEqual(INITIAL_DATA_SNAPSHOT[key]);
    }
    expect(data.sysUsd).toBe(0.12);
    expect(getStatsMetadata().groups.market.status).toBe('ready');
    expect(getStatsMetadata().groups.chain.status).toBe('unavailable');
  });

  test('an unavailable current budget does not discard the rest of the snapshot', async () => {
    primeHappyRpc();
    rpc.getSuperblockBudget.mockRejectedValue(new Error('unavailable'));
    expect((await sysMain.tick()).coreOk).toBe(true);
    expect(rpc.getSuperblockBudget.mock.calls).toEqual([[]]);
    expect(data.budget).toBe('To be determined');
  });

  test('CoinGecko call is issued with a timeout option (no indefinite hangs on the HTTP layer)', async () => {
    primeHappyRpc();
    await sysMain.tick();
    expect(axios.get).toHaveBeenCalledWith(
      expect.stringContaining('api.coingecko.com'),
      expect.objectContaining({ timeout: expect.any(Number) })
    );
    const opts = axios.get.mock.calls[0][1];
    expect(opts.timeout).toBeGreaterThan(0);
  });

  test('a stalled tick that eventually resolves is discarded if a newer tick has already committed (stale-gen guard)', async () => {
    // First: seed a committed snapshot with a distinct sb1 value so we can
    // detect any late-arriving overwrite.
    primeHappyRpc();
    await sysMain.tick();
    const committedSb1 = data.sb1;
    const committedGen = sysMain.getDiagnostics().lastCommittedGen;
    expect(committedGen).toBeGreaterThan(0);

    // Now simulate a stalled tick. We start the stall BEFORE the newer
    // commit lands — mimicking the watchdog scenario where gen N is still
    // in flight when gen N+1 starts and commits ahead of it.
    let releaseStall;
    const stallPromise = new Promise((resolve) => {
      releaseStall = resolve;
    });
    rpc.masternode_count.mockReturnValueOnce(stallPromise);

    const stalledTick = sysMain.tick(); // gen = committedGen + 1 (N)
    // Let the stalled tick progress past the non-stalled awaits.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    // Meanwhile: a subsequent, normal tick (gen = committedGen + 2) runs
    // to completion and commits fresh values.
    rpc.getBlockCount.mockResolvedValueOnce(2_014_800);
    rpc.getGovernanceInfo.mockResolvedValueOnce({
      lastsuperblock: 2_014_800,
      nextsuperblock: 2_032_320,
      superblockcycle: 17520,
      superblockmaturitywindow: 1728,
      proposalfee: 99,
    });
    const freshTick = await sysMain.tick();
    expect(freshTick.ok).toBe(true);
    expect(data.proposalFee).toBe(99);
    expect(data.sb1).not.toBe(committedSb1); // nextsuperblock rotated

    const newCommittedSb1 = data.sb1;
    const newCommittedProposalFee = data.proposalFee;

    // Now release the stalled tick. It should observe gen <= lastCommittedGen
    // and return without touching dataStore.
    releaseStall({ total: 9999, enabled: 9999 });
    const stalledResult = await stalledTick;
    expect(stalledResult.ok).toBe(false);
    expect(stalledResult.stale).toBe(true);

    // Fresh commit is preserved — no late-arriving rollback.
    expect(data.sb1).toBe(newCommittedSb1);
    expect(data.proposalFee).toBe(newCommittedProposalFee);
    expect(data.mnTotal).not.toBe(9999);
  });

  test('a late-rejecting stalled tick does NOT undo backoff nor touch dataStore', async () => {
    // Commit a good snapshot first.
    primeHappyRpc();
    await sysMain.tick();
    const goodSb1 = data.sb1;

    // Stall, then supersede with another tick that FAILS so backoff advances.
    let rejectStall;
    rpc.masternode_count.mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectStall = reject;
      })
    );
    const stalledTick = sysMain.tick();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    rpc.getNetworkInfo.mockRejectedValueOnce(new Error('Core unavailable'));
    const freshFail = await sysMain.tick();
    expect(freshFail.ok).toBe(false);
    const backoffAfterFreshFail = sysMain.getDiagnostics().currentTickMs;
    expect(backoffAfterFreshFail).toBeGreaterThan(sysMain.BASE_TICK_MS);

    // Now let the stalled tick reject late.
    rejectStall(new Error('masternode_count timed out'));
    const stalledResult = await stalledTick;
    expect(stalledResult.ok).toBe(false);

    // dataStore unchanged relative to the most recent good commit.
    expect(data.sb1).toBe(goodSb1);
    // Backoff not double-applied by the late rejection.
    expect(sysMain.getDiagnostics().currentTickMs).toBe(backoffAfterFreshFail);
  });

  test('watchdog reschedules the next tick even if the current one never resolves', async () => {
    jest.useFakeTimers();
    try {
      primeHappyRpc();
      // Make masternode_count never resolve — simulating a stuck RPC socket.
      rpc.masternode_count.mockReturnValueOnce(new Promise(() => {}));

      sysMain.start();
      // Let the first kick-off microtasks drain.
      await Promise.resolve();
      await Promise.resolve();

      expect(sysMain.getDiagnostics().watchdogFires).toBe(0);

      // Advance fake time past the watchdog.
      jest.advanceTimersByTime(sysMain.TICK_WATCHDOG_MS + 100);
      await Promise.resolve();

      expect(sysMain.getDiagnostics().watchdogFires).toBe(1);
      // Backoff must have advanced since this tick never committed.
      expect(sysMain.getDiagnostics().currentTickMs).toBeGreaterThan(sysMain.BASE_TICK_MS);
      // And a next tick must have been scheduled.
      expect(jest.getTimerCount()).toBeGreaterThan(0);
    } finally {
      sysMain.stop();
      jest.useRealTimers();
    }
  });

  test.each([
    ['mainnet', 2_100_025, 17520, 1728],
    ['testnet', 2_100_025, 60, 20],
    ['regtest', 2_100_025, 10, 5],
    ['regtest', 577, 10, 5],
    ['regtest', 576, 10, 5],
    ['regtest', 100, 10, 5],
    ['regtest', 2, 10, 5],
  ])('%s tip %i uses the active chain headers, governance rules and budget', async (network, height, cycle, maturity) => {
    primeHappyRpc();
    const now = 1_790_000_000_000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const next = (Math.floor(height / cycle) + 1) * cycle;
      rpc.getBlockCount.mockResolvedValue(height);
      rpc.getBlockHash.mockImplementation(async h => network + ':' + h);
      rpc.getBlockHeader.mockImplementation(async hash => {
        if (!hash.startsWith(network + ':')) throw new Error('Wrong chain');
        const h = Number(hash.split(':')[1]);
        return { height: h, time: h === 0 ? 1_553_040_331 : now / 1000 - (height - h) * 150 };
      });
      rpc.getGovernanceInfo.mockResolvedValue({
        lastsuperblock: next - cycle, nextsuperblock: next, superblockcycle: cycle,
        superblockmaturitywindow: maturity, proposalfee: 50, governancebudget: 0,
      });
      expect((await sysMain.tick()).coreOk).toBe(true);
      const heights = [0, height, Math.max(1, height - 576)];
      expect(rpc.getBlockHash.mock.calls).toEqual(heights.map(h => [h]));
      expect(rpc.getBlockHeader.mock.calls).toEqual(heights.map(h => [network + ':' + h]));
      expect(data.currentBlock).toBe(height);
      expect(data.avgBlockTime).toBe(150_000);
      expect(data.superBlockNextEpochSec).toBe(now / 1000 + (next - height) * 150);
      expect(data.votingDeadlineDate).toBe(moment.utc(now + (next - height - maturity) * 150_000)
        .format('MMMM Do YYYY, h:mm:ss a'));
      expect(rpc.getSuperblockBudget).not.toHaveBeenCalled();
      expect(data.budget).toBe(0);
      const response = await request(statsApp).get('/mnstats').expect(200);
      const stats = response.body.stats.superblock_stats;
      expect(stats.voting_deadline_epoch_sec).toBe(now / 1000 + (next - height - maturity) * 150);
      expect(stats.superblock_date).toBe(moment.unix(stats.superblock_next_epoch_sec).utc().format('MMMM Do YYYY, h:mm:ss a'));
      expect(stats.voting_deadline).toBe(moment.unix(stats.voting_deadline_epoch_sec).utc().format('MMMM Do YYYY, h:mm:ss a'));
      expect(stats.next_superblock).toBe('SB' + next / cycle + ' - ' + next);
      for (let i = 1; i <= 5; i++) {
        const block = next + i * cycle;
        expect(stats['sb' + i]).toBe('SB' + block / cycle + ' - ' + block);
        expect(stats['sb' + i + 'Budget']).toBe('To be determined');
        expect(stats['sb' + i + 'Date']).toBe(moment.utc(now + (block - height) * 150_000).format('MMMM Do YYYY'));
      }
    } finally {
      clock.mockRestore();
    }
  });

  test.each([1, 2])('tip %i without a measured interval clears dates but still reports heights', async height => {
    primeHappyRpc();
    expect((await sysMain.tick()).coreOk).toBe(true);
    expect(data.superBlockNextEpochSec).toBeGreaterThan(0);
    rpc.getBlockHash.mockClear();
    rpc.getBlockCount.mockResolvedValue(height);
    rpc.getBlockHeader.mockImplementation(async hash => {
      const h = Number(hash.split(':')[1]);
      return { height: h, time: h === 0 ? 1_553_040_331 : 1_790_000_000 };
    });
    rpc.getGovernanceInfo.mockResolvedValue({
      lastsuperblock: 0, nextsuperblock: 10, superblockcycle: 10,
      superblockmaturitywindow: 5, proposalfee: 50, governancebudget: 100,
    });
    expect((await sysMain.tick()).coreOk).toBe(true);
    expect(rpc.getBlockHash.mock.calls).toEqual(height === 1 ? [[0], [1]] : [[0], [2], [1]]);
    expect(data.currentBlock).toBe(height);
    const { body: { stats } } = await request(statsApp).get('/mnstats').expect(200);
    expect(stats.blockchain_stats.avg_block).toBeNull();
    expect(stats.superblock_stats).toMatchObject({
      next_superblock: 'SB1 - 10', budget: 100, superblock_date: null,
      superblock_next_epoch_sec: null, voting_deadline: null,
      sb1: 'SB2 - 20', sb1Date: null, sb5Date: null,
    });
  });

  test('one failed historical lookup keeps the last snapshot until the next tick', async () => {
    primeHappyRpc();
    rpc.getBlockCount.mockResolvedValue(620);
    rpc.getGovernanceInfo.mockResolvedValue({
      lastsuperblock: 620, nextsuperblock: 630, superblockcycle: 10,
      superblockmaturitywindow: 5, proposalfee: 50,
    });
    expect((await sysMain.tick()).coreOk).toBe(true);
    const previous = getStatsMetadata().groups.chain;
    rpc.getBlockHash.mockClear().mockImplementation(async h => {
      if (h === 44) throw new Error('unavailable anchor');
      return 'hash:' + h;
    });
    expect((await sysMain.tick()).coreOk).toBe(false);
    expect(rpc.getBlockHash.mock.calls).toEqual([[0], [620], [44]]);
    expect(getStatsMetadata().groups.chain).toEqual({ ...previous, status: 'stale' });
    expect(data.currentBlock).toBe(620);
    expect(sysMain.getDiagnostics().currentTickMs).toBe(sysMain.BASE_TICK_MS * 2);
    rpc.getBlockHash.mockImplementation(async h => 'hash:' + h);
    expect((await sysMain.tick()).coreOk).toBe(true);
    expect(getStatsMetadata().groups.chain.status).toBe('ready');
  });

  test.each([{ height: 1 }, { confirmations: -1 }, { time: 0 }])(
    'does not use a missing or disconnected historical header %p',
    async invalid => {
      primeHappyRpc();
      rpc.getBlockHeader.mockResolvedValueOnce({ height: 0, time: 1_456_832_400, ...invalid });
      expect((await sysMain.tick()).coreOk).toBe(false);
      expect(rpc.getBlockHash.mock.calls).toEqual([[0]]);
      expect(getStatsMetadata().groups.chain.status).toBe('unavailable');
    }
  );

  test.each([0, -1, 1.5, null])('unavailable tip %p never requests a negative height', async height => {
    primeHappyRpc();
    rpc.getBlockCount.mockResolvedValue(height);
    expect((await sysMain.tick()).coreOk).toBe(false);
    expect(rpc.getBlockHash).not.toHaveBeenCalled();
  });

  test.each([
    { superblockcycle: 0 }, { superblockmaturitywindow: undefined },
    { superblockmaturitywindow: 17521 }, { nextsuperblock: 1_997_280 },
    { lastsuperblock: 2_014_800, nextsuperblock: 2_032_320 },
  ])('inconsistent governance timing %p cannot replace a good snapshot', async override => {
    primeHappyRpc();
    expect((await sysMain.tick()).coreOk).toBe(true);
    rpc.getGovernanceInfo.mockResolvedValue({
      lastsuperblock: 1_997_280, nextsuperblock: 2_014_800, superblockcycle: 17520,
      superblockmaturitywindow: 1728, proposalfee: 50, ...override,
    });
    expect((await sysMain.tick()).coreOk).toBe(false);
    expect(getStatsMetadata().groups.governance.status).toBe('stale');
    expect(data.nextSuperBlock).toBe(2_014_800);
  });

  test('a hung fallback budget does not prevent publication or trigger future-height queries', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'queueMicrotask', 'nextTick'] });
    try {
      primeHappyRpc();
      rpc.getSuperblockBudget.mockReturnValue(new Promise(() => {}));
      const pending = sysMain.tick();
      await jest.advanceTimersByTimeAsync(sysMain.SB_BUDGET_TIMEOUT_MS + 100);
      expect((await pending).ok).toBe(true);
      expect(rpc.getSuperblockBudget.mock.calls).toEqual([[]]);
      expect(data.budget).toBe('To be determined');
      expect(data.mnEnabled).toBe(1_450);
    } finally {
      jest.useRealTimers();
    }
  });

  test('start() is idempotent even across near-simultaneous calls (no duplicate scheduler loops — Codex round 3 P2)', async () => {
    // Make the tick stall immediately on the first RPC so neither the tick
    // nor scheduleNext() has a chance to set tickTimer before the second
    // start() runs — this is the exact race Codex flagged.
    axios.get.mockReturnValue(new Promise(() => {})); // hang forever

    expect(sysMain.getDiagnostics().tickGen).toBe(0);

    sysMain.start();
    sysMain.start();
    sysMain.start();

    // Let initial microtasks drain (runAndReschedule is async but its
    // side effects including ++tickGen happen synchronously-ish).
    for (let i = 0; i < 10; i++) await Promise.resolve();

    // Exactly one runAndReschedule loop should have kicked off, so exactly
    // one tick generation should have been allocated.
    expect(sysMain.getDiagnostics().tickGen).toBe(1);

    // And exactly one CoinGecko call should have fired (one tick, one gecko fetch).
    expect(axios.get).toHaveBeenCalledTimes(1);
  });

  test('stop()+start() while a tick is still in flight does NOT spawn a duplicate scheduler loop when the pre-stop tick eventually settles (Codex round 4 P2)', async () => {
    jest.useFakeTimers();
    try {
      primeHappyRpc();

      // The first (pre-stop) tick's CoinGecko fetch never resolves on its
      // own — we'll settle it manually AFTER the restart to reproduce the
      // "stale callback reschedules on top of new loop" race.
      let releasePreStopGecko;
      const preStopGecko = new Promise((resolve) => {
        releasePreStopGecko = resolve;
      });
      axios.get.mockReturnValueOnce(preStopGecko);

      // Run loop #1: kicks off, allocates gen=1, hangs on gecko.
      sysMain.start();
      for (let i = 0; i < 5; i++) await Promise.resolve();
      expect(sysMain.getDiagnostics().tickGen).toBe(1);

      // Stop mid-flight, then restart. The second start must spawn a fresh
      // run loop whose scheduling is NOT entangled with run loop #1's
      // still-pending finally / watchdog.
      sysMain.stop();
      axios.get.mockResolvedValueOnce(HAPPY_GECKO);
      sysMain.start();
      for (let i = 0; i < 100; i++) await Promise.resolve();

      // Run loop #2 allocated gen=2 and committed successfully. It has now
      // scheduled exactly one tickTimer for its own next run.
      expect(sysMain.getDiagnostics().tickGen).toBe(2);
      expect(sysMain.getDiagnostics().lastCommittedGen).toBe(2);

      // Settle run loop #1's stale gecko. Pre-fix, its finally{} would fire
      // rescheduleOnce() on top of loop #2, scheduling a SECOND tickTimer.
      // Post-fix, the token mismatch makes it a no-op.
      releasePreStopGecko(HAPPY_GECKO);
      for (let i = 0; i < 50; i++) await Promise.resolve();

      // Snapshot state before firing whatever tickTimer(s) are queued.
      const genBefore = sysMain.getDiagnostics().tickGen;
      const axiosCallsBefore = axios.get.mock.calls.length;

      // Drain ONE full BASE_TICK_MS interval worth of pending timers.
      // A healthy single-loop system fires exactly one scheduled tick; a
      // doubled-up system would fire two.
      jest.advanceTimersByTime(sysMain.BASE_TICK_MS);
      for (let i = 0; i < 100; i++) await Promise.resolve();

      // Exactly one new tick generation should have fired (run loop #2's
      // legitimate scheduled tick). A duplicate-loop bug would show +2.
      expect(sysMain.getDiagnostics().tickGen - genBefore).toBe(1);
      // And exactly one new CoinGecko fetch should have been issued.
      expect(axios.get.mock.calls.length - axiosCallsBefore).toBe(1);
    } finally {
      sysMain.stop();
      jest.useRealTimers();
    }
  });

  test('consecutive failures apply exponential backoff up to MAX_BACKOFF_MS', async () => {
    primeHappyRpc();
    rpc.getNetworkInfo.mockRejectedValue(new Error('Core unavailable'));
    // Run many ticks and confirm the delay never exceeds MAX_BACKOFF_MS and
    // doubles monotonically until the ceiling.
    const seen = [];
    for (let i = 0; i < 12; i++) {
      await sysMain.tick();
      seen.push(sysMain.getDiagnostics().currentTickMs);
    }
    // Monotonically non-decreasing.
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1]);
    }
    // Reaches but does not exceed the ceiling.
    expect(Math.max(...seen)).toBe(sysMain.MAX_BACKOFF_MS);
    expect(seen.every((ms) => ms <= sysMain.MAX_BACKOFF_MS)).toBe(true);
    // First failure: base*2
    expect(seen[0]).toBe(sysMain.BASE_TICK_MS * 2);
  });
});
