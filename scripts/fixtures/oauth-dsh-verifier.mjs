// Copied into a disposable profile by scripts/verify-oauth-dsh.mjs.
// Placeholders are replaced before this module is loaded by Cordis.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { until, sessionApi, visibleTools } from __HARNESS__;
export const name = 'issue21-verifier';
export const inject = ['agents', 'tools', 'webServer'];
export function apply(ctx) {
 void (async () => {
  let owned;
  let registrations = 0;
  let exchanges = 0;
  let refreshes = 0;
  // Synthetic fixture values used by the local stub authorization server below.
  const syntheticAccess='synthetic-access';
  const syntheticRefresh='synthetic-refresh';
  const syntheticRefreshedAccess='synthetic-refreshed-access';
  const syntheticRotatedRefresh='synthetic-rotated-refresh';
  const syntheticExpiredAccess='synthetic-expired-access';
  let liveBearer = syntheticAccess;
  const methods = [];
  let authUrl;
  let redirect;
  const server = createServer((req,res) => {
    let raw=''; req.on('data',c=>raw+=c); req.on('end',()=>{
     const base='http://127.0.0.1:'+server.address().port;
     const send=(status,body,headers={})=>{res.writeHead(status,{'Content-Type':'application/json',...headers});res.end(typeof body==='string'?body:JSON.stringify(body));};
     try {
      if(req.url==='/mcp/.well-known/oauth-protected-resource/company/stream') return send(200,{resource:base+'/mcp',authorization_servers:[base+'/issuer']});
      if(req.url==='/.well-known/oauth-authorization-server/issuer') return send(200,{issuer:base+'/issuer',authorization_endpoint:base+'/authorize',token_endpoint:base+'/token',registration_endpoint:base+'/register',code_challenge_methods_supported:['S256'],token_endpoint_auth_methods_supported:['none']});
      if(req.url==='/register') {
       registrations++;
       const body=JSON.parse(raw);
       if(body.application_type!=='native') return send(400,{error:'invalid_client_metadata',error_description:'HTTP loopback callback requires native'});
       assert.equal(body.token_endpoint_auth_method,'none');
       assert.match(body.client_name,/^dsh-mcp-manager-/);
       redirect=body.redirect_uris[0];
       return send(201,{client_id:'synthetic-client',redirect_uris:[redirect]});
      }
      if(req.url==='/token') {
       const form=new URLSearchParams(raw);
       if(form.get('grant_type')==='refresh_token') {
        refreshes++;
        assert.equal(form.get('client_id'),'synthetic-manual-client');
        assert.equal(form.get('refresh_token'),'synthetic-refresh');
        assert.equal(form.get('resource'),base+'/mcp');
        liveBearer=syntheticRefreshedAccess;
        return send(200,{access_token:liveBearer,refresh_token:syntheticRotatedRefresh,expires_in:3600,token_type:'Bearer'});
       }
       exchanges++;
       assert.equal(form.get('grant_type'),'authorization_code');
       assert.equal(form.get('code'),'synthetic-code');
       assert.equal(form.get('redirect_uri'),redirect);
       assert.equal(form.get('client_id'),exchanges===1?'synthetic-client':'synthetic-manual-client');
       assert.equal(form.get('resource'),base+'/mcp');
       assert.equal(form.get('client_secret'),null);
       assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'),authUrl.searchParams.get('code_challenge'));
       return send(200,{access_token:syntheticAccess,refresh_token:syntheticRefresh,expires_in:3600,token_type:'Bearer'});
      }
      if(req.url==='/mcp') {
       if(req.headers.authorization!=='Bearer '+liveBearer) return send(401,{error:'unauthorized'},{'WWW-Authenticate':'Bearer resource_metadata="'+base+'/mcp/.well-known/oauth-protected-resource/company/stream"'});
       const msg=JSON.parse(raw||'{}');
       methods.push(msg.method);
       if(msg.id===undefined) return send(202,'');
       const result=msg.method==='initialize'?{protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'isolated-oauth',version:'1'}}:msg.method==='tools/list'?{tools:[{name:'echo',inputSchema:{type:'object'}}]}:{};
       return send(200,{jsonrpc:'2.0',id:msg.id,result});
      }
      return send(404,{error:'not_found'});
     } catch(error) { return send(500,{error:String(error)}); }
    });
  });
  try {
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const api = await sessionApi(ctx, __SCRATCH__);
    const origin = api.origin();
    owned=await ctx.agents.create({sessionId:'issue21-isolated',meta:{cwd:join(__SCRATCH__,'workspace')}});
    const ownedAgent=owned.agent ?? owned;
    const created=await api.raw('POST','/servers',JSON.stringify({name:'local_oauth',type:'http',url:'http://127.0.0.1:'+server.address().port+'/mcp',authMode:'oauth',scope:'synthetic.read'}));
    const createdBody=await created.text();
    assert.equal(created.status,201,createdBody);
    const id=JSON.parse(createdBody).server.id;
    const auth=await api.raw('POST','/servers/'+id+'/auth');
    const authBody=await auth.json();
    assert.equal(auth.status,200,JSON.stringify(authBody));
    authUrl=new URL(authBody.authorizeUrl);
    assert.equal(authUrl.searchParams.get('client_id'),'synthetic-client');
    assert.equal(authUrl.searchParams.get('resource'),'http://127.0.0.1:'+server.address().port+'/mcp');
    assert.equal(authUrl.searchParams.get('scope'),'synthetic.read');
    assert.equal(authUrl.searchParams.get('code_challenge_method'),'S256');
    assert.equal(authUrl.searchParams.get('redirect_uri'),redirect);
    assert.equal(new URL(redirect).origin,origin);
    const callback=await fetch(redirect+'?code=synthetic-code&state='+authUrl.searchParams.get('state'));
    assert.match(await callback.text(),/Authorized/);
    const view=(await (await api.raw('GET','/servers')).json()).servers.find(s=>s.id===id);
    assert.equal(view.status,'connected');
    assert.equal(view.toolCount,1);
    await until(()=>visibleTools(ctx.tools, ownedAgent).some(t=>t.name==='mcp__local_oauth__echo'));
    const persisted=JSON.parse(readFileSync(join(__SCRATCH__,'.dsh','mcp-manager.json'))).servers.find(s=>s.id===id);
    assert.equal(persisted.oauth.clientId,'synthetic-client');
    assert.equal(persisted.oauth.tokens.access_token,'synthetic-access');
    assert.equal(exchanges,1);
    assert.equal(registrations,1);
    const reauth=await api.raw('POST','/servers/'+id+'/auth');
    assert.equal(reauth.status,200);
    assert.equal(registrations,1);
    const logs=(await (await api.raw('GET','/servers/'+id+'/logs')).json()).logs;
    for(const phase of ['register','token-exchange','tools/list']) assert.ok(logs.some(l=>l.phase===phase),phase);
    for(const method of ['initialize','notifications/initialized','tools/list']) assert.ok(methods.includes(method),method);
    const manualCreated=await api.raw('POST','/servers',JSON.stringify({name:'manual_oauth',type:'http',url:'http://127.0.0.1:'+server.address().port+'/mcp',authMode:'oauth',clientId:'synthetic-manual-client'}));
    const manualCreatedBody=await manualCreated.text();
    assert.equal(manualCreated.status,201,manualCreatedBody);
    const manualId=JSON.parse(manualCreatedBody).server.id;
    const manualAuth=await api.raw('POST','/servers/'+manualId+'/auth');
    assert.equal(manualAuth.status,200);
    authUrl=new URL((await manualAuth.json()).authorizeUrl);
    redirect=authUrl.searchParams.get('redirect_uri');
    assert.equal(authUrl.searchParams.get('client_id'),'synthetic-manual-client');
    const manualCallback=await fetch(redirect+'?code=synthetic-code&state='+authUrl.searchParams.get('state'));
    assert.match(await manualCallback.text(),/Authorized/);
    assert.equal(registrations,1,'manual clients must skip dynamic registration');
    liveBearer=syntheticExpiredAccess;
    const manualReconnect=await api.raw('POST','/servers/'+manualId+'/connect');
    assert.equal(manualReconnect.status,200);
    const manualView=(await manualReconnect.json()).server;
    assert.equal(manualView.status,'connected');
    assert.equal(refreshes,1);
    const manualPersisted=JSON.parse(readFileSync(join(__SCRATCH__,'.dsh','mcp-manager.json'))).servers.find(s=>s.id===manualId);
    assert.equal(manualPersisted.oauth.tokens.refresh_token,'synthetic-rotated-refresh');
    assert.equal(manualPersisted.oauth.clientId,undefined);
    assert.ok(visibleTools(ctx.tools, ownedAgent).some(t=>t.name==='mcp__manual_oauth__echo'));
    writeFileSync(__RESULT__,JSON.stringify({ok:true,dsh:__VERSION__,registration:{application_type:'native',requests:registrations},pkce:'S256',exchanges,status:view.status,tool:'mcp__local_oauth__echo',initialized:true,persisted:true,reusedClient:true,manualClient:{refreshes,status:manualView.status,rotated:true}}));
  } catch(error) { writeFileSync(__RESULT__,JSON.stringify({ok:false,error:error.stack})); }
  finally { await owned?.dispose();server.closeAllConnections();await new Promise(r=>server.close(r)); }
 })();
}
