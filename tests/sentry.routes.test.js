const express = require('express');
const request = require('supertest');
const { createSentryRouter } = require('../routes/sentry');
const { createCsrfMiddleware } = require('../middleware/csrf');
const cookieParser = require('cookie-parser');
function fixture() {
  const app = express(); app.use(express.json()); app.use(cookieParser());
  const management = Object.fromEntries(['capabilities', 'context', 'watches', 'watch', 'operations', 'prepare', 'authorize', 'submit', 'reconcile'].map((method) => [method, jest.fn(async () => ({ ok: true }))]));
  app.use((req, res, next) => { if (req.get('x-test-user')) req.user = { id: 1 }; next(); });
  const sessionMw = { requireAuth: (req, res, next) => req.user ? next() : res.status(401).end() };
  app.use('/api/sentry/v1', createSentryRouter({ management, sessionMw, csrfMw: createCsrfMiddleware({ secureCookies: false }), frontendUrl: 'https://sysnode.info' }));
  return { app, management };
}
test('public context is read-only; writes need authenticated origin and CSRF', async () => {
  const { app, management } = fixture();
  await request(app).get('/api/sentry/v1/context?network=testnet&proTxHash=abc').expect(200);
  await request(app).post('/api/sentry/v1/operations').send({}).expect(401);
  await request(app).post('/api/sentry/v1/operations').set('x-test-user', '1').set('Origin', 'https://evil.example').send({}).expect(403);
  await request(app).post('/api/sentry/v1/operations').set('x-test-user', '1').set('Origin', 'https://sysnode.info').send({}).expect(403);
  await request(app).post('/api/sentry/v1/operations').set('x-test-user', '1').set('Origin', 'https://sysnode.info').set('Cookie', 'csrf=abc').set('X-CSRF-Token', 'abc').send({}).expect(200);
  expect(management.prepare).toHaveBeenCalledTimes(1);
});
test.each(['P2MR_PAYOUT_INACTIVE', 'P2MR_FUNDING_INACTIVE'])('a premature signing operation returns an activation conflict for %s', async (code) => {
  const { app, management } = fixture();
  management.prepare.mockRejectedValue(Object.assign(new Error('PQ preparation has not started'), { code }));
  await request(app).post('/api/sentry/v1/operations').set('x-test-user', '1').set('Origin', 'https://sysnode.info')
    .set('Cookie', 'csrf=abc').set('X-CSRF-Token', 'abc').send({}).expect(409, { error: code.toLowerCase() });
});
test('public collateral lookup is scoped to a registered Sentry identity', async () => {
  const { createSentryManagement } = require('../lib/sentryManagement');
  const adapter = { collateralTransaction: jest.fn(async () => ({ hex: 'aa' })) };
  const app = express();
  app.use(createSentryRouter({ management: createSentryManagement({ adapter }), sessionMw: { requireAuth: (_req, res) => res.sendStatus(401) } }));
  const proTxHash = '12'.repeat(32);
  await request(app).get('/collateral-transaction').query({ network: 'testnet', proTxHash, txid: proTxHash }).expect(422);
  await request(app).get('/collateral-transaction').query({ network: 'testnet', proTxHash: '0'.repeat(64) }).expect(422);
  await request(app).get('/collateral-transaction').query({ network: 'testnet', proTxHash }).expect(200, { hex: 'aa' });
  expect(adapter.collateralTransaction.mock.calls).toEqual([['testnet', proTxHash]]);
});
