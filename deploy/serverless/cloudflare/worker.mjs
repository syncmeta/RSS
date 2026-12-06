// No configuration, deployment, public URL or cron is created by this module.
import {Pipeline} from './pipeline.mjs';
import {transformResponse} from './adapters.mjs';
export default {
 async fetch(request,env){
  if(env.MODE!=='private-preview'||new URL(request.url).hostname!==env.PUBLIC_HOST)return new Response(null,{status:404,headers:{'cache-control':'no-store'}});
  return new Pipeline(env.DB,env.BUCKET,{transformResponse}).read(request);
 }
};
// Administrative operations stay out of the HTTP reader surface. A future
// approved scheduler calls the Pipeline methods via a private binding/task.
