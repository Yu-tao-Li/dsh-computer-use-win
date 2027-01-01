const {app, BrowserWindow, session}=require('electron');
const assert=require('node:assert/strict');
const {join}=require('node:path');
const fs=require('node:fs');
const root=process.env.RUNNER_TEMP;
const {setTimeout:wait}=require('node:timers/promises');
const blocked={stage:'connect',reason:'access_denied',errorCode:'EACCES',win32Error:5};
const mos=fs.readFileSync(join(__dirname,'popup-mock.js'),'utf8');
app.disableHardwareAcceleration();
app.on('window-all-closed',()=>{});
app.whenReady().then(async()=>{
  const requests=[];
  const dir=join(root,'synthetic-status');
  fs.mkdirSync(dir,{recursive:true});
  const site=process.env.SITE;
  const fx=join(root,'amo-assembled');
  session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},(d,cb)=>{requests.push(d.method);cb({cancel:true});});
  for (const folder of ['extension','extension-firefox']) for(const [lang,locale] of [['zh-CN','zh_CN'],['en-US','en']]){
    const zh=lang==='zh-CN';
    const copy=join(root,folder+'-test-'+locale);
    fs.cpSync(folder==='extension'?join(site,folder):fx,copy,{recursive:true});
    const dict=JSON.parse(fs.readFileSync(join(copy,'_locales',locale,'messages.json'),'utf8'));
    fs.writeFileSync(join(copy,'test-api.js'),'document.documentElement.dataset.testLang='+JSON.stringify(lang)+';window.testStrings='+JSON.stringify(dict)+';'+mos);
    for (const page of ['popup','library']){
      const popup=page==='popup';
      const html=fs.readFileSync(join(copy,page+'.html'),'utf8').replace(/<script [^>]*><\/script>/g,'').replace('</body>','<script src="test-api.js"></script><script '+(popup?'':'type="module" ')+'src="'+page+'.js"></script></body>');
      fs.writeFileSync(join(copy,page+'-test.html'),html);
      const win=new BrowserWindow({show:false,useContentSize:true,width:popup?320:360,height:700,webPreferences:{backgroundThrottling:false}});
      try{
        await win.loadFile(join(copy,page+'-test.html'));
        const read=js=>win.webContents.executeJavaScript(js);
        const dom=()=>read(`(()=>{
          const value=id=>document.getElementById(id);
          const top=value('${popup?'state':'live-status-text'}');
          const btn=value('${popup?'reconnect-now':'live-reconnect-btn'}');
          const info=value('${popup?'hint':'live-task-summary'}');
          const infoText=info.innerText;
          return {heading:top.innerText, advice:infoText, rendered:top.getBoundingClientRect().height>0 && info.getBoundingClientRect().height>0,
            hidden:btn.hidden, overflow:Math.max(top.scrollWidth-top.clientWidth,info.scrollWidth-info.clientWidth),
            focused:document.activeElement?.id||'',errors:window.frontendErrors,calls:window.messageTypes||[]};
        })()`);
        const until=async cond=>{
          let state;
          const now=Date.now();
          do{ state=await dom(); if(cond(state))return state;await wait(40); }while(Date.now()-now<5000);
          throw Error(folder+'/'+lang+'/'+page+' status '+JSON.stringify(state).slice(0,800));
        };
        const set=x=>read('setConnection('+JSON.stringify(x)+')');
        await until(s=>s.heading && !s.hidden);
        const before=await read('document.activeElement?.id||""');
        const afterPaint = () => read('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
        const capture = async region => {
          const shot=await win.webContents.capturePage(region,{stayHidden:true});
          assert.ok(!shot.isEmpty());
          return shot.toPNG();
        };
        const screen={x:0,y:0,width:popup?320:360,height:700};
        await read('document.fonts.ready.then(()=>true)');
        await afterPaint();
        const waitingImage=await capture(screen);
        const denied=zh?'连接被拒绝':'Connection denied';
        for(const state of ['waiting','off']){
          await set({state,hostDiag:blocked});
          const s=await until(s=>s.heading===denied && s.hidden && s.advice.includes(zh?'同一普通用户账号':'same standard user account'));
          assert.equal(s.rendered,true);
          assert.ok(s.overflow<=1,JSON.stringify(s));
          assert.equal(s.focused,before);
          assert.match(s.advice,zh ? /若已一致/ : /If they do/);
          if (state==='waiting') {
            const region=await read(`(async()=>{
              await document.fonts.ready;
              const el=document.getElementById('${popup?'hint':'live-task-summary'}');
              if(!Array.from(document.styleSheets).some(s=>s.href?.endsWith('${page}.css')))throw Error('Missing styles');
              return {x:0, y:0, width:innerWidth, height:Math.ceil(el.getBoundingClientRect().bottom+10)};
            })()`);
            assert.ok(region.height>60 && region.height<=700,JSON.stringify(region));
            const instant=await capture(screen);
            await afterPaint();
            const image=await capture(screen);
            await afterPaint();
            const check=await capture(screen);
            const final=await dom();
            assert.equal(final.heading,denied);
            assert.equal(final.hidden,true);
            assert.equal(final.focused,before);
            assert.equal(final.advice,s.advice);
            console.log('PAINT',folder,lang,page,JSON.stringify({staleImmediate:instant.equals(waitingImage),updated:!image.equals(waitingImage),stable:image.equals(check)}));
            assert.ok(!image.equals(waitingImage),'denial must be visible');
            assert.ok(image.equals(check),'paint must be stable after two frames');
            const file=folder+'-'+page+'-'+locale+'.png';
            console.log('SYNTHETIC',file,region.width,region.height);
            fs.writeFileSync(join(dir,file),await capture(region));
          }
        }
        await set({state:'paused',allowed:false,hostDiag:blocked});
        await until(s=>s.heading===(zh?'已暂停':'Paused') && s.hidden===popup);
        await set({hostDiag:{stage:'connect',reason:'waiting_for_dsh'}});
        await until(s=>!s.hidden&&s.heading!==denied);
        await set({state:'connected',hostDiag:blocked});
        const settled=await until(s=>s.heading===(zh?'已连接':'Connected') && !s.advice.includes(zh?'被拒绝':'denied'));
        assert.deepEqual(settled.errors,[]);
        assert.deepEqual(settled.calls.filter(v=>['reconnect-now','allow','start-recording','stop','grant-site'].includes(v)),[]);
        console.log('UI PASS',folder,lang,page,'wait+off denied, paused, transient, connected','no focus change');
      }finally{win.destroy();}
    }
  }
  assert.deepEqual(requests,[]);
  console.log('TESTED 8 connector documents, 0 external requests');
}).then(()=>app.exit(0),err=>{console.error('UI CHECK FAILED',err.stack);app.exit(1)});