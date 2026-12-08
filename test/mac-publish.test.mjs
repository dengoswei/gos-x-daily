import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { macHome, sentId, profile, userId, chatId } from './helpers/mac-fixture.mjs';
import { effectiveSources } from '../source-config.mjs';

const history = f => path.join(f.ledger, 'published-urls.jsonl');

test('publish sends once through the pinned sender, records the full ledger and never resends', t => {
  const f = macHome(t);
  const publish = ['publish', '--publication', f.publication];
  const r = f.local(publish);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.status, 'sent_and_verified');
  assert.equal(r.json.messageId, sentId);
  assert.equal(r.json.publishedUrlsRecorded, true);
  assert.deepEqual(f.calls().map(c => c.op), ['auth', '+chat-messages-list', 'auth', '+messages-send', '+messages-mget']);
  assert.deepEqual(f.ledgerFiles(), ['.attempt.json', '.invoked.json', '.plan.json', '.readback.json', '.receipt.json']);
  const plan = JSON.parse(fs.readFileSync(f.prefix+'.plan.json', 'utf8'));
  const attempt = JSON.parse(fs.readFileSync(f.prefix+'.attempt.json', 'utf8'));
  const receipt = JSON.parse(fs.readFileSync(f.prefix+'.receipt.json', 'utf8'));
  assert.equal(attempt.planSha256, plan.planSha256);
  assert.deepEqual([receipt.status, receipt.messageId, receipt.idempotencyKey], ['api_accepted_not_read_confirmed', sentId, f.key]);
  assert.equal(JSON.parse(fs.readFileSync(f.prefix+'.invoked.json', 'utf8')).planSha256, plan.planSha256);
  assert.deepEqual(fs.readFileSync(history(f), 'utf8').trim().split('\n').map(line => JSON.parse(line).idempotencyKey), [f.key]);
  assert.equal(f.sends().length, 1);
  const again = f.local(publish);
  assert.equal(again.json.status, 'already_accepted');
  assert.equal(f.local(['status', '--date', f.date]).json.messageId, sentId);
  assert.equal(f.local(['start-run']).json.status, 'already_accepted');
  assert.equal(f.local(['reconcile', '--date', f.date]).json.status, 'sent_and_verified');
  assert.equal(f.sends().length, 1);
  assert.equal(fs.readFileSync(history(f), 'utf8').trim().split('\n').length, 1);
});

test('a same-day report already in recipient history blocks publish before any reservation', t => {
  const f = macHome(t);
  f.stubWith({ history: [{ message_id: 'om_syntheticprior', chat_id: chatId, sender: { id: profile }, content: `X AI 日报 ${f.date}` }] });
  const r = f.local(['publish', '--publication', f.publication]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.json, { status: 'already_present_requires_reconciliation', messageIds: ['om_syntheticprior'], date: f.date });
  assert.deepEqual(f.ledgerFiles(), []);
  assert.equal(f.sends().length, 0);
});

test('a failing CLI send retains an uncertain attempt that blocks every retry and new run', t => {
  const f = macHome(t);
  f.stubWith({ send: 'fail' });
  const publish = ['publish', '--publication', f.publication];
  const r = f.local(publish);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Delivery outcome uncertain; attempt retained/);
  assert.deepEqual(f.ledgerFiles(), ['.attempt.json', '.invoked.json', '.plan.json', '.uncertain.json']);
  assert.equal(JSON.parse(fs.readFileSync(f.prefix+'.uncertain.json', 'utf8')).status, 'uncertain_stop_reconcile');
  assert.equal(fs.existsSync(history(f)), false);
  f.stubWith({});
  assert.match(f.local(publish).stderr, /Prior delivery attempt\/receipt exists/);
  assert.match(f.local(['start-run']).stderr, /Prior delivery attempt\/receipt exists/);
  assert.equal(f.local(['status', '--date', f.date]).json.status, 'attempt_requires_reconciliation');
  assert.equal(f.local(['reconcile', '--date', f.date]).json.status, 'attempt_requires_reconciliation');
  assert.equal(f.sends().length, 1);
  assert.deepEqual(f.ledgerFiles(), ['.attempt.json', '.invoked.json', '.plan.json', '.uncertain.json']);
});

