'use strict';

const express = require('express');
const { SENTRY_PREFIXES } = require('./credentialedPaths');

const MAX_STANDARD_WEIGHT = 400_000;
const MAX_TX_HEX_LENGTH = 2 * MAX_STANDARD_WEIGHT;
const AUTHORIZATION_JSON_BYTES = MAX_TX_HEX_LENGTH + 64 * 1024;
const defaultJson = express.json({ limit: '256kb' });

// The Sentry router parses its own bodies after session, origin and quota checks.
function parseNonSentryJson(req, res, next) {
  const path = req.path.toLowerCase();
  if (SENTRY_PREFIXES.some((prefix) => path === prefix || path.startsWith(prefix + '/'))) return next();
  return defaultJson(req, res, next);
}

function signedPsbtLimit(prepared) {
  // Previous transactions and input metadata are already present in the
  // PSBT the backend issued. Budget the additional signed bytes separately.
  const issuedLength = prepared?.fundingPsbt?.length || 0;
  return issuedLength + 4 * Math.ceil(MAX_STANDARD_WEIGHT / 3) + 64 * 1024;
}

module.exports = { defaultJson, parseNonSentryJson, MAX_STANDARD_WEIGHT, MAX_TX_HEX_LENGTH,
  AUTHORIZATION_JSON_BYTES, signedPsbtLimit };
