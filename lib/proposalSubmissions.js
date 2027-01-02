'use strict';

// proposal_submissions repository.
//
// A submission row represents a proposal the user has committed to
// publishing. The canonical hashing fields (parent_hash, revision,
// time_unix, data_hex, proposal_hash) are FROZEN at create() time —
// the repo exposes no API to mutate them afterwards because the
// collateral OP_RETURN commits to proposal_hash; changing any
// contributing field would de-couple the on-chain collateral from
// the object we later submit, which is unrecoverable.
//
// State machine (see db/migrations/001_init.sql for prose):
//
//       create()                attachCollateral(txid)
//          │                           │
//          ▼                           ▼
//     ┌──────────┐             ┌─────────────────────┐
//     │ prepared │────────────▶│ awaiting_collateral │
//     └──────────┘             └─────────────────────┘
//          │                          │  │
//          │ remove()                 │  │ markSubmitted({ governanceHash })
//          ▼                          │  ▼
//       (deleted)                     │ ┌───────────┐
//                                     │ │ submitted │ (terminal)
//                                     │ └───────────┘
//                                     │ markFailed({ reason, detail })
//                                     ▼
//                                  ┌────────┐
//                                  │ failed │ (terminal)
//                                  └────────┘
//
// Transitions are enforced by the repo; a transition the state
// machine does not allow raises an error with a stable `.code` string
// the route layer can surface.

const STATUS = Object.freeze({
  PREPARED: 'prepared',
  AWAITING_COLLATERAL: 'awaiting_collateral',
  SUBMITTED: 'submitted',
  FAILED: 'failed',
});

const ALL_STATUSES = new Set(Object.values(STATUS));
const MAX_TITLE_BYTES = 256;
const PAGE_SIZE = 50;
const USER_BUDGET = { rows: 50, bytes: 64 * 1024 };
const SHARED_BUDGET = { rows: 2048, bytes: 2 * 1024 * 1024 };

function toBigIntSats(v) {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || !Number.isInteger(v)) {
      throw new Error('payment_amount_sats must be an integer');
    }
    return BigInt(v);
  }
  if (typeof v === 'string' && /^-?\d+$/.test(v)) return BigInt(v);
  throw new Error('payment_amount_sats must be number | bigint | digit-string');
}