test('publish refuses a changed identity, non-native transport, foreign ledger or pre-cutover date before reserving', t => {
  const f = macHome(t);
  f.stubWith({ auth: { appId: profile, brand: 'feishu', userOpenId: 'ou_' + 'b'.repeat(32), identities: { bot: { available: true, status: 'ready' } } } });
  assert.match(f.local(['publish', '--publication', f.publication]).stderr, /identity mismatch/);
  f.stubWith({});
  const original = JSON.parse(fs.readFileSync(f.publication, 'utf8'));
  f.write(f.publication, { ...original, snapshotInputs: { ...original.snapshotInputs, transport: undefined } });
  assert.match(f.local(['publish', '--publication', f.publication]).stderr, /native post transport/);
  f.write(f.publication, { ...original, ledgerDir: path.join(f.home, 'other-ledger') });
  assert.match(f.local(['publish', '--publication', f.publication]).stderr, /must use this Mac ledger/);
  f.write(f.publication, original);
  const authority = JSON.parse(fs.readFileSync(path.join(f.home, 'mac-authority.json'), 'utf8'));
  f.write('mac-authority.json', { ...authority, notBeforeDate: '2999-01-01' });
  assert.match(f.local(['publish', '--publication', f.publication]).stderr, /Mac cutover incomplete/);
  assert.deepEqual(f.ledgerFiles(), []);
  assert.equal(f.sends().length, 0);
});

test('doctor verifies pins, bot identity and recipient without sending', t => {
  const f = macHome(t);
  const r = f.local(['doctor']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.status, 'dependencies_verified');
  assert.deepEqual(r.json.identity, { appId: profile, bot: 'ready' });
  assert.equal(r.json.readyForProduction, true);
  assert.deepEqual(f.calls().map(c => c.op), ['auth', '+chat-messages-list']);
  f.stubWith({ auth: { appId: profile, brand: 'feishu', userOpenId: userId, identities: { bot: { available: true, status: 'expired' } } } });
  assert.match(f.local(['doctor']).stderr, /identity mismatch/);
  fs.appendFileSync(path.join(f.home, 'cli.mjs'), '// changed\n');
  assert.match(f.local(['doctor']).stderr, /Pinned dependency changed/);
  assert.equal(f.calls().length, 3);
  assert.equal(f.sends().length, 0);
});

test('start-run freezes the roster in a new run directory and refuses unsafe environments or cutover', t => {
  const f = macHome(t);
  const r = f.local(['start-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.status, 'run_created');
  assert.equal(path.dirname(r.json.run), path.join(f.home, 'runs'));
  assert.ok(path.basename(r.json.run).startsWith(f.date+'-'));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(r.json.run, 'sources.frozen.json'), 'utf8')),
    effectiveSources(JSON.parse(fs.readFileSync(new URL('../config/sources.json', import.meta.url), 'utf8')),
      JSON.parse(fs.readFileSync(path.join(f.home, 'sources.local.json'), 'utf8'))));
  const runtime = JSON.parse(fs.readFileSync(path.join(r.json.run, 'runtime.json'), 'utf8'));
  assert.equal(runtime.sourcesFile, path.join(r.json.run, 'sources.frozen.json'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.json.run, 'run.json'), 'utf8')).date, f.date);
  assert.notEqual(f.local(['start-run']).json.run, r.json.run);
  assert.deepEqual(f.calls(), []);
  const env = f.env;
  env.LARK_SYNTHETIC_OVERRIDE = '1';
  assert.match(f.local(['start-run']).stderr, /Unexpected credential\/configuration environment override/);
  delete env.LARK_SYNTHETIC_OVERRIDE;
  const authority = JSON.parse(fs.readFileSync(path.join(f.home, 'mac-authority.json'), 'utf8'));
  f.write('mac-authority.json', { ...authority, remoteScheduleDisabled: false });
  assert.match(f.local(['start-run']).stderr, /Mac cutover incomplete/);
  assert.equal(fs.readdirSync(path.join(f.home, 'runs')).length, 2);
});

test('identity check reads the signed-in user from identities.user and still refuses another user there', t => {
  const f = macHome(t);
  const nested = openId => ({ auth: { appId: profile, brand: 'feishu', identities: { bot: { available: true, status: 'ready' }, user: { openId } } } });
  f.stubWith(nested('ou_' + 'b'.repeat(32)));
  assert.match(f.local(['publish', '--publication', f.publication]).stderr, /identity mismatch/);
  f.stubWith({ auth: { appId: profile, brand: 'feishu', identities: { bot: { available: true, status: 'ready' } } } });
  assert.match(f.local(['publish', '--publication', f.publication]).stderr, /identity mismatch/);
  assert.equal(f.sends().length, 0);
  f.stubWith(nested(userId));
  assert.equal(f.local(['publish', '--publication', f.publication]).status, 0);
  assert.equal(f.sends().length, 1);
});

