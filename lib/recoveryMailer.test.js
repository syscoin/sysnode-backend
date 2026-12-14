const { createMailer } = require('./mailer');
test('recovery mail escapes labels, uses fixed subjects, exact UTC deadlines and trusted review link', async () => {
  const mailer = createMailer({
    transport: 'memory',
    publicBaseUrl: 'https://sysnode.info',
  });
  await mailer.sendRecoveryAlert({
    to: 'owner@example.com',
    kind: 'scheduled',
    account: '0x' + '11'.repeat(20),
    label: '<script>alert(1)</script>',
    chainName: 'zkTanenbaum',
    operationId: '0x' + '22'.repeat(32),
    operation: { executable_at: 1800000000, expires_at: 1800604800 },
    messageId: '<test@sysnode.info>',
  });
  const mail = mailer.outbox[0];
  expect(mail.html).not.toContain('<script>');
  expect(mail.html).toContain('&lt;script&gt;');
  expect(mail.html).toContain(
    'href="https://sysnode.info/account#recovery-alerts"'
  );
  expect(mail.text).toContain(new Date(1800000000000).toISOString());
  expect(mail.text).toContain('best effort');
  expect(mail.text).toContain('smart-account wallet');
  expect(mail.html).not.toContain('Open Pali');
  expect(mail.text).toContain('observed chain state, not a finality guarantee');
  expect(mail.text).toContain('A chain reorganization can change it');
  expect(mail.messageId).toBe('<test@sysnode.info>');
});

test('Guardian distinguishes a freeze, recovery and removal without inferring completion', async () => {
  const mailer = createMailer({ transport: 'memory' });
  const request = '0x' + '22'.repeat(32);
  const txHash = '0x' + '33'.repeat(32);
  async function alert(kind, data) {
    await mailer.sendGuardianAlert({
      to: 'owner@example.test',
      account: '0x' + '11'.repeat(20),
      event: { kind, observedAt: 1795000000, ...data },
    });
    const { text, html } = mailer.outbox.at(-1);
    for (const body of [text, html]) expect(body).toContain('18 Nov 2026 11:06:40 UTC');
    return text;
  }
  const frozen = await alert('frozen', { request, txHash, freezeUntil: 1795604800 });
  expect(frozen).toContain('Cleared request hash ' + request);
  expect(frozen).toContain('This freeze did not start recovery.');
  expect(frozen).toContain('Scheduled end Wed, 25 Nov 2026 11:06:40 UTC');
  const snapshot = await alert('frozen', {});
  expect(snapshot).toContain('at enrollment');
  expect(snapshot).not.toMatch(/Earliest|did not start/);
  const started = await alert('recovery', { request, txHash, readyAt: 1795000300 });
  expect(started).toContain('does not freeze spending');
  expect(started).toContain('Proposal hash ' + request);
  expect(started).toContain('Open Pali → Guardian');
  expect(started).toContain('Recovery window opens Wed, 18 Nov 2026 11:11:40 UTC');
  expect(started).not.toMatch(/vote|Window closes|Earliest|must approve/);
  for (const requireSpendingKey of [true, false]) {
    const initial = await alert('recovery', {
      request, readyAt: 1795000300, expiresAt: 1795000600, requireSpendingKey,
    });
    expect(initial).toContain('Window closes Wed, 18 Nov 2026 11:16:40 UTC');
    expect(initial).toContain(requireSpendingKey ? 'must approve' : 'without a spending key');
  }
  expect(await alert('recovered', { request, approved: true })).toContain('Recovery approved and completed');
  const declined = await alert('retired', { request, txHash });
  expect(declined).toContain('Recovery declined and guardian removed');
  expect(declined).toContain('Proposal hash ' + request);
  const removed = await alert('retired', { txHash });
  expect(removed).toContain('Guardian removed');
  expect(removed).not.toMatch(/declined|Proposal hash/);
  const queued = await alert('queued', { request, readyAt: 1795000300 });
  expect(queued).toContain('Earliest release Wed, 18 Nov 2026 11:11:40 UTC');
  expect(await alert('reorg', {})).toContain('does not confirm cancellation');
});