function mapRow(row) {
  if (!row) return null;
  const amount = row.payment_amount_sats;
  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    draftId: row.draft_id == null ? null : Number(row.draft_id),

    parentHash: row.parent_hash,
    revision: Number(row.revision),
    timeUnix: Number(row.time_unix),
    dataHex: row.data_hex,
    proposalHash: row.proposal_hash,

    title: row.title,
    name: row.name,
    url: row.url,
    paymentAddress: row.payment_address,
    paymentAmountSats:
      typeof amount === 'bigint' ? amount : BigInt(amount ?? 0),
    paymentCount: Number(row.payment_count),
    startEpoch: Number(row.start_epoch),
    endEpoch: Number(row.end_epoch),

    status: row.status,
    collateralTxid: row.collateral_txid,
    collateralConfs: Number(row.collateral_confs),
    governanceHash: row.governance_hash,
    failReason: row.fail_reason,
    failDetail: row.fail_detail,

    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function err(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function requireString(name, v) {
  if (typeof v !== 'string' || v.length === 0) {
    throw err(`${name}_required`, `${name} is required`);
  }
  return v;
}

function createProposalSubmissionsRepo(db, opts = {}) {
  const now = opts.now ?? (() => Date.now());

  const insert = db
    .prepare(
      `INSERT INTO proposal_submissions (
         user_id, draft_id,
         parent_hash, revision, time_unix, data_hex, proposal_hash,
         title, name, url, payment_address, payment_amount_sats,
         payment_count, start_epoch, end_epoch,
         status, collateral_txid, collateral_confs,
         governance_hash, fail_reason, fail_detail,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .safeIntegers(true);

  const byIdStmt = db
    .prepare(`SELECT * FROM proposal_submissions WHERE id = ?`)
    .safeIntegers(true);
  const byIdForUserStmt = db
    .prepare(
      `SELECT * FROM proposal_submissions WHERE id = ? AND user_id = ?`
    )
    .safeIntegers(true);
  // Project bounded summaries in SQL so old titles and diagnostics never
  // enter the list buffer. Individual lookups retain the complete record.
  const open = "status IN ('prepared','awaiting_collateral')";
  const summary = `id, user_id, draft_id, parent_hash, revision, time_unix,
    data_hex, proposal_hash, name, url, payment_address, payment_amount_sats,
    payment_count, start_epoch, end_epoch, status, collateral_txid,
    collateral_confs, governance_hash, fail_reason, created_at, updated_at,
    CASE WHEN length(CAST(title AS BLOB)) <= ${MAX_TITLE_BYTES} THEN title ELSE name END AS title,
    CASE WHEN length(CAST(fail_detail AS BLOB)) <= 1024 THEN fail_detail END AS fail_detail`;
  const listForUserStmt = db.prepare(
    `SELECT ${summary} FROM proposal_submissions
      WHERE user_id = ? AND ((${open}), updated_at, id) < (?, ?, ?)
      ORDER BY (${open}) DESC, updated_at DESC, id DESC LIMIT ?`
  ).safeIntegers(true);
  const countForUserStmt = db.prepare(
    'SELECT COUNT(*) AS n FROM proposal_submissions WHERE user_id = ?'
  );
  const byStatusStmt = db
    .prepare(
      `SELECT ${summary} FROM proposal_submissions
        WHERE status = ?
        ORDER BY updated_at ASC, id ASC`
    )
    .safeIntegers(true);
  const byTxidStmt = db
    .prepare(
      `SELECT * FROM proposal_submissions WHERE collateral_txid = ?`
    )
    .safeIntegers(true);
  const byGovHashStmt = db
    .prepare(
      `SELECT * FROM proposal_submissions WHERE governance_hash = ?`
    )
    .safeIntegers(true);
  const byProposalHashForUserStmt = db
    .prepare(
      `SELECT * FROM proposal_submissions
        WHERE user_id = ? AND proposal_hash = ?`
    )
    .safeIntegers(true);
  // Codex PR8 round 2 P1: proposalHash bakes in `time` (seconds since
  // epoch), so two retries of the same logical /prepare that cross a
  // one-second boundary hash differently and bypass a hash-keyed
  // idempotency check. Look up by the time-free canonical payload
  // (data_hex) instead. Scoped to the user so two different users
  // submitting coincidentally-identical text get independent rows.
  const byPreparedDataHexForUserStmt = db
    .prepare(
      `SELECT * FROM proposal_submissions
        WHERE user_id = ? AND data_hex = ? AND status = 'prepared'
        ORDER BY created_at DESC, id DESC
        LIMIT 1`
    )
    .safeIntegers(true);

  const deleteForUserStmt = db.prepare(
    `DELETE FROM proposal_submissions
      WHERE id = ? AND user_id = ?
        AND status IN ('prepared', 'failed')`
  );

  // A payment may already have been made before the wallet records its
  // txid. Keep its frozen hash until the proposal can no longer be submitted.
  const expireStmt = db.prepare(`
    DELETE FROM proposal_submissions WHERE id IN (
      SELECT id FROM proposal_submissions
      WHERE status = 'prepared' AND collateral_txid IS NULL AND end_epoch <= ?
      ORDER BY end_epoch LIMIT 50
    )`);
  function expirePrepared() {
    return expireStmt.run(Math.floor(now() / 1000)).changes;
  }

  const usage = (filter) => db.prepare(`
    SELECT COUNT(*) AS rows, SUM(preparation_bytes) AS bytes FROM (
      SELECT preparation_bytes FROM proposal_submissions INDEXED BY idx_proposal_unsubmitted
      WHERE status <> 'submitted' ${filter} LIMIT ?
    )`);
  const userUsage = usage('AND user_id = ?');
  const sharedUsage = usage('');
  function exceeds(used, budget) {
    return used.rows > budget.rows || used.bytes > budget.bytes;
  }

  // Insert first to obtain the SQLite writer lock and preserve the unique
  // constraint's idempotent retry path even when the last slot just filled.
  const admit = db.transaction((userId, ...values) => {
    const r = insert.run(userId, ...values);
    if (exceeds(userUsage.get(userId, USER_BUDGET.rows + 1), USER_BUDGET) ||
        exceeds(sharedUsage.get(SHARED_BUDGET.rows + 1), SHARED_BUDGET)) {
      throw err('submission_limit', 'Unsubmitted proposal budget reached');
    }
    return mapRow(byIdStmt.get(r.lastInsertRowid));
  });

  function create(input) {
    const {
      userId,
      draftId = null,
      parentHash = '0',
      revision = 1,
      timeUnix,
      dataHex,
      proposalHash,
      title = '',
      name,
      url,
      paymentAddress,
      paymentAmountSats,
      paymentCount = 1,
      startEpoch,
      endEpoch,
    } = input || {};

    if (!Number.isInteger(userId) || userId <= 0) {
      throw err('user_required', 'userId is required');
    }
    if (!Number.isInteger(timeUnix) || timeUnix <= 0) {
      throw err('time_required', 'timeUnix must be positive integer');
    }
    requireString('dataHex', dataHex);
    if (!/^[0-9a-f]*$/.test(dataHex) || dataHex.length % 2 !== 0) {
      throw err('data_hex_invalid', 'dataHex must be lowercase hex, even length');
    }
    requireString('proposalHash', proposalHash);
    if (!/^[0-9a-f]{64}$/.test(proposalHash)) {
      throw err('proposal_hash_invalid', 'proposalHash must be 64 lowercase hex chars');
    }
    requireString('name', name);
    requireString('url', url);
    requireString('paymentAddress', paymentAddress);
    if (typeof title !== 'string' || Buffer.byteLength(title) > MAX_TITLE_BYTES) {
      throw err('title_invalid', 'Invalid proposal title');
    }
    if (!Number.isInteger(startEpoch) || !Number.isInteger(endEpoch)) {
      throw err('epoch_required', 'startEpoch/endEpoch must be integers');
    }
    const amt = toBigIntSats(paymentAmountSats);
    if (amt <= 0n) throw err('amount_invalid', 'paymentAmountSats must be > 0');

    const t = now();
    return admit.immediate(
      userId,
      draftId,
      parentHash,
      revision,
      timeUnix,
      dataHex,
      proposalHash,
      title,
      name,
      url,
      paymentAddress,
      amt,
      Math.trunc(Number(paymentCount)) || 1,
      startEpoch,
      endEpoch,
      STATUS.PREPARED,
      null, // collateral_txid
      0, // collateral_confs
      null, // governance_hash
      null, // fail_reason
      null, // fail_detail
      t,
      t
    );
  }

  function getById(id) {
    return mapRow(byIdStmt.get(id));
  }
  function getByIdForUser(id, userId) {
    return mapRow(byIdForUserStmt.get(id, userId));
  }
  function listForUser(userId, { before = [2, 0, 0], limit = PAGE_SIZE } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > PAGE_SIZE + 1) {
      throw err('bad_limit', 'Invalid page size');
    }
    return listForUserStmt.all(userId, ...before, limit).map(mapRow);
  }
  function listByStatus(status) {
    if (!ALL_STATUSES.has(status)) {
      throw err('status_invalid', `unknown status: ${status}`);
    }
    return byStatusStmt.all(status).map(mapRow);
  }
  function findByCollateralTxid(txid) {
    if (!txid) return null;
    return mapRow(byTxidStmt.get(txid));
  }
  function findByGovernanceHash(hash) {
    if (!hash) return null;
    return mapRow(byGovHashStmt.get(hash));
  }
  function findByProposalHashForUser(userId, hash) {
    if (!hash) return null;
    return mapRow(byProposalHashForUserStmt.get(userId, hash));
  }
  function findPreparedByDataHexForUser(userId, dataHex) {
    if (!dataHex) return null;
    return mapRow(byPreparedDataHexForUserStmt.get(userId, dataHex));
  }

  // prepared → awaiting_collateral
  function attachCollateral(id, userId, txid) {
    if (typeof txid !== 'string' || !/^[0-9a-fA-F]{64}$/.test(txid)) {
      throw err('txid_invalid', 'txid must be 64-char hex');
    }
    const txidLower = txid.toLowerCase();
    const existing = byIdForUserStmt.get(id, userId);
    if (!existing) return null;
    if (existing.status !== STATUS.PREPARED) {
      throw err(
        'status_not_prepared',
        `cannot attach collateral from status "${existing.status}"`
      );
    }
    // Pre-check the txid to produce a friendly error rather than a
    // raw SQLite UNIQUE message. This read-before-write catches the
    // common case (same user clicks twice, different rows already
    // wearing the txid) without needing to round-trip the DB error.
    const clash = byTxidStmt.get(txidLower);
    if (clash) {
      throw err(
        'txid_already_used',
        'This transaction is already associated with another proposal.'
      );
    }
    // Codex PR8 round 4 P1: the prior UPDATE only filtered on
    // id/user_id, so the pre-read status check + write were NOT
    // atomic across concurrent workers. Two racing /txid requests
    // for the same row could both see status='prepared', both pass
    // the clash check (if txids differ), and both UPDATE — with the
    // second silently overwriting the first's collateral_txid. That
    // violates the state machine and can bind the submission to the
    // wrong collateral transaction. Fix: fold the expected old
    // status into the WHERE clause as a compare-and-swap and reject
    // on zero-changes.
    let info;
    try {
      info = db.prepare(
        `UPDATE proposal_submissions
            SET status = ?, collateral_txid = ?, updated_at = ?
          WHERE id = ? AND user_id = ? AND status = ?`
      ).run(
        STATUS.AWAITING_COLLATERAL,
        txidLower,
        now(),
        id,
        userId,
        STATUS.PREPARED
      );
    } catch (e) {
      // Codex PR8 round 3 P2: the read-above + write-here pair is
      // not atomic. Two concurrent attach-collateral requests (same
      // user, two different rows, same txid) can both pass the clash
      // check and both hit this UPDATE — the partial unique index
      // `idx_proposal_submissions_collateral_txid` will reject the
      // second write with SQLITE_CONSTRAINT_UNIQUE. Normalize to the
      // same stable `txid_already_used` code the pre-check raises
      // so the route layer returns 409 consistently instead of
      // bubbling up as a generic 500.
      const raw = String((e && e.message) || e);
      if (
        (e && (e.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
          e.code === 'SQLITE_CONSTRAINT')) ||
        /UNIQUE constraint failed/i.test(raw)
      ) {
        throw err(
          'txid_already_used',
          'This transaction is already associated with another proposal.'
        );
      }
      throw e;
    }
    if (Number(info.changes) === 0) {
      // CAS miss: between our pre-read and this UPDATE, another
      // actor (different worker or request) changed this row's
      // status out of 'prepared'. Re-read to produce a precise,
      // stable error rather than a silent overwrite.
      const current = byIdForUserStmt.get(id, userId);
      if (!current) return null; // row disappeared (remove())
      if (current.status !== STATUS.PREPARED) {
        throw err(
          'status_not_prepared',
          `cannot attach collateral from status "${current.status}"`
        );
      }
      // Row is still prepared but UPDATE matched zero rows — should
      // not happen. Surface as a retryable generic error so the
      // client can retry instead of receiving a false-OK.
      throw err(
        'attach_cas_miss',
        'Could not attach collateral due to a concurrent update; please retry.'
      );
    }
    return mapRow(byIdStmt.get(id));
  }

  // Dispatcher: bump confs for a row the dispatcher already identified
  // via listByStatus('awaiting_collateral'). No user scope.
  function updateConfirmations(id, confs) {
    if (!Number.isInteger(confs) || confs < 0) {
      throw err('confs_invalid', 'confs must be non-negative integer');
    }
    db.prepare(
      `UPDATE proposal_submissions
          SET collateral_confs = ?, updated_at = ?
        WHERE id = ?`
    ).run(confs, now(), id);
    return mapRow(byIdStmt.get(id));
  }

  // awaiting_collateral → submitted (dispatcher only; no user scope)
  function markSubmitted(id, { governanceHash }) {
    if (!/^[0-9a-f]{64}$/i.test(governanceHash || '')) {
      throw err(
        'governance_hash_invalid',
        'governanceHash must be 64 hex chars'
      );
    }
    const row = byIdStmt.get(id);
    if (!row) return null;
    if (row.status !== STATUS.AWAITING_COLLATERAL) {
      throw err(
        'status_not_awaiting',
        `cannot mark submitted from status "${row.status}"`
      );
    }
    const gh = governanceHash.toLowerCase();
    const clash = byGovHashStmt.get(gh);
    if (clash && Number(clash.id) !== Number(id)) {
      throw err(
        'governance_hash_clash',
        'governance_hash already recorded on another row'
      );
    }
    // Codex PR8 round 5 P1: the read-above + write-here pair is not
    // atomic. Two dispatcher workers processing the same row can
    // each read `awaiting_collateral`, each pass the clash check
    // (governance_hash identical), and each UPDATE — the second
    // silently overwriting updated_at. More importantly, each
    // worker then treats the transition as its *own* success and
    // fires duplicate submitted-side effects (notably the
    // "proposal submitted" email). Fold the expected old status
    // into the WHERE clause as a compare-and-swap and treat zero
    // changed rows as a raced no-op — the caller returns `null`
    // and the winning worker keeps its role as the emit-once
    // origin.
    let info;
    try {
      info = db.prepare(
        `UPDATE proposal_submissions
            SET status = ?, governance_hash = ?, updated_at = ?
          WHERE id = ? AND status = ?`
      ).run(STATUS.SUBMITTED, gh, now(), id, STATUS.AWAITING_COLLATERAL);
    } catch (e) {
      // Codex PR8 round 11 P2: the read-above + write-here clash
      // check is still NOT atomic — between the `byGovHashStmt.get`
      // above and this UPDATE, another worker can insert/update
      // another row to claim the same governance_hash. The partial
      // UNIQUE index on `governance_hash` (a single governance hash
      // may only belong to one submission row) will then reject
      // this UPDATE with SQLITE_CONSTRAINT_UNIQUE. The dispatcher's
      // duplicate-recovery path expects `governance_hash_clash` as
      // the stable signal to transition the row to terminal failed;
      // bubbling the raw SQLite error up instead leaves the
      // dispatcher's `clashed` flag false and the row stuck in
      // awaiting_collateral to be retried forever. Normalize here
      // (same pattern used in attachCollateral for the collateral-
      // txid unique clash) so the caller always sees one code.
      const raw = String((e && e.message) || e);
      if (
        (e && (e.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
          e.code === 'SQLITE_CONSTRAINT')) ||
        /UNIQUE constraint failed/i.test(raw)
      ) {
        throw err(
          'governance_hash_clash',
          'governance_hash already recorded on another row'
        );
      }
      throw e;
    }
    if (Number(info.changes) === 0) {
      // Raced: another worker flipped status out of
      // `awaiting_collateral` between our pre-read and this UPDATE.
      // Return null so the dispatcher treats this pass as a silent
      // no-op rather than a successful submission.
      return null;
    }
    return mapRow(byIdStmt.get(id));
  }

  // Any non-terminal state → failed. Terminal states are rejected so
  // we don't accidentally overwrite a 'submitted' row with 'failed'
  // due to a flaky secondary check.
  function markFailed(id, { reason, detail }) {
    requireString('reason', reason);
    const row = byIdStmt.get(id);
    if (!row) return null;
    if (row.status === STATUS.SUBMITTED || row.status === STATUS.FAILED) {
      throw err(
        'status_terminal',
        `cannot mark failed from terminal status "${row.status}"`
      );
    }
    // Codex PR8 round 7 P1: the pre-read above is not sufficient on
    // its own in a multi-worker dispatcher setup. Between the
    // `byIdStmt.get(id)` and this UPDATE another worker can flip
    // the same row to `submitted` (via markSubmitted's own CAS) or
    // to `failed` (via a sibling error path), and we would still
    // stomp the row back to `failed` — corrupting the terminal
    // state and potentially firing the wrong side effects (onFailed
    // after an onSubmitted already went out). Gate the UPDATE on
    // the row still being in a non-terminal status.
    const info = db.prepare(
      `UPDATE proposal_submissions
          SET status = ?, fail_reason = ?, fail_detail = ?, updated_at = ?
        WHERE id = ? AND status NOT IN (?, ?)`
    ).run(
      STATUS.FAILED,
      reason,
      detail == null ? null : String(detail),
      now(),
      id,
      STATUS.SUBMITTED,
      STATUS.FAILED
    );
    if (Number(info.changes) === 0) {
      // Raced: another worker transitioned this row into a terminal
      // state between our pre-read and the UPDATE. Return null so
      // the dispatcher treats this pass as a silent no-op — matches
      // the markSubmitted CAS-miss contract.
      return null;
    }
    return mapRow(byIdStmt.get(id));
  }

  // Users can only delete rows that have NOT been published. This
  // matches the partial DELETE statement above. Returns the number of
  // rows affected.
  function remove(id, userId) {
    const info = deleteForUserStmt.run(id, userId);
    return Number(info.changes);
  }

  return {
    STATUS,
    create,
    getById,
    getByIdForUser,
    listForUser,
    countForUser: (userId) => countForUserStmt.get(userId).n,
    expirePrepared,
    listByStatus,
    findByCollateralTxid,
    findByGovernanceHash,
    findByProposalHashForUser,
    findPreparedByDataHexForUser,
    attachCollateral,
    updateConfirmations,
    markSubmitted,
    markFailed,
    remove,
  };
}

module.exports = {
  createProposalSubmissionsRepo,
  MAX_TITLE_BYTES,
  PAGE_SIZE,
  STATUS,
  mapRow,
};
