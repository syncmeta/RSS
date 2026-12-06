import { DurableObject } from 'cloudflare:workers';

export class RSSHubRoutes extends DurableObject {
  async fetch(request) {
    const {default: rsshub} = await import('./rsshub-entry.mjs');
    return rsshub.fetch(request,this.env,this.ctx);
  }
}

export default {
  fetch(request,env) {
    return env.ROUTES.getByName(new URL(request.url).pathname).fetch(request);
  },
};
