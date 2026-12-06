// LOCAL TEST ONLY. Never deploy this administrative harness.
import {Pipeline} from './pipeline.mjs';import {transformResponse} from './adapters.mjs';
import schema from './schema.sql';
export default {async fetch(request,env){
 if(env.LOCAL_TEST!=='true')return new Response(null,{status:404});
 const p=new Pipeline(env.DB,env.BUCKET,{transformResponse,fetchSource:(url,options)=>env.PUBLIC_SOURCE.fetch(url,options)});
 const u=new URL(request.url);
 if(['/init','/add'].includes(u.pathname)&&request.method==='POST'){if(u.pathname==='/init')await env.DB.exec(schema);const v=await request.json();await p.addFeed(v.handle,v.source,v.tokenHash);await p.schedule(v.handle);return Response.json(await p.runOne());}
 return p.read(request);
}};
