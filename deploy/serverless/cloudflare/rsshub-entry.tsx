// Build inside the pinned RSSHub checkout for the private processing service.
import { Hono } from 'hono';
import { jsxRenderer } from 'hono/jsx-renderer';
import { setConfig } from '@/config';
import accessControl from '@/middleware/access-control';
import cache from '@/middleware/cache';
import header from '@/middleware/header';
import parameter from '@/middleware/parameter';
import template from '@/middleware/template';
import { route as engineering } from '@/routes/anthropic/engineering';
import { route as news } from '@/routes/anthropic/news';
import { route as research } from '@/routes/anthropic/research';
import { route as caixinArticle } from '@/routes/caixin/article';
import { getFulltext as caixinFullText } from '@/routes/caixin/utils-fulltext';
import { route as infzmHot } from '@/routes/infzm/hot';
import { route as jikeTopic } from '@/routes/jike/topic';
import { route as initiumChannel } from '@/routes/theinitium/channel';
import { route as twitterUser } from '@/routes/twitter/user';
import { setKVNamespace } from '@/utils/cache/index.worker';
import { runInCacheNamespace } from '@/utils/cache/scope';
import { route as caixinWeekly } from './rsshub-caixin-weekly';
import { route as nytimesFulltext } from './rsshub-nyt';

const paths = new Set([
    '/anthropic/news', '/anthropic/engineering', '/anthropic/research',
    '/caixin/article', '/caixin/channel/weekly', '/infzm/hot',
    '/jike/topic/63579abb6724cc583b9bba9a', '/theinitium/channel/latest/zh-hant',
    '/nytimes/fulltext/homepage', '/nytimes/fulltext/theupshot', '/nytimes/fulltext/dealbook',
    '/twitter/user/AndrewYNg', '/twitter/user/karpathy', '/twitter/user/markgurman', '/twitter/user/mingchikuo',
]);
const routes = [
    ['anthropic',news], ['anthropic',engineering], ['anthropic',research],
    ['caixin',caixinArticle], ['caixin',caixinWeekly], ['infzm',infzmHot],
    ['jike',jikeTopic], ['nytimes',nytimesFulltext], ['theinitium',initiumChannel], ['twitter',twitterUser],
] as const;
const app = new Hono();
app.use(async (ctx, next) => {
    const params = new URL(ctx.req.url).searchParams;
    const invalid = [...params].some(([name,value]) =>
        params.getAll(name).length !== 1 ||
        !(name === 'format' && value === 'atom' ||
          name === 'limit' && /^[1-5]$/.test(value) ||
          name === 'fulltext' && value === 'true' && ctx.req.path.startsWith('/caixin/') ||
          name === 'filter_title' && value === '，' && ctx.req.path === '/twitter/user/mingchikuo'));
    if (ctx.req.method !== 'GET' || !paths.has(ctx.req.path) || params.get('format') !== 'atom' || invalid) {
        return ctx.body(null,404);
    }
    await next();
});
app.use(jsxRenderer(({ children }) => <>{children}</>, {docType:'<?xml version="1.0" encoding="UTF-8"?>',stream:{}}));
app.use(accessControl);
app.use(template);
app.use(header);
app.use(cache);
app.use(parameter);
for (const [namespace, route] of routes) app.get('/'+namespace+route.path, async ctx => {
    if (ctx.get('data')) return;
    const data = await runInCacheNamespace(namespace, () => route.handler(ctx));
    if (route === caixinArticle && ctx.req.query('fulltext') === 'true') {
        data.item = await Promise.all(data.item.slice(0,5).map(async item => {
            try {
                const text = item.link && await caixinFullText(item.link);
                return text ? {...item,description:text} : item;
            } catch {
                return item;
            }
        }));
    }
    ctx.set('data',data);
});
app.onError((_error,ctx) => ctx.body(null,503));
export default {
    fetch(request, env, ctx) {
        setConfig({...env,LOGGER_LEVEL:'silent',DEBUG_INFO:'false',REQUEST_RETRY:'0'});
        if (env.CACHE) setKVNamespace(env.CACHE);
        return app.fetch(request,env,ctx);
    },
};
