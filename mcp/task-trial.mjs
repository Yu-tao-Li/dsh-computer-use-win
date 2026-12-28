// Opt-in, one signed batch only. Never converts a denial or an ask to allow.
const only=(x,keys)=>x && typeof x==='object' && !Array.isArray(x) && Object.keys(x).every(k=>keys.includes(k));
const id=x=>Number.isSafeInteger(x)&&x>0;
const clean=x=>typeof x==='string'&&x.trim()===x&&x.length>0&&x.length<=64&&!/[\p{C}\p{Zl}\p{Zp}<>`\[\]$]/u.test(x);
function requirePlan(ok){if(!ok)throw Error('WCU_TASK_SCOPE: 仅支持同一窗口的精确检查和按钮调用；需 PID、句柄、窗口标题、首尾检查、关闭回退点击。');}
export function trialPlan(a){
 requirePlan(only(a,['unattended','processId','nativeWindowHandle','steps','finalObservation','timeoutMs','plan','task','scopeEnvelope','activate'])&&a.unattended===true&&id(a.processId)&&id(a.nativeWindowHandle)&&!a.activate&&Array.isArray(a.steps)&&a.steps.length>=3&&a.steps.length<=15);
 const ttl=a.timeoutMs??60000;requirePlan(id(ttl)&&ttl<=60000&&['none','outline',undefined].includes(a.finalObservation));
 let title='',writes=0;const summary=[];
 for(const [i,s] of a.steps.entries()){
  requirePlan(only(s,['action','arguments','target','precondition'])&&only(s.target,['name','controlType','exact','automationId'])&&clean(s.target.name)&&s.target.exact===true&&(s.target.automationId===undefined||clean(s.target.automationId)));
  const t=s.target,params=s.arguments;
  if(s.action==='expect'){
   requirePlan(!s.precondition&&only(params,['count'])&&params.count===1&&['Text','Button','CheckBox'].includes(t.controlType));
   summary.push('检查「'+t.name+'」');
  }else{
   const c=s.precondition;requirePlan(s.action==='invoke'&&i>0&&i<a.steps.length-1&&a.steps[i-1].action==='expect'&&a.steps[i+1].action==='expect'&&t.controlType==='Button'&&only(params,['fallbackClick'])&&params.fallbackClick===false&&only(c,['windowTitleContains','noActiveModal'])&&c.noActiveModal===true&&clean(c.windowTitleContains));
   title ||= c.windowTitleContains;requirePlan(title===c.windowTitleContains&&++writes<=7);summary.push('按钮「'+t.name+'」');
  }
 }
 requirePlan(writes>0&&only(a.scopeEnvelope,['maxWrites'])&&a.scopeEnvelope.maxWrites===writes);
 return Object.freeze({pid:a.processId,hwnd:a.nativeWindowHandle,title,ttl,writes,display:`无人值守试用｜仅执行一次，最多 ${writes} 次按钮操作，执行预算 ${ttl/1000} 秒。窗口标题含「${title}」，PID ${a.processId}，HWND ${a.nativeWindowHandle}。\n${summary.join(' → ')}\n遇到窗口变化、检查失败、其他高危审批或系统确认时停止，不自动重试。`});
}
export function checkTrialWindow(plan,window){
 if(!window||Number(window.processId)!==plan.pid||Number(window.hwnd??window.nativeWindowHandle)!==plan.hwnd||!String(window.title??window.name??'').includes(plan.title))throw Error('WCU_TASK_STALE: 目标已变，未派发本步。');
}
