import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { createHandoffExecuteMiddleware } from '../mcp/dsh-plugin.mjs';
import { createHandoffStore } from '../mcp/handoff-store.mjs';

const scenario = process.env.SCENARIO;
const base = process.env.BASELINE === '1';
const store = createHandoffStore({ controlDir: mkdtempSync(join(tmpdir(), 'hand-result-')) });
const check = createHandoffExecuteMiddleware({ handoffStore: store });
const sessionId = 'test-session';
const exec = { name: 'mcp__wincu__windows_computer_use_click', arguments: { elementId: 'ok' },
  agent: { session: { id: sessionId }, phase: { kind: 'running', turn: 1 } } };
const dialog = { reason: 'confirm_choice', privacyCurtain: true, riskLevel: 'high',
  where: { surface: 'desktop', nativeWindowHandle: '0x1541' } };
const event = { isError: true, content: [{ type: 'text', text: JSON.stringify({ handoffSuspend: true, handoff: dialog }) }] };
const settle = (op,r) => store.handleAction({ op, handoffId: r.handoffId, revision: r.revision, sessionId, source:'desktop_overlay' });
const summary = r => r?.resumePayload?.code || r?.code || r?.error?.message || 'n/a';
let writes = 0;
const pending = [];
try {
  const race = ['late_stop','late_complete','parallel'].includes(scenario);
  let release;
  if (race) pending.push(check(exec, async () => { writes++; return await new Promise(done=>{release=done;}); }));
  pending.push(check(exec, async () => { writes++; return event; }));
  await yieldTurn();
  const active = store.getSnapshot().current;
  assert.ok(active?.handoffId);
  assert.equal(store.getSnapshot().state, 'awaiting_human');
  pending.push(check(exec, async () => assert.fail('blocked call ran')));
  if (scenario === 'superseded') {
    store.requestHandoff({ ...dialog, sessionId, turn:1, reason:'confirm_exit', where: { surface:'desktop', nativeWindowHandle:'0x3991' } });
  } else if (scenario === 'ended') {
    store.markTurnEnded(active.handoffId);
  } else if (scenario !== 'parallel') {
    assert.equal(settle(scenario.endsWith('stop')?'stop':'complete',active).ok,true);
  }
  if (race) release(event);
  await yieldTurn();
  const after = store.getSnapshot();
  const changed = !!after.current && after.current.handoffId !== active.handoffId;
  if (race && after.state === 'awaiting_human') assert.equal(settle('stop',after.current).ok,true);
  const results = await Promise.all(pending);
  const completed = results.filter(r=>r?.handoffResumed || JSON.stringify(r).includes('USER_HANDOFF_COMPLETED')).length;
  console.log('SETTLED', JSON.stringify({ scenario, writes, state: after.state, changed, completed, outcomes:results.map(summary) }));
  assert.equal(writes,race?2:1);
  if (scenario==='stop') assert.ok(results.every(r=>r.isError && summary(r)==='COMPUTER_USE_STOPPED_IN_DSH'));
  if (scenario==='complete') {
    assert.equal(after.state,'resuming_verify');
    assert.equal(completed,2);
  }
  if (['superseded','ended'].includes(scenario)) {
    assert.equal(completed,base?2:0);
    if(!base)assert.ok(results.every(r=>r.isError && !r.handoffResumed));
    assert.equal(after.state,'awaiting_human');
    assert.equal(changed,scenario==='superseded');
  }
  if(race) {
    assert.equal(changed,base);
    if(!base) {
      assert.equal(completed,scenario==='late_complete'?2:0);
      assert.equal(after.state,({parallel:'awaiting_human',late_stop:'idle',late_complete:'resuming_verify'})[scenario]);
    }
  }
} finally { store.close(); }