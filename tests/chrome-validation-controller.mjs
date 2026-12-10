// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
// Installed Chrome smoke test for the controller, using a disposable profile and a data URL.
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {packageTreeDigest, serveChrome} from './live-guard/chrome-controller.mjs';
import {createGuard, validatePolicy} from './live-guard/core.mjs';
import {enforce, openSession} from './live-guard/session.mjs';

const root = await mkdtemp(join(tmpdir(), 'hb-chrome-controller-'));
const directory = join(root, 'control'), downloads = join(root, 'downloads'), extension = join(root, 'extension');
await mkdir(extension);
await writeFile(join(extension, 'manifest.json'), JSON.stringify({
  manifest_version: 3, name: 'Validation controller fixture', version: '1.0',
  permissions: ['downloads', 'storage'], background: {service_worker: 'worker.js'},
}));
const manager = join(extension, 'downloads.html');
await writeFile(manager, '<!doctype html><title>Fixture</title>');
await writeFile(join(extension, 'worker.js'),
  'chrome.runtime.onMessage.addListener((m,s,reply)=>{if(m.op==="state")reply({ok:true,result:{counts:{},paused:true}});});');
const stop = new AbortController();
let session, server;
let next = 0;
const response = async id => {
  for (let step = 0; step < 160; step++) {
    try { return JSON.parse(await readFile(join(directory, 'out-' + id + '.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await pause(100);
  }
  throw Error('Controller response missing for ' + id);
};
const command = async (body, expected = true) => {
  const id = String(++next).padStart(3, '0');
  await writeFile(join(directory, 'command.tmp'), JSON.stringify(body));
  await rename(join(directory, 'command.tmp'), join(directory, 'in-' + id + '.json'));
  const reply = await response(id);
  assert.equal(reply.ok, expected, JSON.stringify(reply));
  return {id, reply};
};
try {
  session = await openSession({browser: 'chrome', profile: join(root, 'profile'), downloads, extension});
  const retained = await session.openPage('data:text/html,<title>retained provider tab</title>');
  await session.pageEval(retained.session, 'document.body.dataset.marker = "same-tab"');
  const fixture = async ({session: active, signal}, allowDownload) => {
    const validated = validatePolicy({maxStarts: Number(allowDownload), maxDistinctFiles: Number(allowDownload),
      maxTotalBytes: allowDownload ? 100 : 0, maxFileBytes: allowDownload ? 100 : 0, maxElapsedMs: 15000,
      maxConcurrent: Number(allowDownload), maxRetriesPerFile: 0, maxRequestsPerMinute: 10, stallMs: 5000,
      files: allowDownload ? [{name: 'fixture.txt'}] : [], destinations: [downloads], providerHosts: ['127.0.0.1']});
    assert(validated.ok);
    let launched = false;
    const result = await enforce(active, createGuard(validated.policy), {destinations: [downloads], revoke: false, signal,
      until: async ({stopped, list}) => {
        if (stopped) return true;
        if (allowDownload && !launched) {
          launched = true;
          await active.observerEval('chrome.downloads.download({url:"data:text/plain,fixture",filename:"fixture.txt",saveAs:false})');
        }
        return launched && list?.some(item => item.state === 'complete');
      }});
    if (allowDownload) {
      assert.equal(result.starts, 1);
      assert.equal(await readFile(join(downloads, 'fixture.txt'), 'utf8'), 'fixture');
      assert.deepEqual(result.violations, []);
    } else {
      assert.equal(result.starts, 0);
      assert.deepEqual(result.violations.map(v => v.code), ['emergency-stop']);
    }
    return {starts: result.starts};
  };
  server = serveChrome({session, extension, directory, signal: stop.signal,
    cases: {transfer: context => fixture(context, true), hold: context => fixture(context, false)}});
  await mkdir(directory, {recursive: true});
  const before = (await command({op: 'status'})).reply;
  assert(before.disarmed && before.nativeCount === 0);
  await command({op: 'run', case: 'transfer'}, false);
  await command({op: 'arm', case: 'hold'});
  const hold = await command({op: 'run', case: 'hold'});
  assert.equal((await command({op: 'status'})).reply.running, 'hold');
  assert((await command({op: 'disarm'})).reply.disarmed);
  assert.deepEqual(await response(hold.id + '-result'), {ok: true, result: {starts: 0}});
  await command({op: 'arm', case: 'transfer'});
  assert.equal((await command({op: 'status'})).reply.nativeCount, 0);
  const transfer = await command({op: 'run', case: 'transfer'});
  assert.deepEqual(await response(transfer.id + '-result'), {ok: true, result: {starts: 1}});
  await writeFile(join(directory, 'in-' + transfer.id + '.json'), JSON.stringify({op: 'disarm'}));
  assert.equal((await command({op: 'status'})).reply.nativeCount, 1);
  assert.equal((await response(transfer.id)).running, 'transfer');
  await command({op: 'run', case: 'transfer'}, false);
  const restarted = (await command({op: 'restart-worker'})).reply;
  assert(restarted.restarts > before.restarts);
  assert.equal(restarted.nativeCount, 1);
  await command({op: 'reload-extension', digest: '0'.repeat(64)}, false);
  await writeFile(manager, '<!doctype html><title>Reloaded fixture</title>');
  const after = (await command({op: 'reload-extension', digest: await packageTreeDigest(extension)})).reply;
  assert.equal(after.chromePid, before.chromePid);
  assert.equal(after.extensionId, before.extensionId);
  assert.equal(after.nativeCount, 1);
  assert(after.disarmed && after.activeTransfers === 0);
  assert.equal(await session.observerEval('document.title'), 'Reloaded fixture');
  assert.equal(await session.pageEval(retained.session, 'document.body.dataset.marker'), 'same-tab');
  console.log('PASS one Chrome process handles multiple guarded cases, disarm, worker restart and extension reload.');
} finally {
  stop.abort();
  try { await server; }
  finally {
    await session?.close();
    await rm(root, {recursive: true, force: true, maxRetries: 8, retryDelay: 250});
  }
}
