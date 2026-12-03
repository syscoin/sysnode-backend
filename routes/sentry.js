'use strict';
const { defaultJson, AUTHORIZATION_JSON_BYTES } = require('../lib/sentryBodyLimits');
const express = require('express');
function createSentryRouter({ management, sessionMw, csrfMw, limiter, readLimiter, heavyReadLimiter = (_req, _res, next) => next(), frontendUrl }) {
  const router = express.Router();
  const route = (fn) => async (req, res) => {
    try { res.json(await fn(req)); }
    catch (error) {
      if (error.code === 'P2MR_PAYOUT_INACTIVE' || error.code === 'P2MR_FUNDING_INACTIVE')
        return res.status(409).json({ error: error.code.toLowerCase() });
      res.status(error.status || 502).json({ error: error.code || 'sentry_unavailable' });
    }
  };
  if (readLimiter) router.use(readLimiter);
  router.get('/capabilities', route(() => management.capabilities()));
  router.get('/context', (req, res, next) => req.query.collateralTxid ? heavyReadLimiter(req, res, next) : next(), route((req) => {
    const { network, proTxHash, collateralTxid, collateralAddress, collateralVout } = req.query;
    return management.context(network, proTxHash, collateralTxid || collateralAddress
      ? { ...(collateralTxid ? { txid: collateralTxid } : {}), ...(collateralAddress ? { address: collateralAddress } : {}),
        vout: Number(collateralVout ?? (collateralAddress ? 0 : NaN)) }
      : undefined);
  }));
  router.get('/voting-context', heavyReadLimiter, route((req) => management.votingContext(req.query)));
  router.get('/collateral-transaction', heavyReadLimiter, route((req) => management.collateralTransaction(req.query)));
  // The public context is read-only. Every management route requires a
  // verified session. State-changing calls additionally bind the exact origin.
  router.use(sessionMw.requireAuth);
  router.use((req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    if (req.get('Origin') !== new URL(frontendUrl).origin) return res.status(403).json({ error: 'origin_mismatch' });
    return csrfMw.require(req, res, next);
  });
  if (limiter) router.use(limiter);
  router.get('/nodes', route((req) => management.watches(req.user.id)));
  router.post('/nodes', defaultJson, route((req) => management.watch(req.user.id, req.body)));
  router.delete('/nodes/:network/:proTxHash', route((req) => {
    management.unwatch(req.user.id, req.params.network, req.params.proTxHash); return { ok: true };
  }));
  router.get('/operations', route((req) => management.operations(req.user.id)));
  router.post('/operations', defaultJson, route((req) => management.prepare(req.user.id, req.body)));
  router.post('/operations/:id/authorize', express.json({ limit: AUTHORIZATION_JSON_BYTES }), route((req) => management.authorize(req.user.id, req.params.id, req.body)));
  router.post('/operations/:id/submit', (req, res, next) => {
    try { return express.json({ limit: management.signedBodyLimit(req.user.id, req.params.id) })(req, res, next); }
    catch (error) { return res.status(error.status || 502).json({ error: error.code || 'sentry_unavailable' }); }
  }, route((req) => management.submit(req.user.id, req.params.id, req.body)));
  router.post('/operations/:id/retry', defaultJson, route((req) => management.retry(req.user.id, req.params.id, req.body)));
  router.get('/operations/:id', route((req) => management.reconcile(req.user.id, req.params.id)));
  return router;
}
module.exports = { createSentryRouter };
