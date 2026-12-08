import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { prepareDelivery, sendDelivery, readPublicationFile } from '../../digest.mjs';
import { recordPublishedUrls, inspectDeliveryLedger, recordDeliveryAttempt, recordDeliveryReceipt, recordDeliveryUncertain } from '../../delivery-ledger.mjs';

import { deploymentHome, sourceRepo } from './paths.mjs';
import { expectedReadback, nativeSenderArgs, normalizedReadback } from './transport.mjs';
import { effectiveSources } from '../../source-config.mjs';
import { loadTasteConfig, saveBacklogPool } from '../../curation.mjs';
import { acquireLeaseLock } from '../../telemetry.mjs';
import { backfillDailyDoc, defaultDailyDocStateFile, syncDailyDoc } from './daily-doc.mjs';
import { collectMacRun, parseCollectFlags } from './mac-collect.mjs';
const base = deploymentHome();
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => {
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value, null, 2)+'\n'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
};
const validDate = date => /^\d{4}-\d{2}-\d{2}$/.test(date ?? '') && new Date(date).toISOString().slice(0,10) === date;
const keyFor = date => `xdaily-gos-daily-${date}`;
const prefixFor = (config, date) => path.join(config.ledgerDir, hash(keyFor(date)));

export function loadLocalConfig() {
  const config = read(path.join(base, 'mac.local.json'));
  if (config.schemaVersion !== 1 || config.namespace !== 'gos-daily' || config.reviewMode !== 'self' ||
      (config.deliveryMode !== undefined && !['im-post', 'doc-only'].includes(config.deliveryMode)) ||
      !path.isAbsolute(config.ledgerDir) || !path.isAbsolute(config.runsDir) ||
      !/^cli_[a-f0-9]+$/.test(config.profile) || !/^ou_[a-f0-9]{32}$/.test(config.userId) ||
      !/^oc_[a-f0-9]{32}$/.test(config.chatId)) throw new Error('Invalid Mac deployment configuration');
  if (Object.keys(process.env).some(name => /^(LARK|FEISHU|XDG)_/.test(name) || name === 'NODE_OPTIONS')) {
    throw new Error('Unexpected credential/configuration environment override');
  }
  for (const pin of [config.cli, config.node]) {
    if (fs.realpathSync(pin.path) !== pin.path || hash(fs.readFileSync(pin.path)) !== pin.sha256) throw new Error('Pinned dependency changed');
  }
  if (fs.realpathSync(process.execPath) !== config.node.path) throw new Error('Use the provisioned Node executable');
  return config;
}
export function cli(config, args, timeout = 55000) {
  const result = spawnSync(config.cli.path, ['--profile', config.profile, ...args], {
    encoding: 'utf8', shell: false, timeout, killSignal: 'SIGKILL', maxBuffer: 8*1024*1024,
  });
  if (result.error || result.signal || result.status !== 0) throw new Error(`Lark operation failed: ${args.slice(0,2).join(' ')} (${result.error?.code ?? result.status})`);
  let parsed;
  try { parsed = JSON.parse(result.stdout); } catch { throw new Error('Lark returned invalid JSON'); }
  return parsed;
}
export function verifyIdentity(config, timeout) {
  const state = cli(config, ['auth', 'status'], timeout);
  // Newer lark-cli releases report the signed-in user under identities.user instead of the top level.
  const userOpenId = state.userOpenId ?? state.identities?.user?.openId;
  if (state.appId !== config.profile || state.brand !== 'feishu' || userOpenId !== config.userId ||
      state.identities?.bot?.available !== true || state.identities?.bot?.status !== 'ready') throw new Error('Provisioned bot/recipient identity mismatch');
  return { appId: state.appId, bot: 'ready' };
}
function authority(config, date) {
  const a = read(path.join(base, 'mac-authority.json'));
  if (a.owner !== 'mac' || a.remoteScheduleDisabled !== true || !a.evidence ||
      !validDate(a.notBeforeDate) || date < a.notBeforeDate || a.ledgerDir !== config.ledgerDir) {
    throw new Error('Mac cutover incomplete: establish retired remote schedule and sole Mac ownership once');
  }
  return a;
}
const alertStages = new Map([
  ['collection', '信源采集'], ['draft', '初稿生成'], ['finalize', '终稿或审校'],
  ['publish', '投递或回读'],
]);
const todayInShanghai = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());

