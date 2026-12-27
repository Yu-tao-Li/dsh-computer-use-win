// Keep the disposer returned by the host: callers await registration, then call it on teardown.
export async function testAgentRegistrar(ctx, load) {
  const agents = ctx.get('agents');
  if (typeof agents.register === 'function') return agent => agents.register(agent);
  const { registerTestAgent } = await load('@deepseek-ai/dsh-agent-loop-testkit');
  return agent => registerTestAgent(ctx, agent);
}

// DSH 0.1 and 0.2.1 dispatch directly, 0.2.2 uses an executor, and 0.3 needs a root registry.
export async function mountNativeTools(ctx,tools,load){
  if(typeof tools.setRoot==='function')await ctx.plugin(await load('@deepseek-ai/dsh-tool-registry-native'));
  else if(typeof tools.setExecutor==='function')await ctx.plugin(await load('@deepseek-ai/dsh-tool-executor-native'));
}

export async function executeNative(tools,id,name,args,agent){
  const signal=new AbortController().signal;
  if(typeof tools.setExecutor==='function'||typeof tools.setRoot==='function'){
    return (await tools.execute({calls:[{id,name,arguments:JSON.stringify(args)}],agent,signal})).results[0].result;
  }
  return tools.execute({callId:id,name,arguments:args,agent,signal});
}
