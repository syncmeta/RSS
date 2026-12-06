// Adapted from the user's rss-stack-dev Caixin channel route.
import { load } from 'cheerio';

import type { Route } from '@/types';
import cache from '@/utils/cache';
import got from '@/utils/got';
import { parseDate } from '@/utils/time';

import { parseArticle } from '@/routes/caixin/utils';
import { getFulltext } from '@/routes/caixin/utils-fulltext';

export const route: Route = {
    path: '/channel/weekly',
    categories: ['traditional-media'],
    example: '/caixin/channel/weekly',
    name: '财新周刊',
    maintainers: ['idealclover'],
    handler,
};

async function handler(ctx) {
    const url = 'https://weekly.caixin.com';
    const response = await got(url);
    const $ = load(response.data);
    const title = $('head title').text();

    // entity 对象在不同频道间字段顺序不一，且可能包含 `"propData":"{}"` 这类嵌套花括号，
    // 直接 JSON.parse 不稳健，这里只提取频道 id。
    const id = response.data.match(/var entity = \{[^}]*?"id":(\d+)/)?.[1];
    if (!id) {
        throw new Error('Cannot resolve Caixin Weekly channel id');
    }

    const {
        data: { datas: data },
    } = await got('https://gateway.caixin.com/api/extapi/homeInterface.jsp', {
        searchParams: {
            subject: id,
            type: 0,
            count: Number.parseInt(ctx.req.query('limit') ?? '5',10),
            picdim: '_266_177',
            start: 0,
        },
    });

    const list = data.map((item) => ({
        title: item.desc,
        description: item.summ,
        link: item.link.replace('http://', 'https://'),
        pubDate: parseDate(item.time,'YYYY-MM-DD HH:mm:ss','Asia/Shanghai'),
        category: item.keyword ? item.keyword.split(' ') : [],
        audio: item.audioUrl,
        audio_image_url: item.pict?.imgs?.[0]?.url,
    }));

    const fulltext = ctx.req.query('fulltext') === 'true';
    const items = await Promise.all(
        list.map((item) =>
            cache.tryGet(`caixin:channel:${fulltext ? 'full:' : ''}${item.link}`, async () => {
                const parsed = await parseArticle(item);
                if (fulltext) {
                    const authorizedFullText = await getFulltext(item.link).catch(() => undefined);
                    if (authorizedFullText) {
                        parsed.description = authorizedFullText;
                    }
                }
                return parsed;
            })
        )
    );

    return {
        title,
        link: url,
        description: '财新网 - 提供财经新闻及资讯服务',
        item: items,
    };
}