function sendFailureAlert(config, date, stage) {
  const label = alertStages.get(stage);
  if (!label || date !== todayInShanghai()) throw new Error('Alert requires today’s date and a recognized failure stage');
  authority(config, date);
  const key = keyFor(date) + '-failure-alert';
  const prefix = path.join(config.ledgerDir, hash(key));
  if (fs.existsSync(prefix + '.receipt.json')) {
    return { status: 'alert_already_accepted', date, messageId: read(prefix + '.receipt.json').messageId };
  }
  if (fs.existsSync(prefix + '.attempt.json')) return { status: 'alert_attempt_requires_reconciliation', date };
  verifyIdentity(config);
  const text = `X Daily 运行告警 · ${date}\n「${label}」阶段中断，需要检查 Mac 本地运行记录和投递状态。`;
  const target = { deploymentId: config.namespace, chatId: config.chatId, kind: 'failure-alert' };
  const attempt = recordDeliveryAttempt(config.ledgerDir, { date, idempotencyKey: key, planSha256: hash(text), target });
  try {
    const response = cli(config, ['im', '+messages-send', '--as', 'bot', '--chat-id', config.chatId,
      '--text', text, '--idempotency-key', key]);
    const messageId = response.data?.message_id;
    if (response.ok !== true || !/^om_[a-z0-9]+$/.test(messageId ?? '')) throw new Error('Alert API acceptance unconfirmed');
    recordDeliveryReceipt(attempt, { messageId });
    return { status: 'alert_accepted', date, messageId };
  } catch {
    try { recordDeliveryUncertain(attempt, 'failure_alert_outcome_unconfirmed'); } catch { /* Attempt already blocks another send. */ }
    throw new Error('Feishu failure alert outcome uncertain; reconcile before sending again');
  }
}
function receipt(config, date) {
  const prefix = prefixFor(config, date);
  return fs.existsSync(prefix+'.receipt.json') ? read(prefix+'.receipt.json') : null;
}
function sameDayMessages(config, date) {
  const next = new Date(Date.parse(date)+86400000).toISOString().slice(0,10);
  const messages = [];
  let token;
  const seen = new Set();
  do {
    const args = ['im', '+chat-messages-list', '--as', 'bot', '--chat-id', config.chatId,
      '--start', date+'T00:00:00+08:00', '--end', next+'T00:00:00+08:00', '--page-size', '50', '--sort', 'desc'];
    if (token) args.push('--page-token', token);
    const response = cli(config, args);
    if (response.ok !== true || !Array.isArray(response.data?.messages)) throw new Error('Could not verify current recipient history');
    messages.push(...response.data.messages);
    token = response.data.has_more ? response.data.page_token : null;
    if (response.data.has_more && (!token || seen.has(token) || seen.size >= 20)) throw new Error('Chat history pagination incomplete');
    seen.add(token);
  } while (token);
  return messages;
}
function recordBacklogPublished(plan, date, messageId) {
  const runDir = plan.publication?.rootDir;
  if (runDir && date === todayInShanghai() && fs.existsSync(path.join(runDir, 'daily-result.json')) &&
      !fs.existsSync(path.join(runDir, 'backlog-published.json'))) {
    const stateDir = path.join(base, 'v2', 'state');
    const lock = acquireLeaseLock(path.join(stateDir, 'run-daily.lock'), { stage: 'record_publication' });
    try {
      const state = read(path.join(runDir, 'prepare-state.json'));
      saveBacklogPool(stateDir, {
        reportDate: date, topics: state.topics.map(topic => ({ ...topic, _storeDir: path.join(runDir, 'store') })),
        citedUrls: plan.publishedUrls, deferredTopicIds: new Map(state.deferredEntries ?? []), taste: loadTasteConfig(),
      });
      write(path.join(runDir, 'backlog-published.json'), { messageId, date });
    } finally { lock.release(); }
  }
}
function readBack(config, date, accepted, plan, prefix = prefixFor(config,date)) {
  const response = cli(config, ['im', '+messages-mget', '--as', 'bot', '--message-ids', accepted.messageId]);
  if (response.ok !== true) throw new Error('Accepted message could not be read back');
  const messages = response.data?.messages;
  const message = Array.isArray(messages) ? messages.find(item => item.message_id === accepted.messageId) : null;
  if (!message || message.chat_id !== config.chatId || message.deleted || message.sender?.id !== config.profile) {
    throw new Error('Readback message identity or recipient mismatch');
  }
  if (typeof message.content !== 'string' || normalizedReadback(message.content) !== normalizedReadback(expectedReadback(plan))) {
    throw new Error('Readback visible text differs from the bound report');
  }
  const body = JSON.stringify(response.data).replaceAll('https://www.', 'https://');
  const urls = plan.publishedUrls;
  if (!body.includes(accepted.messageId) || !body.includes(config.chatId) || !body.includes(`X AI 日报 ${date}`) ||
      urls.some(url => !body.includes(url))) throw new Error('Readback does not match the report ID, chat, title and complete source links');
  const result = { status:'sent_and_verified', date, messageId:accepted.messageId, chatId:config.chatId,
    renderedSha256:hash(plan.args[7]), readbackVerified:true, exactVisibleText:true, layoutVerified:false,
    ...(plan.transport ? {transportSha256:plan.transport.sha256} : {}),
    messageUrl:message.message_app_link, verifiedAt:new Date().toISOString(), verifiedSourceLinks:urls.length };
  const file=prefix+'.readback.json';
  if (!fs.existsSync(file)) write(file, { ...result, response });
  recordBacklogPublished(plan, date, accepted.messageId);
  return result;
}
function readBackDocReminder(config, date, accepted, plan, docUrl, prefix = prefixFor(config, date)) {
  const response = cli(config, ['im', '+messages-mget', '--as', 'bot', '--message-ids', accepted.messageId]);
  if (response.ok !== true) throw new Error('Accepted doc reminder could not be read back');
  const messages = response.data?.messages;
  const message = Array.isArray(messages) ? messages.find(item => item.message_id === accepted.messageId) : null;
  if (!message || message.chat_id !== config.chatId || message.deleted || message.sender?.id !== config.profile) {
    throw new Error('Readback doc reminder identity or recipient mismatch');
  }
  if (typeof message.content !== 'string' || !message.content.includes(`Gos X Daily 已更新 · ${date}`)) {
    throw new Error('Readback doc reminder text differs from the bound notice');
  }
  if (docUrl && !JSON.stringify(response.data).includes(docUrl)) {
    throw new Error('Readback doc reminder does not include the living doc URL');
  }
  const result = {
    status: 'sent_and_verified', deliveryMode: 'doc-only', date, messageId: accepted.messageId, chatId: config.chatId,
    renderedSha256: hash(plan.args[7]), readbackVerified: true, exactVisibleText: true, layoutVerified: false,
    ...(docUrl ? { docUrl } : {}),
    messageUrl: message.message_app_link, verifiedAt: new Date().toISOString(), verifiedSourceLinks: plan.publishedUrls.length,
  };
  const file = prefix + '.readback.json';
  if (!fs.existsSync(file)) write(file, { ...result, response });
  recordBacklogPublished(plan, date, accepted.messageId);
  return result;
}
function publicationAt(file, config) {
  const absolute = path.resolve(file);
  const p = read(absolute);
  p.rootDir=path.resolve(path.dirname(absolute),p.rootDir);
  p.ledgerDir=path.resolve(path.dirname(absolute),p.ledgerDir);
  if (p.ledgerDir !== config.ledgerDir || p.snapshotInputs?.reviewMode !== 'self' || p.snapshotInputs?.renderStyle !== 'concise') {
    throw new Error('Publication must use this Mac ledger, explicit self-review and concise render');
  }
  return p;
}

