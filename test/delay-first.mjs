import fs from 'node:fs';
import assert from 'node:assert/strict';
const p='mcp/browser.mjs';
const code=fs.readFileSync(p,'utf8');
const before='  onEvent(browser, message) {';
assert.equal(code.split(before).length,2);
const replacement=`  onEvent(browser, message) {
    if(!this.firstDelayed && message.method==='Browser.downloadWillBegin' && message.params?.suggestedFilename==='report-instant.txt') {
      this.firstDelayed=true;
      this.holding=message.params.guid;
      this.updates=[message];
      setTimeout(()=>{
         this.holding=null;
         for(const pending of this.updates)this.onEvent(browser,pending);
      },${Number(process.argv[2])});
      return;
    }
    if (this.holding && message.method==='Browser.downloadProgress' && message.params.guid===this.holding){
       this.updates.push(message);
       return;
    }`;
fs.writeFileSync(p,code.replace(before,replacement));
