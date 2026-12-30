import assert from 'node:assert/strict';
import * as m from '../mcp/experience.mjs';
import {join} from 'node:path';
const env={...process.env,WCU_EXPERIENCE_DIR:join(process.env.RUNNER_TEMP,'wcu-notes')};
const stable=process.env.REVISION==='stable';
const apps=[m.appForImage('notes.exe'),m.appForUrl('https://example.org/inbox')];
for (const app of apps) {
 const ids=[];
 for(let i=0;i<12;i++)ids.push((await m.saveNote(app,{text:'Check row '+i+' after editing.'},env)).note.id);
 await m.setNoteOff(app.key, ids[2],true,env);
 const more=()=>m.saveNote(app,{text:'Review the modified field before saving.',source:'auto'},env);
 if (stable) await assert.rejects(more(), /EXPERIENCE_FULL/);
 else {
  let {note}=await more();
  for(let i=13;i<80;i++)await m.saveNote(app,{text:'Check field '+i+' after editing.'},env);
  assert.equal((await more()).note.id,note.id);
  await m.editNote(app.key, ids[0],{text:'Check the saved result.'},env);
 }
 const live=await m.readApp(app.key,env);
 assert.equal(live.notes.length,stable?12:80);
 assert.ok(ids.every(id=>live.notes.some(n=>n.id===id)));
 assert.equal(live.notes.find(n=>n.id===ids[2]).off,true);
 if(!stable) assert.equal(live.notes.find(n=>n.id===ids[0]).text,'Check the saved result.');
 const shown=m.notesForModel(live).notes;
 assert.equal(shown.length,3);
 assert.ok(!shown.some(n=>n.off));
 console.log('NOTES',process.env.REVISION,app.kind,live.notes.length,'stored',shown.length,'shown, original 12 preserved');
}