function targetFor(config) {
  return {enabled:true,deploymentId:config.namespace,userId:config.userId,reviewMode:config.reviewMode,
    transport:'feishu-post-v1',executable:path.join(sourceRepo,'deployment/mac/mac-sender.mjs')};
}

function finishRevision(config, date, accepted, plan, prefix) {
  try {
    const history = path.join(config.ledgerDir,'published-urls.jsonl');
    if (!fs.existsSync(history) || !fs.readFileSync(history,'utf8').split('\n').filter(Boolean)
      .some(line => JSON.parse(line).idempotencyKey === plan.args[9])) {
      recordPublishedUrls(config.ledgerDir, {date,idempotencyKey:plan.args[9],urls:plan.publishedUrls});
    }
    return {...readBack(config,date,accepted,plan,prefix),revisionOf:plan.target.revisionOf};
  } catch(error) {
    return {status:'accepted_readback_pending',date,messageId:accepted.messageId,
      readbackError:error.message,next:'reconcile-revision only; do not resend'};
  }
}

function revise(config, date, originalId, publication) {
  authority(config,date);
  const original = receipt(config,date);
  if (!original || original.messageId !== originalId) throw new Error('Revision must reference the canonical accepted receipt');
  const key = keyFor(date)+'-revision';
  const prefix = path.join(config.ledgerDir,hash(key));
  if (fs.existsSync(prefix+'.receipt.json')) {
    verifyIdentity(config);
    return finishRevision(config,date,read(prefix+'.receipt.json'),read(prefix+'.plan.json'),prefix);
  }
  inspectDeliveryLedger(config.ledgerDir,{date,idempotencyKey:key});
  if (!publication) return {status:'no_revision_attempt',date};
  const today = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai'}).format(new Date());
  if (date !== today) throw new Error('This command permits only an explicit same-day revision');
  verifyIdentity(config);
  const originalPlan = read(prefixFor(config,date)+'.plan.json');
  readBack(config,date,original,originalPlan);
  const messages = sameDayMessages(config,date);
  if (messages.some(m => m.message_id !== originalId && !m.deleted && m.sender?.id === config.profile &&
    String(m.content).includes(`X AI 日报 ${date}`))) throw new Error('A second report already exists in the recipient chat; reconcile before revising');
  const {markdown,sources,p} = publication;
  const plan = prepareDelivery(markdown,sources,targetFor(config),p,{revisionOf:originalId});
  if (plan.args[9] !== key) throw new Error('Revision date/key mismatch');
  const nativeArgs = nativeSenderArgs(plan);
  const replyArgs = ['im','+messages-reply','--as','bot','--message-id',originalId,...nativeArgs.slice(6)];
  const planFile = prefix+'.plan.json';
  if (fs.existsSync(planFile)) {
    if (JSON.stringify(read(planFile)) !== JSON.stringify(plan)) throw new Error('Existing revision plan differs');
  } else write(planFile,plan);
  const attempt = recordDeliveryAttempt(config.ledgerDir,{date,idempotencyKey:key,planSha256:plan.planSha256,target:plan.target});
  let accepted;
  try {
    const sent = cli(config,replyArgs);
    if (sent.ok !== true || !/^om_[a-z0-9]+$/.test(sent.data?.message_id ?? '') || sent.data.message_id === originalId) {
      throw new Error('Revision API acceptance unconfirmed');
    }
    accepted = recordDeliveryReceipt(attempt,{messageId:sent.data.message_id});
  } catch(error) {
    try { recordDeliveryUncertain(attempt,'revision_send_or_receipt_outcome_unconfirmed'); } catch { /* Durable attempt blocks retries. */ }
    throw new Error('Revision outcome uncertain; preserve the attempt and reconcile against recipient history.',{cause:error});
  }
  return finishRevision(config,date,accepted,plan,prefix);
}

