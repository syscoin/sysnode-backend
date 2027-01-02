const { CHAIN } = require('./guardianRpc');

// Scan each block once. The durable cursor advances in the same SQLite
// transaction as the indexed join and the mail queue, even for empty ranges.
function createGuardianWatch({
  db,
  rpc,
  users,
  mailer,
  now = Date.now,
  log = () => {},
}) {
  const query = (sql) => db.prepare(sql);
  const tip = () =>
    query('SELECT * FROM guardian_blocks ORDER BY height DESC LIMIT 1').get();
  const header = (h) =>
    query('SELECT * FROM guardian_blocks WHERE height=?').get(h);
  const profile = () =>
    query('SELECT genesis FROM guardian_watches LIMIT 1').get();
  const insert = (b) =>
    query('INSERT INTO guardian_blocks(height,hash) VALUES(?,?)').run(
      b.height,
      b.hash
    );
  let status = 'catching_up',
    lastCheckedAt = null,
    running = false,
    delivering = false,
    timer = null;
  function read(userId) {
    const lastBlock = tip()?.height ?? null;
    const stale = !rpc || (lastCheckedAt && now() - lastCheckedAt > 60000);
    const rows = query(`SELECT w.id,w.account,w.label,w.from_height,
      EXISTS (SELECT 1 FROM guardian_alerts WHERE watch_id=w.id AND attempts>0 AND next_attempt IS NOT NULL) retrying,
      (SELECT event FROM guardian_alerts WHERE watch_id=w.id AND height<=? ORDER BY id DESC LIMIT 1) latest
      FROM guardian_watches w WHERE w.user_id=? ORDER BY w.id`).all(
      lastBlock,
      userId
    );
    return {
      enabled: !!rpc,
      chainId: CHAIN,
      watches: rows.map((w) => ({
        id: w.id,
        account: w.account,
        label: w.label,
        lastBlock,
        lastCheckedAt,
        status:
          stale || w.retrying || status === 'degraded'
            ? 'degraded'
            : lastBlock < w.from_height - 1
            ? 'catching_up'
            : status,
        latest: JSON.parse(w.latest),
      })),
    };
  }
  function add(user, account, label, { block: b, events = [] }) {
    db.transaction(() => {
      const active = profile();
      if (!rpc || (active && active.genesis !== rpc.genesis))
        throw Error('guardian_profile_changed');
      const start = tip();
      if (
        start &&
        (start.height > b.height ||
          (start.height === b.height && start.hash !== b.hash))
      )
        throw Error('guardian_stale_enrollment');
      const watches = query(
        'SELECT account FROM guardian_watches WHERE user_id=?'
      ).all(user);
      if (watches.some((w) => w.account === account))
        throw Error('already_subscribed');
      if (watches.length >= 20) throw Error('subscription_limit');
      if (!start) insert(b);
      const id =
        query(`INSERT INTO guardian_watches(user_id,account,label,from_height,genesis,prior_hash)
        VALUES (?,?,?,?,?,?)`).run(
          user,
          account,
          label,
          b.height + 1,
          rpc.genesis,
          b.hash
        ).lastInsertRowid;
      for (const event of events)
        query(
          'INSERT INTO guardian_alerts(watch_id,height,event,next_attempt) VALUES(?,?,?,?)'
        ).run(id, b.height, JSON.stringify(event), now());
    })();
  }
  function disable(user, id) {
    db.transaction(() => {
      if (
        !query('DELETE FROM guardian_watches WHERE user_id=? AND id=?').run(
          user,
          id
        ).changes
      )
        throw Object.assign(Error('not_found'), { status: 404 });
      if (!profile()) {
        query('DELETE FROM guardian_blocks').run();
        lastCheckedAt = null;
        status = 'catching_up';
      }
    })();
  }

  // Never send orphaned work. A message already handed to SMTP may have
  // arrived, so replace those observations with one correction per watch.
  function retract(from, to) {
    const correction = JSON.stringify({
      kind: 'reorg',
      observedAt: Math.floor(now() / 1000),
    });
    // A correction is local history. Move it with the anchor so another
    // rewind cannot drop it, resend it or reset its SMTP retry lease.
    query(`UPDATE guardian_alerts SET height=?
       WHERE height BETWEEN ? AND ? AND event->>'kind'='reorg'`).run(
      from - 1,
      from,
      to
    );
    query(`INSERT INTO guardian_alerts(watch_id,height,event,next_attempt)
       SELECT DISTINCT watch_id,?, ?, ? FROM guardian_alerts
       WHERE height BETWEEN ? AND ? AND attempts>0 AND watch_id NOT IN (
         SELECT watch_id FROM guardian_alerts
         WHERE next_attempt IS NOT NULL AND attempts=0 AND event->>'kind'='reorg'
       )`).run(from - 1, correction, now(), from, to);
    query('DELETE FROM guardian_alerts WHERE height BETWEEN ? AND ?').run(
      from,
      to
    );
    // Keep the boundary dirty until the snapshot commits, even if the
    // original fork returns while its replacement is being read.
    query(
      'UPDATE guardian_watches SET prior_hash=NULL WHERE from_height BETWEEN ? AND ?'
    ).run(from + 1, to + 1);
  }
  function guard(saved) {
    const t = tip();
    if (
      t?.height !== saved.height ||
      t.hash !== saved.hash ||
      profile()?.genesis !== rpc.genesis
    )
      throw Error('guardian_cursor_changed');
  }
  async function rewind(saved, head) {
    const start = query(
      'SELECT * FROM guardian_blocks ORDER BY height LIMIT 1'
    ).get();
    if (head.height < start.height) throw Error('guardian_behind');
    let a = start.height,
      z = Math.min(head.height, saved.height);
    // A lower head alone may be an RPC failover. Rewind only on a proven fork.
    if (header(z).hash === (await rpc.block(z)).hash) {
      if (z !== saved.height) throw Error('guardian_behind');
      return saved;
    }
    while (a < z) {
      const mid = Math.floor((a + z) / 2);
      if (header(mid).hash === (await rpc.block(mid)).hash) a = mid + 1;
      else z = mid;
    }
    if (a === 0 || (a === start.height && start.finalized))
      throw Error('guardian_finality_changed');
    const anchor = await rpc.block(a - 1);
    if (a > start.height && header(a - 1).hash !== anchor.hash)
      throw Error('guardian_unstable_head');
    await rpc.assertCanonical(head);
    db.transaction(() => {
      guard(saved);
      retract(a, saved.height);
      query('DELETE FROM guardian_blocks WHERE height>=?').run(a);
      if (!tip()) insert(anchor);
    })();
    return anchor;
  }
  async function scan() {
    const saved = tip();
    if (!saved || profile()?.genesis !== rpc.genesis)
      throw Error('guardian_profile_changed');
    const head = await rpc.head(saved);
    if (head.height === saved.height && head.hash === saved.hash)
      return checked(head, head.height);
    const start =
      head.height === saved.height + 1 && head.parent === saved.hash
        ? saved
        : await rewind(saved, head);
    const end = Math.min(head.height, start.height + 48);
    const blocks = [],
      events = [];
    let parent = start.hash;
    for (let h = start.height + 1; h <= end; h += 4) {
      const group = await Promise.all(
        Array.from({ length: Math.min(4, end - h + 1) }, async (_, i) => {
          const b = h + i === head.height ? head : await rpc.block(h + i);
          return { b, events: await rpc.events(b) };
        })
      );
      for (const { b, events: found } of group) {
        if (b.parent !== parent) throw Error('guardian_gap');
        parent = b.hash;
        blocks.push({ height: b.height, hash: b.hash, timestamp: b.timestamp });
        for (const e of found) events.push({ ...e, height: b.height });
      }
    }
    // A request or freeze can predate the replaced enrollment block. Rebuild
    // that snapshot once per account at the same height, before advancing.
    const range = JSON.stringify(blocks);
    const changed = () =>
      query(`SELECT w.id,w.account,b.value->>'height' height
      FROM json_each(?) b CROSS JOIN guardian_watches w INDEXED BY guardian_enrollment
      WHERE w.from_height=(b.value->>'height')+1 AND w.prior_hash IS NOT (b.value->>'hash')`).all(
        range
      );
    const snapshots = new Map();
    for (const { account, height } of changed()) {
      snapshots.set(height + account, {
        account,
        block: blocks[height - start.height - 1],
        logs: [],
      });
    }
    if (snapshots.size) {
      for (const e of events) snapshots.get(e.height + e.account)?.logs.push(e);
    }
    for (const { account, block, logs } of snapshots.values()) {
      const initial = await rpc.snapshot(account, block);
      if (!initial && logs.length) throw Error('guardian_incomplete_block');
      for (const event of (initial || []).toReversed()) {
        const match = logs.findIndex((e) =>
          e.kind === event.kind && (event.kind === 'frozen'
            ? e.freezeUntil === event.freezeUntil
            : e.request === event.request && e.readyAt === event.readyAt)
        );
        if (match < 0) logs.unshift(event);
        else logs[match] = { ...event, ...logs[match] };
      }
    }
    // Finality is needed only to prune checkpoints. Do not delay urgent
    // warnings on nodes that have not yet published a finalized block.
    const stable = await rpc.block('finalized').catch(() => null);
    const last = blocks.at(-1) || start;
    await rpc.assertCanonical(last);
    db.transaction(() => {
      guard(start);
      for (const b of blocks) insert(b);
      // Re-read the join after the RPC awaits in case a watch was just added.
      for (const { id, account, height } of changed()) {
        const current = snapshots.get(height + account);
        if (!current) throw Error('guardian_cursor_changed');
        query('DELETE FROM guardian_alerts WHERE watch_id=? AND height=?').run(
          id,
          height
        );
        for (const event of current.logs)
          query(
            'INSERT INTO guardian_alerts(watch_id,height,event,next_attempt) VALUES(?,?,?,?)'
          ).run(id, height, JSON.stringify(event), now());
        query('UPDATE guardian_watches SET prior_hash=? WHERE id=?').run(
          current.block.hash,
          id
        );
      }
      if (events.length)
        query(`INSERT INTO guardian_alerts(watch_id,height,event,next_attempt)
        SELECT w.id, e.value->>'height', e.value, ? FROM json_each(?) e
        CROSS JOIN guardian_watches w INDEXED BY guardian_accounts
        WHERE w.account=e.value->>'account' AND w.from_height<=e.value->>'height'
        ORDER BY e.key`).run(now(), JSON.stringify(events));
      if (stable && stable.height <= end) {
        const row = header(stable.height);
        if (row && row.hash !== stable.hash)
          throw Error('guardian_finality_changed');
        if (row && !row.finalized) {
          query('UPDATE guardian_blocks SET finalized=1 WHERE height=?').run(
            stable.height
          );
          query('DELETE FROM guardian_blocks WHERE height<?').run(
            stable.height
          );
          query(`DELETE FROM guardian_alerts AS old WHERE height<? AND next_attempt IS NULL
            AND EXISTS (SELECT 1 FROM guardian_alerts a WHERE a.watch_id=old.watch_id AND a.id>old.id)`).run(
            stable.height
          );
        }
      }
    })();
    checked(head, end);
  }
  function checked(head, end) {
    lastCheckedAt = now();
    const age = now() - head.timestamp * 1000;
    status =
      age > 120000 || age < -30000
        ? 'degraded'
        : end < head.height
        ? 'catching_up'
        : 'active';
  }

  async function deliver() {
    const work =
      query(`SELECT a.id FROM guardian_alerts a JOIN guardian_watches w ON w.id=a.watch_id
      JOIN users u ON u.id=w.user_id WHERE next_attempt<=? AND height<=? AND u.email_verified=1
      ORDER BY next_attempt,a.id LIMIT 50`).all(now(), tip()?.height ?? -1);
    for (const { id } of work) {
      const item =
        query(`SELECT a.*,w.user_id,w.label,w.account FROM guardian_alerts a
        JOIN guardian_watches w ON w.id=a.watch_id WHERE a.id=?`).get(id);
      if (!item) continue;
      const user = users.findById(item.user_id);
      if (!user?.emailVerified) continue;
      // The retry lease survives termination during SMTP. A stable Message-ID
      // allows recipients to coalesce a retry after an ambiguous acknowledgement.
      const retry =
        now() + Math.min(3600000, 60000 * 2 ** Math.min(item.attempts, 6));
      if (
        !query(
          'UPDATE guardian_alerts SET attempts=attempts+1,next_attempt=? WHERE id=? AND next_attempt<=?'
        ).run(retry, id, now()).changes
      )
        continue;
      try {
        await mailer.sendGuardianAlert({
          to: user.email,
          label: item.label,
          account: item.account,
          event: JSON.parse(item.event),
          messageId: `<guardian-${id}-${item.watch_id}@sysnode.info>`,
        });
        query('UPDATE guardian_alerts SET next_attempt=NULL WHERE id=?').run(
          id
        );
      } catch {
        log('guardian_delivery_failed', { id });
      }
    }
  }

  async function tick() {
    if (!rpc || running) return;
    running = true;
    try {
      if (!profile()) return;
      await scan();
    } catch (err) {
      status = 'degraded';
      log('guardian_scan_failed', {
        code: String(err?.message).startsWith('guardian_')
          ? err.message
          : 'rpc_or_storage_failure',
      });
      return;
    } finally {
      running = false;
    }
    // A busy SMTP transport must not stall block ingestion.
    if (delivering) return;
    delivering = true;
    try {
      await deliver();
    } catch {
      log('guardian_outbox_failed', {});
    } finally {
      delivering = false;
    }
  }
  function start() {
    if (!rpc || timer) return;
    timer = setInterval(tick, 5000);
    timer.unref();
    void tick();
  }
  function stop() {
    clearInterval(timer);
    timer = null;
  }
  return { tick, start, stop, read, add, disable, rpc };
}
module.exports = { createGuardianWatch };
