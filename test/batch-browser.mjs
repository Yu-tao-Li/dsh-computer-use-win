// Local, deterministic workloads measure tool calls and response bytes, not
// model tokens or success rates on OSWorld/real music services.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpTestClient } from './mcp-test-client.mjs';

const page = `<!doctype html><meta charset="utf-8"><title>Batch fixture</title>
<label>Name <input id="name"></label><label>City <input id="city"></label><label>Note <textarea id="note"></textarea></label>
<label><input type="checkbox" id="agree">Agree</label><button onclick="document.querySelector('#out').textContent='FORM:'+document.querySelector('#name').value+':'+document.querySelector('#city').value+':'+document.querySelector('#note').value+':'+document.querySelector('#agree').checked">Submit fixture</button>
<label>Song <input id="song"></label><button onclick="document.querySelector('#out').textContent=document.querySelector('#song').value==='晴天'?'MUSIC:晴天:周杰伦':'MUSIC:empty'">Search song</button>
<button onclick="location.href='/destination'">Navigate</button><button onclick="alert('fixture dialog')">Dialog</button><button onclick="window.open('/destination')">Popup</button>
<button onclick="const a=document.createElement('a');a.href='/download/sample.csv';a.download='sample.csv';document.body.appendChild(a);a.click();a.remove();">Download CSV</button>
<button onclick="document.querySelector('#out').textContent='MUST_NOT_RUN'">Forbidden later step</button><p id="out">Ready</p>`;
const otherSite = http.createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end('<!doctype html><title>Off Origin</title><h1>OFF_ORIGIN_SECRET_SHOULD_NOT_COLLECT</h1>');
});
await new Promise(resolve => otherSite.listen(0, '127.0.0.1', resolve));
const otherPort = otherSite.address().port;
const spaInboxPage = `<!doctype html><meta charset="utf-8"><title>Coremail Collect Fixture</title>
<header><nav><span>MailHeaderA</span><span>MailHeaderB</span><span>MailHeaderC</span><span>MailHeaderD</span><span>MailHeaderE</span></nav></header>
<aside><ul>${Array.from({ length: 10 }, (_, i) => `<li><a href="#mail.read|mid=${i + 1}" id="m${i + 1}" onclick="openMail(${i + 1})">Email Subject ${i + 1} [SDEE_1108${i}]</a></li>`).join('')}
<li><a href="http://127.0.0.1:${otherPort}/off-origin" id="extLink">External Cross-Origin Link</a></li></ul>
<button type="button" id="delBtn">Delete</button></aside>
<main id="pane"><h2>Inbox Ready</h2><p>Select an email</p></main>
<footer><p>FooterLine1</p><p>FooterLine2</p><p>FooterLine3</p><p>FooterLine4</p><p>FooterLine5</p></footer>
<script>
function openMail(n){
  document.getElementById('pane').innerHTML = '<article><h2>Subject #' + n + '</h2><p>Sender: Journal Office ' + n + '</p><p>BODY_EMAIL_' + n + ': Decision summary for manuscript SDEE-11085' + n + ' confirmed.</p></article>';
}
</script>`;
const mpaListPage = `<!doctype html><meta charset="utf-8"><title>MPA List</title>
<h1>Articles List</h1>
<ul><li><a href="/mpa-item/1">Article Alpha</a></li><li><a href="/mpa-item/2">Article Beta</a></li></ul>`;
const iframeMailShell = `<!doctype html><meta charset="utf-8"><title>Coremail Iframe Chinese Fixture</title>
<header><nav><a href="#mail.list" id="backInbox" onclick="showList()">收件箱</a></nav></header>
<aside><ul>${Array.from({ length: 6 }, (_, i) => `<li><a href="#mail.read|mid=cn${i + 1}" id="cn${i + 1}" onclick="openCnMail(${i + 1})">中文论文校样通知 第${i + 1}封</a></li>`).join('')}</ul></aside>
<main id="mailHost"><h3 id="mailTitle">收件箱列表</h3><div id="frameBox"></div></main>
<script>
function showList(){
  document.getElementById('mailTitle').textContent = '收件箱列表';
  document.getElementById('frameBox').innerHTML = '<p>请选择邮件</p>';
}
function openCnMail(n){
  document.getElementById('mailTitle').textContent = '中文论文校样通知 第' + n + '封';
  document.getElementById('frameBox').innerHTML = '<iframe src="/iframe-mail/' + n + '" style="width:760px;height:360px;border:1px solid #ccc"></iframe>';
}
</script>`;
const site = http.createServer((request, response) => {
  if (request.url.startsWith('/download/sample.csv')) {
    response.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="sample.csv"' });
    response.end('k,v\nok,1\n');
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  if (request.url.startsWith('/spa-inbox')) { response.end(spaInboxPage); return; }
  if (request.url.startsWith('/iframe-inbox')) { response.end(iframeMailShell); return; }
  const ifrMatch = /^\/iframe-mail\/(\d+)/.exec(request.url);
  if (ifrMatch) {
    const n = ifrMatch[1];
    const longZh = `尊敬的作者，您的第${n}封地震工程与非线性动力学论文校样与出版核验记录已更新✅📧：` + '请核对图件坐标轴字号、公式编号、作者单位署名及致谢基金号并在四十八小时内反馈确认。'.repeat(14) + ` 截止标记_END_${n}_`;
    response.end(`<!doctype html><meta charset="utf-8"><body><pre>中文邮件正文_${n}：${longZh}</pre><div role="group" aria-label="grammarly-integration">{"mode":"full","isActive":true}</div></body>`);
    return;
  }
  if (request.url.startsWith('/mpa-list')) { response.end(mpaListPage); return; }
  if (request.url.startsWith('/mpa-item/1')) { response.end('<!doctype html><title>Alpha</title><main><h1>Article Alpha</h1><p>MPA_BODY_ALPHA_UNIQUE</p></main>'); return; }
  if (request.url.startsWith('/mpa-item/2')) { response.end('<!doctype html><title>Beta</title><main><h1>Article Beta</h1><p>MPA_BODY_BETA_UNIQUE</p></main>'); return; }
  response.end(request.url.startsWith('/destination') ? '<!doctype html><title>Destination</title><h1>Destination</h1>' : page);
});
await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-batch-browser-'));
await mkdir(path.join(root, 'local'));
const client = new McpTestClient(process.execPath, [fileURLToPath(new URL('../mcp/server.mjs', import.meta.url))], { env: { ...process.env, NODE_ENV: 'test', WCU_TEST_NO_TAKEOVER: '1', WCU_BROWSER_HEADLESS: '1', WCU_IMAGE_MODE: 'file', LOCALAPPDATA: path.join(root, 'local'), WCU_BROWSER_PROFILE: path.join(root, 'agent') } });
const call = (name, args = {}) => client.call('windows_computer_use_' + name, args);
const data = result => JSON.parse(result.content[0].text);
const good = result => { assert.equal(result.isError, undefined, JSON.stringify(result)); return data(result); };
const open = async () => good(await call('set_value', { elementId: 'new-tab', value: `http://127.0.0.1:${site.address().port}/` })).opened.id;
const find = async (tab, query, controlType) => good(await call('find', { browserTab: tab, query, ...(controlType ? { controlType } : {}), maxResults: 20 })).results;
const ref = async (tab, query, controlType) => { const rows = await find(tab, query, controlType); assert.ok(rows.length, query); return rows[0].id; };
const reports = [], stops = [];
try {
  await client.init();
  const definitions=new Map((await client.request('tools/list')).tools.map(tool=>[tool.name.replace('windows_computer_use_',''),tool.inputSchema]));
  for (const workload of ['form','music']) {
    for (const mode of ['single','batch']) {
      const tab = await open();
      let steps, expected;
      if (workload === 'form') {
        steps = [];
        for (const [label,value] of [['Name','Fixture'],['City','Taipei'],['Note','test']]) steps.push({ action: 'set_value', arguments: { elementId: await ref(tab,label,'Edit'), value } });
        steps.push({ action: 'set_value', arguments: { elementId: await ref(tab,'Agree','CheckBox'), value: 'true' } });
        steps.push({ action: 'click', arguments: { elementId: await ref(tab,'Submit fixture','Button') } });
        expected = 'FORM:Fixture:Taipei:test:true';
      } else {
        steps = [{ action: 'set_value', arguments: { elementId: await ref(tab,'Song','Edit'), value: '晴天' } }, { action: 'click', arguments: { elementId: await ref(tab,'Search song','Button') } }];
        expected = 'MUSIC:晴天:周杰伦';
      }
      const results = [], started = performance.now();
      if (mode === 'single') for (const step of steps) { const result = await call(step.action, { ...(definitions.get(step.action).properties.browserTab?{browserTab:tab}:{}), ...step.arguments }); good(result); results.push(result); }
      else { const result = await call('batch', { browserTab: tab, steps }); good(result); assert.equal(data(result).completed, steps.length); results.push(result); assert.equal(result.content.filter(block => block.text === 'Final observation:').length, 1); }
      const durationMs = Math.round(performance.now() - started);
      assert.ok((await find(tab,expected)).length, 'The final form/search result must match');
      reports.push({ workload, mode, actions: steps.length, toolCalls: results.length, responseBytes: results.reduce((sum,result) => sum + Buffer.byteLength(JSON.stringify(result)), 0), durationMs, finalState: expected });
      await call('close_window', { browserTab: tab });
    }
  }
  for (const [button,reason] of [['Navigate','navigation'],['Dialog','dialog'],['Popup','newWindow']]) {
    const tab = await open();
    const first = await ref(tab,button,'Button'), later = await ref(tab,'Forbidden later step','Button');
    const result = await call('batch', { browserTab: tab, steps: [{ action: 'click', arguments: { elementId: first } }, { action: 'click', arguments: { elementId: later } }] });
    assert.equal(result.isError, true); assert.equal(data(result).stopReason, reason); assert.equal(data(result).completed, 1);
    assert.equal(data(result).steps.length, 1);
    if (reason === 'dialog') await call('keypress', { browserTab: tab, keys: ['Escape'] });
    assert.equal((await find(tab,'MUST_NOT_RUN')).length, 0);
    stops.push(reason); await call('close_window', { browserTab: tab });
  }
  // #69: the same changes caused by the last step complete the plan.
  for (const [button,reason] of [['Navigate','navigation'],['Dialog','dialog'],['Popup','newWindow']]) {
    const tab = await open();
    const song = await ref(tab,'Song','Edit'), last = await ref(tab,button,'Button');
    const result = await call('batch', { browserTab: tab, steps: [{ action: 'set_value', arguments: { elementId: song, value: 'fixture' } }, { action: 'click', arguments: { elementId: last } }] });
    assert.equal(result.isError, undefined, JSON.stringify(data(result)));
    assert.equal(data(result).ok, true); assert.equal(data(result).completed, 2);
    assert.equal(data(result).stopReason, 'completed'); assert.equal(data(result).afterLastStep, reason);
    if (reason === 'dialog') await call('keypress', { browserTab: tab, keys: ['Escape'] });
    stops.push('last-' + reason); await call('close_window', { browserTab: tab });
  }
  // Trailing wait after navigation completes the plan (reported as afterLastStep: 'navigation', no error),
  // whereas a wait followed by another non-expect action still stops on navigation before the action runs.
  {
    const tab = await open();
    const navBtn = await ref(tab, 'Navigate', 'Button');
    const result = await call('batch', { browserTab: tab, steps: [
      { action: 'click', arguments: { elementId: navBtn } },
      { action: 'wait', arguments: { milliseconds: 120 } },
    ] });
    assert.equal(result.isError, undefined, JSON.stringify(data(result)));
    assert.equal(data(result).ok, true);
    assert.equal(data(result).completed, 2);
    assert.equal(data(result).stopReason, 'completed');
    assert.equal(data(result).afterLastStep, 'navigation');
    assert.equal(data(result).steps.length, 2);
    assert.equal(data(result).steps[1].action, 'wait');
    assert.equal(data(result).steps[1].ok, true);
    stops.push('trailing-wait-navigation');
    await call('close_window', { browserTab: tab });
  }
  {
    const tab = await open();
    const navBtn = await ref(tab, 'Navigate', 'Button');
    const later = await ref(tab, 'Forbidden later step', 'Button');
    const result = await call('batch', { browserTab: tab, steps: [
      { action: 'click', arguments: { elementId: navBtn } },
      { action: 'wait', arguments: { milliseconds: 80 } },
      { action: 'click', arguments: { elementId: later } },
    ] });
    assert.equal(result.isError, true);
    assert.equal(data(result).stopReason, 'navigation');
    assert.equal(data(result).completed, 1);
    assert.equal((await find(tab, 'MUST_NOT_RUN')).length, 0);
    stops.push('wait-then-action-navigation-blocked');
    await call('close_window', { browserTab: tab });
  }
  // Batch step summaries MUST surface verified downloads[] (including $artifact:<id>) for cross-lane handoff.
  {
    const tab = await open();
    const dlBtn = await ref(tab, 'Download CSV', 'Button');
    const result = await call('batch', {
      browserTab: tab,
      finalObservation: 'none',
      steps: [
        { action: 'click', arguments: { elementId: dlBtn }, expectEffect: { kind: 'download_start', timeoutMs: 8000 } },
      ],
    });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    const parsed = data(result);
    const dl = parsed.steps?.[0]?.downloads?.[0];
    assert.ok(dl && typeof dl.artifactRef === 'string' && dl.artifactRef.startsWith('$artifact:'), `Expected $artifact ref in batch step downloads: ${JSON.stringify(parsed)}`);
    stops.push('batch-download-artifact-surfaced');
    await call('close_window', { browserTab: tab });
  }
  // Controlled read-only multi-step collection: 10 Coremail-like SPA emails in ONE batch call (<10KB, chrome folded, all 10 bodies collected).
  {
    const tab = good(await call('set_value', { elementId: 'new-tab', value: `http://127.0.0.1:${site.address().port}/spa-inbox` })).opened.id;
    const mailIds = [];
    for (let i = 1; i <= 10; i++) {
      mailIds.push(await ref(tab, `Email Subject ${i} [SDEE_1108${i - 1}]`, 'Link'));
    }
    const res = await call('batch', {
      browserTab: tab,
      collectObservations: 'content',
      steps: mailIds.map(id => ({ action: 'click', arguments: { elementId: id } })),
    });
    assert.equal(res.isError, undefined, JSON.stringify(res));
    const parsed = data(res);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.completed, 10);
    assert.equal(parsed.collectObservations, 'content');
    assert.equal(parsed.collectedCount, 10);
    assert.equal(parsed.finalObservation, 'none', 'collectObservations must default finalObservation to none');
    assert.equal(res.content.filter(b => b.text === 'Final observation:').length, 0);
    const fullText = res.content.map(b => b.text || '').join('\n');
    const totalBytes = Buffer.byteLength(fullText, 'utf8');
    assert.ok(totalBytes < 10240, `10-email single-batch collection must stay under 10KB inline budget, got ${totalBytes} B`);
    for (let i = 1; i <= 10; i++) {
      assert.ok(fullText.includes(`BODY_EMAIL_${i}`), `Missing collected body for email #${i}`);
    }
    assert.ok(parsed.pageContentBoundary && fullText.includes(`<${parsed.pageContentBoundary}>`), 'Collected excerpts must be wrapped inside untrusted boundary');

    // Security gates in collectObservations mode: reject writes, Enter keypress, download_start, destructive button, and stop on cross-origin nav!
    const writeRej = await call('batch', { browserTab: tab, collectObservations: 'content', steps: [{ action: 'set_value', arguments: { elementId: mailIds[0], value: 'x' } }] });
    assert.equal(writeRej.isError, true);
    assert.match(writeRej.content[0].text, /collectObservations is read-only/);

    const enterRej = await call('batch', { browserTab: tab, collectObservations: 'content', steps: [{ action: 'keypress', arguments: { keys: ['Enter'] } }] });
    assert.equal(enterRej.isError, true);
    assert.match(enterRej.content[0].text, /navigation keypresses/);

    const delRej = await call('batch', { browserTab: tab, collectObservations: 'content', steps: [{ action: 'click', target: { text: 'Delete', controlType: 'button' } }] });
    assert.equal(delRej.isError, true);
    assert.match(delRej.content[0].text, /destructive or state-mutating/);

    const extId = await ref(tab, 'External Cross-Origin Link', 'Link');
    const crossOriginStop = await call('batch', {
      browserTab: tab,
      collectObservations: 'content',
      steps: [
        { action: 'click', arguments: { elementId: extId } },
        { action: 'click', arguments: { elementId: mailIds[0] } },
      ],
    });
    assert.equal(crossOriginStop.isError, true, 'Cross-origin navigation MUST hard-stop collectObservations batch');
    assert.equal(data(crossOriginStop).stopReason, 'navigation');
    assert.equal(data(crossOriginStop).collectedCount, 0, 'Must NOT collect off-origin page content');
    assert.equal(crossOriginStop.content.map(b => b.text || '').join('\n').includes('OFF_ORIGIN_SECRET_SHOULD_NOT_COLLECT'), false);
    stops.push('collect-10-emails-and-security-guards');
    await call('close_window', { browserTab: tab });
  }
  // Same-origin MPA list-detail traversal with Alt+ArrowLeft back + live step.target!
  {
    const tab = good(await call('set_value', { elementId: 'new-tab', value: `http://127.0.0.1:${site.address().port}/mpa-list` })).opened.id;
    const res = await call('batch', {
      browserTab: tab,
      collectObservations: 'content',
      steps: [
        { action: 'click', target: { text: 'Article Alpha', controlType: 'link' } },
        { action: 'keypress', arguments: { keys: ['Alt', 'ArrowLeft'] } },
        { action: 'click', target: { text: 'Article Beta', controlType: 'link' } },
      ],
    });
    assert.equal(res.isError, undefined, JSON.stringify(res));
    const parsed = data(res);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.completed, 3);
    assert.equal(parsed.collectedCount, 2, 'Alt+ArrowLeft return step must not burn collection count');
    const fullText = res.content.map(b => b.text || '').join('\n');
    assert.ok(fullText.includes('MPA_BODY_ALPHA_UNIQUE') && fullText.includes('MPA_BODY_BETA_UNIQUE'), 'Both MPA detail pages must be collected in 1 turn');
    stops.push('collect-mpa-alt-left-back');
    await call('close_window', { browserTab: tab });
  }
  // Same-origin iframe email body (Coremail S22 bug) + dense Chinese UTF-8 byte budget + returned_to_start_url skip + sequential accessibility_tree hint!
  {
    const tab = good(await call('set_value', { elementId: 'new-tab', value: `http://127.0.0.1:${site.address().port}/iframe-inbox#mail.list` })).opened.id;
    // Verify sequential batch with accessibility_tree points directly to collectObservations
    const seqTreeErr = await call('batch', {
      browserTab: tab,
      steps: [
        { action: 'click', target: { text: '中文论文校样通知 第1封', controlType: 'link' } },
        { action: 'accessibility_tree', arguments: { detailLevel: 'outline' } },
      ],
    });
    assert.equal(seqTreeErr.isError, true);
    assert.match(seqTreeErr.content[0].text, /collectObservations/, 'Sequential batch accessibility_tree rejection must guide to collectObservations');

    const backId = await ref(tab, '收件箱', 'Link');
    const cnIds = [];
    for (let i = 1; i <= 6; i++) {
      cnIds.push(await ref(tab, `中文论文校样通知 第${i}封`, 'Link'));
    }
    // Single-step click + standalone viewMode:'content' MUST preserve iframe body & drop grammarly-integration noise!
    good(await call('click', { browserTab: tab, elementId: cnIds[0] }));
    const singleContent = good(await call('accessibility_tree', { browserTab: tab, viewMode: 'content', detailLevel: 'outline' }));
    assert.equal(singleContent.viewMode, 'content');
    const singleContentRes = await call('accessibility_tree', { browserTab: tab, viewMode: 'content', detailLevel: 'outline' });
    const singleContentText = singleContentRes.content.map(b => b.text || '').join('\n');
    assert.ok(singleContentText.includes('中文邮件正文_1'), `viewMode:"content" MUST include same-origin iframe email body:\n${singleContentText}`);
    assert.equal(singleContentText.includes('grammarly-integration'), false, 'viewMode:"content" must filter grammarly-integration noise');

    // Return to #mail.list, then run ONE batch alternating [click(mail_i), click(收件箱)] across 6 dense Chinese iframe emails!
    good(await call('click', { browserTab: tab, elementId: backId }));
    const alternatingSteps = [];
    for (let i = 0; i < cnIds.length; i++) {
      alternatingSteps.push({ action: 'click', arguments: { elementId: cnIds[i] } });
      if (i < cnIds.length - 1) {
        alternatingSteps.push({ action: 'click', arguments: { elementId: backId } });
      }
    }
    const cnRes = await call('batch', {
      browserTab: tab,
      collectObservations: 'content',
      steps: alternatingSteps,
    });
    assert.equal(cnRes.isError, undefined, JSON.stringify(cnRes));
    const cnMeta = data(cnRes);
    assert.equal(cnMeta.ok, true);
    assert.equal(cnMeta.completed, 11);
    assert.equal(cnMeta.collectedCount, 6, `Returned-to-start inbox clicks must be skipped, expected 6 collected not ${cnMeta.collectedCount}: ${JSON.stringify(cnMeta.steps)}`);
    const skippedReturns = cnMeta.steps.filter(s => s.collected?.skipped === 'returned_to_start_url');
    assert.equal(skippedReturns.length, 5, 'All 5 return-to-inbox clicks must be marked returned_to_start_url');
    const cnFull = cnRes.content.map(b => b.text || '').join('\n');
    const cnBytes = Buffer.byteLength(cnFull, 'utf8');
    assert.ok(cnBytes < 10240, `Dense 6-email Chinese iframe batch must stay under 10KB UTF-8 inline threshold, got ${cnBytes} B`);
    for (let i = 1; i <= 6; i++) {
      assert.ok(cnFull.includes(`中文邮件正文_${i}`), `Missing Chinese iframe email body #${i} in collected batch:\n${cnFull}`);
      assert.ok(cnFull.includes(`截止标记_END_${i}_`), `Head+tail excerpt must preserve closing marker #${i} in collected batch:\n${cnFull}`);
    }
    assert.ok(cnMeta.steps.filter(s => s.collected?.truncated === true).length >= 6, 'Long Chinese emails must explicitly mark collected.truncated=true');
    // Verify no lone surrogate (broken UTF-16 emoji) in truncated output
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cnFull), false, 'UTF-8 truncation must never leave a lone UTF-16 surrogate');
    // Verify A -> B -> A repeat references step 1 cleanly (never misleads with 'unchanged from previous step')
    const abaRes = await call('batch', {
      browserTab: tab,
      collectObservations: 'content',
      steps: [
        { action: 'click', arguments: { elementId: cnIds[0] } },
        { action: 'click', arguments: { elementId: cnIds[1] } },
        { action: 'click', arguments: { elementId: cnIds[0] } },
      ],
    });
    assert.equal(abaRes.isError, undefined, JSON.stringify(abaRes));
    const abaText = abaRes.content.map(b => b.text || '').join('\n');
    assert.equal(abaText.includes('[unchanged from previous step]'), false, 'A->B->A repeat must not claim step 3 matches step 2');
    assert.ok(abaText.includes('中文邮件正文_1') && abaText.includes('中文邮件正文_2'), 'A->B->A must collect both distinct emails');
    stops.push('collect-chinese-iframe-and-return-skip');
    await call('close_window', { browserTab: tab });
  }
  const artifact = path.join(root, 'results.json');
  await writeFile(artifact, JSON.stringify({ passed: true, reports, stops, scope: 'real headless Chromium and local deterministic form/music fixtures; no model inference', root }, null, 2));
  console.log(JSON.stringify({ passed: true, reports, stops, artifact, root }));
} finally {
  client.child.stdin.end(); const timer = setTimeout(() => client.child.kill(), 6000);
  if (client.child.exitCode === null) await new Promise(resolve => client.child.once('exit', resolve)); clearTimeout(timer);
  await new Promise(resolve => site.close(resolve));
  await new Promise(resolve => otherSite.close(resolve));
}