function validatedRunDir(config, runDir) {
  const errMsg = 'Collector requires an existing frozen run directly inside the configured runs directory';
  if (!fs.existsSync(config.runsDir) || !fs.existsSync(runDir)) {
    throw new Error(errMsg);
  }
  const runsRoot = fs.realpathSync(config.runsDir);
  const realRun = fs.realpathSync(runDir);
  if (path.dirname(realRun) !== runsRoot || !fs.existsSync(path.join(realRun, 'run.json')) || !fs.existsSync(path.join(realRun, 'runtime.json'))) {
    throw new Error(errMsg);
  }
  return realRun;
}

async function runWithStageAlert(config, stageRef, fn) {
  try {
    return await fn();
  } catch (error) {
    let alert;
    try { alert = sendFailureAlert(config, todayInShanghai(), stageRef.current); }
    catch (alertError) { alert = { status: 'alert_failed', error: alertError.message }; }
    throw new Error(error.message + '\n' + JSON.stringify({ alert }));
  }
}

export async function main(args) {
  const config=loadLocalConfig();
  const command=args[0];
  const value=flag=>args[args.indexOf(flag)+1];
  if (command === 'collect') {
    const opts = parseCollectFlags(args.slice(1), { requireRun: true });
    const realRun = validatedRunDir(config, opts.runDir);
    const deploymentPath = path.join(base, 'deployment.local.json');
    const deployment = fs.existsSync(deploymentPath) ? read(deploymentPath) : null;
    const apiKeyFile = opts.apiKeyFile ?? deployment?.model?.apiDraft?.keyFile ?? null;
    return runWithStageAlert(config, { current: 'collection' }, () => collectMacRun({ ...opts, apiKeyFile, runDir: realRun }));
  }
  if (command === 'auto') {
    const opts = parseCollectFlags(args.slice(1), { requireRun: false });
    if (opts.runDir) throw new Error('local auto creates or reconciles today’s run; use local collect --run RUN for an existing run');
    const date = todayInShanghai();
    const current = await main(['status', '--date', date]);
    if (current.status === 'already_accepted') return main(['reconcile', '--date', date]);
    if (current.status === 'attempt_requires_reconciliation') {
      throw new Error(`Delivery attempt for ${date} requires reconciliation before running auto`);
    }
    await main(['doctor']);
    const created = await main(['start-run']);
    if (created.status === 'already_accepted') return main(['reconcile', '--date', date]);
    const collectArgs = [
      'collect', '--run', created.run, '--backend', opts.backend, '--browser', opts.browserApp,
      '--codex-bin', opts.codexBin, '--cua-model', opts.cuaModel, '--cdp-endpoint', opts.cdpEndpoint,
    ];
    if (!opts.enableCua) collectArgs.push('--no-cua');
    if (opts.apiKeyFile) collectArgs.push('--api-key-file', opts.apiKeyFile);
    if (!opts.includeGmailLeads) collectArgs.push('--no-gmail');
    const collection = await main(collectArgs);
    const delivery = await main(['deliver', '--run', created.run]);
    return { ...delivery, run: created.run, collection };
  }
  if (command === 'daily' || command === 'deliver') {
    if (args.length !== 3 || args[1] !== '--run') throw new Error('Use local daily|deliver --run RUN');
    const { runProductionDaily } = await import('./daily.mjs');
    const deployment = read(path.join(base, 'deployment.local.json'));
    const stageRef = { current: 'draft' };
    return runWithStageAlert(config, stageRef, async () => {
      const completed = await runProductionDaily({ runDir: args[2], runsDir: config.runsDir,
        dataDir: path.join(base, 'v2'), ledgerDir: config.ledgerDir,
        keyFile: deployment.model?.apiDraft?.keyFile, screenModel: deployment.model?.apiDraft?.models?.screen,
        composeModel: deployment.model?.apiDraft?.models?.compose,
        reviewModel: deployment.model?.apiDraft?.models?.review, modelsFile: deployment.model?.modelsFile });
      if (command === 'daily') return completed;
      stageRef.current = 'publish';
      const delivered = await main(['publish', '--publication', completed.publication]);
      if (['already_accepted', 'accepted_readback_pending', 'already_present_requires_reconciliation'].includes(delivered.status)) {
        const publication = read(completed.publication);
        const date = read(path.join(args[2], publication.snapshotInputs.sourcesPath)).date;
        return main(['reconcile', '--date', date]);
      }
      return delivered;
    });
  }
  if (command === 'draft' || command === 'finalize') {
    throw new Error('The separate Mac generation workflow is retired. Use local daily --run RUN, which runs run-daily.mjs and reviews its exact output.');
  }
  if (command === 'alert') {
    if (args.length !== 5 || args[1] !== '--date' || args[3] !== '--stage') {
      throw new Error('Use local alert --date YYYY-MM-DD --stage collection|draft|finalize|publish');
    }
    return sendFailureAlert(config, args[2], args[4]);
  }
  if (command === 'doctor') {
    fs.accessSync(path.join(sourceRepo,'deployment/mac/mac-sender.mjs'), fs.constants.X_OK);
    const identity=verifyIdentity(config);
    const latest=cli(config,['im','+chat-messages-list','--as','bot','--chat-id',config.chatId,'--page-size','1']);
    if (latest.ok !== true) throw new Error('Configured recipient is unavailable');
    const a=read(path.join(base,'mac-authority.json'));
    return {status:'dependencies_verified',node:process.version,cli:config.cli.version,identity,
      authority:a.owner,remoteScheduleDisabled:a.remoteScheduleDisabled,ledgerDir:config.ledgerDir,
      readyForProduction:a.owner==='mac' && a.remoteScheduleDisabled===true};
  }
  if (command === 'start-run') {
    const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai'}).format(new Date());
    authority(config,today);
    const prior=receipt(config,today);
    const revisionOf = args[1] === '--revision-of' && args.length === 3 ? args[2] : null;
    if (args.length !== 1 && !revisionOf) throw new Error('Use start-run [--revision-of CANONICAL_MESSAGE_ID]');
    if (revisionOf && (!prior || prior.messageId !== revisionOf)) throw new Error('Revision must reference the accepted original report');
    if(prior && !revisionOf) return {status:'already_accepted',messageId:prior.messageId,date:today};
    inspectDeliveryLedger(config.ledgerDir, {date:today, idempotencyKey:keyFor(today) + (revisionOf ? '-revision' : '')});
    fs.mkdirSync(config.runsDir,{recursive:true,mode:0o700});
    const run=fs.mkdtempSync(path.join(config.runsDir,today+'-'));
    write(path.join(run,'sources.frozen.json'), effectiveSources(
      read(path.join(sourceRepo,'config/sources.json')), read(path.join(base,'sources.local.json'))));
    write(path.join(run,'source-roster.json'), {
      frozenAt:new Date().toISOString(), configuredSources:'sources.frozen.json',
      required:['X Following selected and usable', 'Karpathy genuine latest-post check'],
      supplemental:['Following Latest time slices when useful','Gmail technical newsletters','Gmail exact sender news@alphasignal.ai','Substack Recent subscriptions','configured Xiaohongshu profiles','configured official blogs','original materials behind relevant leads'],
    });
    write(path.join(run,'run.json'),{date:today,startedAt:new Date().toISOString(),lookbackHours:48,sourceRoster:'sources.frozen.json',
      ...(revisionOf ? {revisionOf} : {})});
    write(path.join(run,'runtime.json'),{...read(path.join(base,'runtime.local.json')),sourcesFile:path.join(run,'sources.frozen.json')});
    return {status:'run_created',run,ledgerDir:config.ledgerDir};
  }
  if(command === 'status' || command === 'reconcile') {
    const date=value('--date');
    if(!validDate(date)) throw new Error('A valid --date is required');
    const accepted=receipt(config,date);
    const prefix=prefixFor(config,date);
    if(!accepted) return {status:fs.existsSync(prefix+'.attempt.json')?'attempt_requires_reconciliation':'no_local_attempt',date};
    if(command==='status') return {status:'already_accepted',date,messageId:accepted.messageId};
    verifyIdentity(config);
    const plan=read(prefix+'.plan.json');
    let result;
    if (accepted.target?.deliveryMode === 'doc-only') {
      const docStateFile = defaultDailyDocStateFile(base);
      const docUrl = fs.existsSync(docStateFile) ? read(docStateFile)?.docUrl : undefined;
      result = readBackDocReminder(config, date, accepted, plan, docUrl);
    } else {
      result = readBack(config, date, accepted, plan);
    }
    // Reconciliation may repair a history write that failed after API acceptance.
    const history=path.join(config.ledgerDir,'published-urls.jsonl');
    if(!fs.existsSync(history) || !fs.readFileSync(history,'utf8').split('\n').filter(Boolean).some(line=>JSON.parse(line).idempotencyKey===keyFor(date))) {
      recordPublishedUrls(config.ledgerDir,{date,idempotencyKey:keyFor(date),urls:plan.publishedUrls});
    }
    return result;
  }
  if (command === 'reconcile-revision') {
    const date = value('--date');
    if (!validDate(date)) throw new Error('A valid --date is required');
    return revise(config,date,receipt(config,date)?.messageId);
  }
  if (command === 'publish-revision') {
    if (!args.includes('--publication') || !args.includes('--reply-to')) throw new Error('Supply --publication and explicit --reply-to for an authorized revision');
    const p = publicationAt(value('--publication'),config);
    const sources = JSON.parse(readPublicationFile(p.rootDir,p.snapshotInputs.sourcesPath));
    const markdown = readPublicationFile(p.rootDir,p.snapshotInputs.digestPath);
    return revise(config,sources.date,value('--reply-to'),{p,sources,markdown});
  }
  if (command === 'sync-doc') {
    const date = value('--date');
    if (!validDate(date)) throw new Error('A valid --date is required');
    return syncDailyDoc({ config, date, ledgerDir: config.ledgerDir, stateFile: defaultDailyDocStateFile(base) });
  }
  if (command === 'backfill-doc') {
    const days = args.includes('--days') ? Number.parseInt(value('--days'), 10) : 30;
    return backfillDailyDoc({ config, ledgerDir: config.ledgerDir, stateFile: defaultDailyDocStateFile(base), days, overwrite: args.includes('--overwrite') });
  }
  if(command !== 'publish' || !args.includes('--publication')) throw new Error('Use doctor, start-run, collect, auto, daily, deliver, status --date, reconcile --date, sync-doc --date, backfill-doc or publish --publication');
  const p=publicationAt(value('--publication'),config);
  const sources=JSON.parse(readPublicationFile(p.rootDir,p.snapshotInputs.sourcesPath));
  const date=sources.date;
  authority(config,date);
  const prior=receipt(config,date);
  if(prior) return {status:'already_accepted',date,messageId:prior.messageId,next:'reconcile to read back, never resend'};
  if(p.snapshotInputs.transport !== 'feishu-post-v1') throw new Error('New publication requires reviewed native post transport');
  fs.accessSync(path.join(sourceRepo,'deployment/mac/mac-sender.mjs'), fs.constants.X_OK);
  verifyIdentity(config);
  const deliveryMode = config.deliveryMode ?? 'im-post';
  const existing = sameDayMessages(config, date).filter(m => {
    const text = String(m.content);
    return text.includes(`X AI 日报 ${date}`) || (deliveryMode === 'doc-only' && text.includes(`Gos X Daily 已更新 · ${date}`));
  });
  if(existing.length) return {status:'already_present_requires_reconciliation',messageIds:existing.map(m=>m.message_id),date};
  const target=targetFor(config);
  const markdown=readPublicationFile(p.rootDir,p.snapshotInputs.digestPath);
  const plan=prepareDelivery(markdown,sources,target,p);
  const planFile=prefixFor(config,date)+'.plan.json';
  if(fs.existsSync(planFile)) {
    if(JSON.stringify(read(planFile))!==JSON.stringify(plan)) throw new Error('Existing reserved plan differs; reconcile before changing it');
  } else write(planFile,plan);
  if (deliveryMode === 'doc-only') {
    const attempt = recordDeliveryAttempt(config.ledgerDir, {
      date, idempotencyKey: keyFor(date), planSha256: plan.planSha256, target: { ...plan.target, deliveryMode: 'doc-only' },
    });
    let docSync;
    let accepted;
    try {
      docSync = syncDailyDoc({
        config, date, markdown: plan.args[7], ledgerDir: config.ledgerDir,
        stateFile: defaultDailyDocStateFile(base), notify: true, createTask: true,
      });
      const messageId = docSync?.notification?.messageId;
      if (!/^om_[a-z0-9]+$/.test(messageId ?? '')) throw new Error('Doc reminder message ID unconfirmed');
      accepted = recordDeliveryReceipt(attempt, { messageId });
    } catch (error) {
      try { recordDeliveryUncertain(attempt, 'doc_only_delivery_outcome_unconfirmed'); } catch { /* Attempt already blocks retries. */ }
      throw new Error('Delivery outcome uncertain; attempt retained and blocks automatic retry until reconciled.', { cause: error });
    }
    let publishedUrlsRecorded = false;
    let publishedUrlsWarning;
    try {
      recordPublishedUrls(config.ledgerDir, { date, idempotencyKey: keyFor(date), urls: plan.publishedUrls });
      publishedUrlsRecorded = true;
    } catch (err) {
      publishedUrlsWarning = err.message;
    }
    try {
      const readback = readBackDocReminder(config, date, accepted, plan, docSync.docUrl);
      return { ...readback, publishedUrlsRecorded, ...(publishedUrlsWarning ? { publishedUrlsWarning } : {}), docSync };
    } catch (error) {
      return {
        status: 'accepted_readback_pending', date, messageId: accepted.messageId,
        publishedUrlsRecorded, ...(publishedUrlsWarning ? { publishedUrlsWarning } : {}),
        docSync, readbackError: error.message, next: 'reconcile only; do not resend',
      };
    }
  }
  // The portable sender's env shebang must select the same already-verified Node.
  const sent=sendDelivery(plan,{authorized:true,env:{...process.env,PATH:path.dirname(config.node.path)+path.delimiter+(process.env.PATH ?? ''),X_DAILY_ALLOW_SEND:'1'},target});
  try {
    const readback = readBack(config,date,{messageId:sent.messageId},plan);
    let docSync;
    if (fs.existsSync(defaultDailyDocStateFile(base))) {
      try { docSync = syncDailyDoc({ config, date, ledgerDir: config.ledgerDir, stateFile: defaultDailyDocStateFile(base) }); }
      catch (docError) { docSync = { status: 'doc_sync_failed', error: docError.message }; }
    }
    return { ...sent, ...readback, ...(docSync ? { docSync } : {}) };
  }
  catch(error) { return {...sent,status:'accepted_readback_pending',readbackError:error.message,next:'reconcile only; do not resend'}; }
}
