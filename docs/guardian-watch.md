# Guardian watch for zkSYS

A signed-in Sysnode user with a verified email can watch a deployed Pali Frame address on chain 5757. This connects a public address to that email. Anyone can observe the same events. A watch gives no account authority, sends no transaction and cannot cancel a payment. Disabling it requires the Sysnode password and the configured second factor.

The Account page shows the last observed event, the last block scanned and whether monitoring is current. Compare the **full request ID** and action details inside Pali. An approval can survive failed execution. A queued request never pays the recipient by itself. If the request is unfamiliar, open Pali directly to check it. Email is best effort and a block can change.

**Start recovery** requests new keys. Spending continues under the existing rules unless a guardian separately freezes a Protected account. A freeze clears the payment queue and lasts up to seven days. It does not renew automatically. A freeze alert records the observation and its scheduled end. It cannot tell you whether the freeze is still active.

The recovery window opens after the spending delay, if any, plus the recovery delay. If approval is required, one spending key must approve during that window. Approval completes recovery in the same transaction, so Sysnode sends one completion alert. Otherwise the guardian can complete recovery during that window. Nothing happens automatically at the opening time. Check **Pali → Guardian** for the current request, expiry and actions. A decline removes the guardian. A payment approval is separate.

## Operator setup

Use the manual deployment procedure for the first rollout of `003_guardian_watch.sql`. The automated host deploy rejects schema changes. Stop writes, make a consistent SQLite backup and rehearse startup with a copy. The backend runs pending migrations when it opens the database. Verify `003_guardian_watch.sql` appears in `schema_migrations` and the database passes `PRAGMA quick_check` before restoring traffic. To roll back before reopening, restore the matching backend and database together.

Deploy the backend before the dashboard. Guardian requests identify the account shown in the tab. A stale tab must reload the current account before changing a watch. No watch changes are retried automatically.

The default is off. Enable only after matching the deployment and the Server block and receipt APIs against the qualified release. Set both of the following in the service environment.

- `GUARDIAN_RPC_URL` points at a trusted HTTPS zkSYS node or a local loopback endpoint.
- `GUARDIAN_GENESIS_HASH` is the approved 32-byte genesis block hash including `0x`. Obtain it independently of the RPC endpoint.

No deployment or public genesis is selected here. The legacy recovery registry is independent. An existing watch remains bound to its genesis when configuration changes.

## Operation

For the fresh 5757 deployment the watcher accepts the minimal proxy for
`0x71e9258f6075db445bb4efef14c1336610e0d0c3` with implementation runtime
Keccak-256 `0xbfb53b6376b6c3891b8a39711240d0b11e3480fde15030f891170ad223f10ab6`.
The fixture in `tests/fixtures/guardian-v33.hex` contains the runtime compiled from
`contracts/yul/pali/PaliFrameAccount.yul` in Server #448 (source SHA-256
`f14e56af30a274eef56dddf2a51c12f9d188fd23c3afa9a1ff265311bbcbcd2e`) with
solc 0.8.28, strict assembly, optimization and Cancun. Compare it with
`eth_getCode` at the registered implementation before enabling watches.
A first-use account can be enrolled after deployment.

A five-second poll reads one head for all watches. With no watches it reads nothing. Enrollment checks the proxy, implementation and account state at a canonical block hash. When recovery is installed it verifies the module runtime and reads the proposal, expiry and spending-key requirement at that same block. A live proposal log carries only its opening time. The scanner never guesses the expiry or polls accounts for policy changes. If that block is replaced, the scanner repeats the check once per affected address at the replacement height before advancing. This preserves both an unexpired recovery request and a pending payment or active freeze without importing historical activity. If a fork removes the deployment itself, there is no active request at that height. The existing watch still listens for future activity at that address. New enrollments require a deployed proxy.

The scanner checks block continuity, skips negative derived log blooms and reads candidate receipts by block hash. A missing or zero bloom on a nonempty block requires receipt reads. It relies on the paired Server to return complete canonical headers and receipts, including the surviving Frame logs. Never point this service at an endpoint that synthesizes or drops logs. A filter notification alone cannot establish completeness.

One indexed SQLite join matches the emitting account to all watches. The cursor and email queue commit together. A restart resumes at the durable cursor. Unavailable or inconsistent reads pause advancement and mark monitoring degraded. A confirmed replacement withdraws orphaned alerts, queues a correction if a send was attempted, then processes the replacement. The finalized checkpoint bounds automatic rewind. A conflicting finalized block requires operator review.

Mail failures retry with a stable Message-ID. A crash after SMTP acceptance can cause repeat mail. Stopping a watch deletes its pending alerts and local history. An email already handed to SMTP cannot be recalled. Monitor `guardian_scan_failed` and `guardian_delivery_failed` alongside node and mail health.