test('deliveryMode doc-only publishes digest to Cloud Doc, sends only doc-link reminder and task, and blocks resend', t => {
  const f = macHome(t, { deliveryMode: 'doc-only' });
  const r = f.local(['publish', '--publication', f.publication]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.status, 'sent_and_verified');
  assert.equal(r.json.deliveryMode, 'doc-only');
  assert.equal(r.json.messageId, sentId);
  assert.equal(r.json.publishedUrlsRecorded, true);
  assert.equal(r.json.docSync.status, 'doc_created');
  assert.equal(r.json.docSync.docUrl, 'https://example.invalid/docx/doxcnsynthdoc');
  assert.equal(r.json.docSync.notification.status, 'notified');
  assert.equal(r.json.docSync.task.status, 'task_created');

  assert.deepEqual(f.calls().map(c => c.op), ['auth', '+chat-messages-list', '+create', '+messages-send', '+create', '+messages-mget']);
  assert.equal(f.sends().length, 1);
  const reminderContent = f.sends()[0].args[f.sends()[0].args.indexOf('--content') + 1];
  assert.match(reminderContent, new RegExp(`Gos X Daily 已更新 · ${f.date}`));
  assert.match(reminderContent, /https:\/\/example\.invalid\/docx\/doxcnsynthdoc/);
  assert.equal(reminderContent.includes('Synthetic explanation.'), false);
  assert.equal(reminderContent.includes(`X AI 日报 ${f.date}`), false);

  assert.deepEqual(f.ledgerFiles(), ['.attempt.json', '.plan.json', '.readback.json', '.receipt.json']);
  assert.equal(JSON.parse(fs.readFileSync(f.prefix + '.receipt.json', 'utf8')).target.deliveryMode, 'doc-only');
  assert.equal(fs.readFileSync(history(f), 'utf8').trim().split('\n').length, 1);
  assert.ok(fs.existsSync(path.join(f.home, 'daily-doc-state.json')));

  const again = f.local(['publish', '--publication', f.publication]);
  assert.equal(again.json.status, 'already_accepted');
  assert.equal(f.local(['start-run']).json.status, 'already_accepted');
  const reconciled = f.local(['reconcile', '--date', f.date]);
  assert.equal(reconciled.status, 0, reconciled.stderr);
  assert.equal(reconciled.json.status, 'sent_and_verified');
  assert.equal(reconciled.json.deliveryMode, 'doc-only');
  assert.equal(f.sends().length, 1);
});

test('deliveryMode doc-only records uncertain attempt on failure, rejects invalid deliveryMode, and blocks same-day reminder', t => {
  const fFail = macHome(t, { deliveryMode: 'doc-only' });
  fFail.stubWith({ send: 'fail' });
  const rFail = fFail.local(['publish', '--publication', fFail.publication]);
  assert.notEqual(rFail.status, 0);
  assert.match(rFail.stderr, /Delivery outcome uncertain; attempt retained/);
  assert.deepEqual(fFail.ledgerFiles(), ['.attempt.json', '.plan.json', '.uncertain.json']);
  assert.equal(fs.existsSync(history(fFail)), false);
  fFail.stubWith({});
  assert.match(fFail.local(['publish', '--publication', fFail.publication]).stderr, /Prior delivery attempt\/receipt exists/);
  assert.equal(fFail.local(['reconcile', '--date', fFail.date]).json.status, 'attempt_requires_reconciliation');

  const fBad = macHome(t, { deliveryMode: 'bogus-mode' });
  assert.match(fBad.local(['doctor']).stderr, /Invalid Mac deployment configuration/);

  const fDup = macHome(t, { deliveryMode: 'doc-only' });
  fDup.stubWith({ history: [{ message_id: 'om_existingreminder', chat_id: chatId, sender: { id: profile }, content: `Gos X Daily 已更新 · ${fDup.date}` }] });
  const rDup = fDup.local(['publish', '--publication', fDup.publication]);
  assert.equal(rDup.status, 0, rDup.stderr);
  assert.deepEqual(rDup.json, { status: 'already_present_requires_reconciliation', messageIds: ['om_existingreminder'], date: fDup.date });
  assert.deepEqual(fDup.ledgerFiles(), []);
  assert.equal(fDup.sends().length, 0);
});
