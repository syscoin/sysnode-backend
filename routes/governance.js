const express = require("express");
const router = express.Router();
const { client, rpcServices } = require("../services/rpcClient");
const securityLog = require("../lib/securityLog");

// Proposals remain readable during sync and when an optional snapshot RPC
// fails. Publishing a partial snapshot would mix votes and budgets.
async function readContextField(read) {
  try {
    return await read();
  } catch {
    return null;
  }
}

// Older clients consume the bare array. The dashboard can also request the
// candidate budget and voting thresholds from the same tip as the proposals.
async function readSnapshot(rpc, includeFundingContext) {
  if (!includeFundingContext) return { gobj: await rpc.gObject_list().call() };

  const tip = await readContextField(() => rpc.getBlockchainInfo().call());
  if (tip?.initialblockdownload !== false || typeof tip.bestblockhash !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(tip.bestblockhash)) {
    return { gobj: await rpc.gObject_list().call(), fundingContext: null };
  }
  const [gobj, governance] = await Promise.all([
    rpc.gObject_list().call(),
    readContextField(() => rpc.getGovernanceInfo().call()),
  ]);
  const endHash = await readContextField(() => rpc.getBestBlockHash().call());
  if (!governance || tip.bestblockhash !== endHash) {
    // Do not pair the previous roster's votes with the new cycle's budget.
    return { gobj, fundingContext: null };
  }
  return {
    gobj,
    fundingContext: {
      chain: tip.chain,
      height: tip.blocks,
      bestBlockHash: endHash,
      observedAt: Math.floor(Date.now() / 1000),
      nextSuperblock: governance.nextsuperblock,
      budget: governance.governancebudget,
      fundingThreshold: governance.fundingthreshold,
      minQuorum: governance.governanceminquorum,
    },
  };
}

router.post("/govlist", async (req, res) => {
  try {
    const includeFundingContext = req.body?.includeFundingContext === true;
    const { gobj, fundingContext } = await readSnapshot(rpcServices(client.callRpc), includeFundingContext);
    let complete = true;
    const list = [];
    Object.keys(gobj).forEach(key => {
      const entry = gobj[key];
      let dataString;
      try {
        // Core parses the decimal token itself. Rounding it through a JS
        // number first could turn an out-of-precision request into a valid one.
        dataString = JSON.parse(entry.DataString, includeFundingContext
          ? (name, value, context) => name === 'payment_amount' && typeof value === 'number'
            ? context.source : value
          : undefined);
      } catch (e) {
        if (entry.ObjectType === 1) complete = false;
        securityLog.event('govlist.malformed_data_string', {
          req,
          key,
          hash: entry && entry.Hash,
          message: e && e.message,
        });
        return;
      }

      list.push({
        // Payload text is untrusted proposal content. Core metadata must win
        // so a payload cannot forge voting identity, counts or validity flags.
        ...dataString,
        Key: key,
        Hash: entry.Hash,
        ColHash: entry.CollateralHash,
        ObectType: entry.ObjectType,
        CreationTime: entry.CreationTime,
        AbsoluteYesCount: entry.AbsoluteYesCount,
        YesCount: entry.YesCount,
        NoCount: entry.NoCount,
        AbstainCount: entry.AbstainCount,
        fBlockchainValidity: entry.fBlockchainValidity,
        IsValidReason: entry.IsValidReason,
        fCachedValid: entry.fCachedValid,
        fCachedFunding: entry.fCachedFunding,
        fCachedDelete: entry.fCachedDelete,
        fCachedEndorsed: entry.fCachedEndorsed
      });
    });

    list.sort((a, b) => b.AbsoluteYesCount - a.AbsoluteYesCount);
    if (includeFundingContext) {
      res.set("Cache-Control", "no-store");
      return res.send({ proposals: list, fundingContext: complete ? fundingContext : null });
    }
    res.send(list);
  } catch (e) {
    // F2 mini-audit fix: do NOT surface `e.message` to the client — an
    // RPC failure can leak internal hostnames, ports, or stack-adjacent
    // detail (e.g. "ECONNREFUSED 127.0.0.1:8370"). Log the full error
    // server-side for operator debugging and return a generic opaque
    // 500 to match the error-shape used by the rest of the API
    // (lib/appFactory.js).
    securityLog.event('govlist.rpc_failed', {
      req,
      message: e && e.message,
    });
    res.status(500).send({ error: 'internal' });
  }
});

module.exports = router;
