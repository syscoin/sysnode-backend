const express = require('express');
const request = require('supertest');

jest.mock('../services/rpcClient', () => ({
  client: { callRpc: jest.fn() },
  rpcServices: jest.fn(),
}));

jest.mock('../lib/securityLog', () => ({
  event: jest.fn(),
}));

const { rpcServices } = require('../services/rpcClient');
const securityLog = require('../lib/securityLog');
const governanceRoute = require('../routes/governance');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(governanceRoute);
  return app;
}

function mockGObjectList(value) {
  rpcServices.mockReturnValue({
    gObject_list: () => ({
      call: jest.fn().mockResolvedValue(value),
    }),
  });
}

describe('POST /govlist', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  function snapshot({ synced = true, changed = false, malformed = false } = {}) {
    const tip = 'a'.repeat(64);
    const chain = { blocks: 2398, chain: 'regtest', initialblockdownload: !synced, bestblockhash: tip };
    const entry = {
      ObjectType: 1, AbsoluteYesCount: 10, fCachedFunding: true,
      DataString: '{"payment_amount":1000000.000000001,"fCachedFunding":false,"AbsoluteYesCount":-1}',
    };
    const objects = { good: entry };
    if (malformed) objects.bad = { ...entry, DataString: '{' };
    const rpc = (value) => () => ({ call: jest.fn().mockResolvedValue(value) });
    rpcServices.mockReturnValue({
      getBlockchainInfo: rpc(chain),
      gObject_list: rpc(objects),
      getGovernanceInfo: rpc({ fundingthreshold: 7, governanceminquorum: 10, governancebudget: 2000000, nextsuperblock: 2400 }),
      getBestBlockHash: rpc(changed ? 'b'.repeat(64) : tip),
    });
    return request(buildApp()).post('/govlist').send({ includeFundingContext: true }).expect(200);
  }

  test.each([null, 'getblockchaininfo', 'getgovernanceinfo', 'getbestblockhash'])(
    'uses the installed RPC names and keeps proposals on optional RPC failure (%s)', async (unavailable) => {
      const tip = 'd'.repeat(64);
      const commands = {
        getblockchaininfo: { chain: 'main', blocks: 2395, bestblockhash: tip, initialblockdownload: false },
        getgovernanceinfo: { nextsuperblock: 2400, fundingthreshold: 210, governanceminquorum: 10, governancebudget: 2000000 },
        gobject_list: { a: { DataString: '{"payment_amount":1.00000001}', ObjectType: 1, fCachedFunding: true } },
        getbestblockhash: tip,
      };
      const calls = [];
      const actual = jest.requireActual('@syscoin/syscoin-js').rpcServices;
      rpcServices.mockReturnValue(actual((method, args) => ({
        call: async () => {
          calls.push([method, args]);
          if (method === unavailable) throw new Error('temporary RPC error');
          return commands[method];
        },
      })));
      const { body } = await request(buildApp()).post('/govlist').send({ includeFundingContext: true }).expect(200);
      expect(body.proposals).toMatchObject([{ payment_amount: '1.00000001', fCachedFunding: true }]);
      if (unavailable) {
        expect(body.fundingContext).toBeNull();
      } else {
        expect(calls).toEqual(['getblockchaininfo', 'gobject_list', 'getgovernanceinfo', 'getbestblockhash']
          .map((method) => [method, []]));
        expect(body.fundingContext).toMatchObject({ chain: 'main', height: 2395, fundingThreshold: 210 });
      }
    }
  );

  test('returns one tip, raw request precision and Core-derived votes when explicitly requested', async () => {
    const { body, headers } = await snapshot();
    expect(headers['cache-control']).toBe('no-store');
    expect(body.proposals[0]).toMatchObject({ payment_amount: '1000000.000000001', fCachedFunding: true, AbsoluteYesCount: 10 });
    expect(body.fundingContext).toEqual({
      chain: 'regtest', height: 2398, bestBlockHash: 'a'.repeat(64), observedAt: expect.any(Number),
      budget: 2000000, nextSuperblock: 2400, fundingThreshold: 7, minQuorum: 10,
    });
  });

  test.each([{ synced: false }, { changed: true }, { malformed: true }])(
    'keeps rows but withholds an incomplete or mixed-tip candidate snapshot %j', async options => {
      const { body } = await snapshot(options);
      expect(body.fundingContext).toBeNull();
      expect(body.proposals).toHaveLength(1);
    });

  test('skips malformed DataString entries without failing the whole feed', async () => {
    mockGObjectList({
      valid: {
        Hash: 'valid-hash',
        CollateralHash: 'collateral',
        ObjectType: 1,
        CreationTime: 123,
        AbsoluteYesCount: 9,
        YesCount: 10,
        NoCount: 1,
        AbstainCount: 0,
        fBlockchainValidity: true,
        IsValidReason: '',
        fCachedValid: true,
        fCachedFunding: true,
        fCachedDelete: false,
        fCachedEndorsed: false,
        DataString: JSON.stringify({ name: 'valid proposal' }),
      },
      malformed: {
        Hash: 'bad-hash',
        AbsoluteYesCount: 99,
        DataString: '{not json',
      },
    });

    const res = await request(buildApp()).post('/govlist').send({});

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({
      Key: 'valid',
      Hash: 'valid-hash',
      name: 'valid proposal',
    });
    expect(securityLog.event).toHaveBeenCalledWith(
      'govlist.malformed_data_string',
      expect.objectContaining({
        key: 'malformed',
        hash: 'bad-hash',
      })
    );
  });

  test('still returns a generic 500 when the RPC call itself fails', async () => {
    rpcServices.mockReturnValue({
      gObject_list: () => ({
        call: jest.fn().mockRejectedValue(new Error('rpc down')),
      }),
    });

    const res = await request(buildApp()).post('/govlist').send({});

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'internal' });
    expect(securityLog.event).toHaveBeenCalledWith(
      'govlist.rpc_failed',
      expect.objectContaining({ message: 'rpc down' })
    );
  });

  test('untrusted proposal JSON cannot replace Core identity, counts, or validity metadata', async () => {
    mockGObjectList({ ['a'.repeat(64)]: {
      Hash: 'b'.repeat(64), ObjectType: 1, fCachedValid: false,
      fBlockchainValidity: false, fCachedDelete: true, AbsoluteYesCount: 0,
      DataString: JSON.stringify({ name: 'payload name', Key: 'c'.repeat(64),
        Hash: 'd'.repeat(64), ObectType: 1, fCachedValid: true,
        fBlockchainValidity: true, fCachedDelete: false, AbsoluteYesCount: 9000 }),
    } });
    const res = await request(buildApp()).post('/govlist').send({});
    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({ name: 'payload name', Key: 'a'.repeat(64),
      Hash: 'b'.repeat(64), ObectType: 1, fCachedValid: false,
      fBlockchainValidity: false, fCachedDelete: true, AbsoluteYesCount: 0 });
  });
});
