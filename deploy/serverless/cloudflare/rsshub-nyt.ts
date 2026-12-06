// Adapted from the user's rss-stack-dev RSSHub full-text route.
import { createHash } from 'node:crypto';

import type { Data, DataItem, Route } from '@/types';
import { ViewType } from '@/types';
import cache from '@/utils/cache';
import ofetch from '@/utils/ofetch';
import { parseDate } from '@/utils/time';
import parser from '@/utils/rss-parser';

// The `nyt-token` is a static public key shipped to every NYT web client. It rotates
// occasionally; override with the NYT_TOKEN env var when it does.
const NYT_TOKEN =
    'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAs+/oUCTBmD/cLdmcecrnBMHiU/pxQCn2DDyaPKUOXxi4p0uUSZQzsuq1pJ1m5z1i0YGPd1U1OeGHAChWtqoxC7bFMCXcwnE1oyui9G1uobgpm1GdhtwkR7ta7akVTcsF8zxiXx7DNXIPd2nIJFH83rmkZueKrC4JVaNzjvD+Z03piLn5bHWU6+w+rA+kyJtGgZNTXKyPh6EC6o5N+rknNMG5+CdTq35p8f99WjFawSvYgP9V64kgckbTbtdJ6YhVP58TnuYgr12urtwnIqWP9KSJ1e5vmgf3tunMqWNm6+AnsqNj8mCLdCuc5cEB74CwUeQcP2HQQmbCddBy2y0mEwIDAQAB';

const SAMIZDAT = 'https://samizdat-graphql.nytimes.com/graphql/v2';

interface Section {
    title: string;
    url: string;
}

const sections: Record<string, Section> = {
    homepage: { title: 'Home Page', url: 'https://rss.nytimes.com/services/xml/rss/nyt/HomePage.xml' },
    theupshot: { title: 'The Upshot', url: 'https://rss.nytimes.com/services/xml/rss/nyt/Upshot.xml' },
    dealbook: { title: 'DealBook', url: 'https://rss.nytimes.com/services/xml/rss/nyt/DealBook.xml' },
};

// Fetch a single article's full text from NYT's samizdat GraphQL gateway (Varnish,
// no DataDome). Uses open Automatic Persisted Queries: we supply our own query text
// plus its sha256, so we never depend on NYT's rotating persisted-query hashes.
async function fetchArticle(url: string, cookie: string): Promise<{ headline?: string; author?: string; pubDate?: string; html?: string } | null> {
    const query = `query{article(id:${JSON.stringify(url)}){__typename ... on Article{headline{default} summary firstPublished bylines{renderedRepresentation} body{content{__typename ... on ParagraphBlock{content{__typename ... on TextInline{text}}} ... on HeaderBasicBlock{headline{__typename ... on Heading2Block{content{__typename ... on TextInline{text}}} ... on Heading3Block{content{__typename ... on TextInline{text}}}}} ... on ImageBlock{media{__typename ... on Image{caption{text} crops(renditionNames:["articleLarge"]){renditions{url}}}}}}}}}}`;
    const sha256Hash = createHash('sha256').update(query).digest('hex');

    let data;
    try {
        data = await ofetch(SAMIZDAT, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'nyt-token': NYT_TOKEN,
                'nyt-app-type': 'project-vi',
                'nyt-app-version': '0.0.5',
                origin: 'https://www.nytimes.com',
                referer: 'https://www.nytimes.com/',
                cookie,
            },
            body: { query, extensions: { persistedQuery: { version: 1, sha256Hash } } },
        });
    } catch {
        return null;
    }

    const article = data?.data?.article;
    if (!article || article.__typename !== 'Article') {
        return null;
    }

    const textOf = (block) => (block?.content ?? []).filter((n) => n.__typename === 'TextInline').map((n) => n.text).join('');

    const escape = (value: string) => value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
    const parts: string[] = [];
    for (const block of article.body?.content ?? []) {
        switch (block.__typename) {
            case 'ParagraphBlock': {
                const t = textOf(block);
                if (t) {
                    parts.push(`<p>${escape(t)}</p>`);
                }
                break;
            }
            case 'HeaderBasicBlock': {
                const t = textOf(block.headline);
                if (t) {
                    parts.push(`<h2>${escape(t)}</h2>`);
                }
                break;
            }
            case 'ImageBlock': {
                const media = block.media;
                const src = media?.crops?.[0]?.renditions?.[0]?.url;
                if (src) {
                    const caption = media?.caption?.text ?? '';
                    parts.push(`<figure><img src="${escape(src)}">${caption ? `<figcaption>${escape(caption)}</figcaption>` : ''}</figure>`);
                }
                break;
            }
            default:
                break;
        }
    }

    return {
        headline: article.headline?.default,
        author: (article.bylines ?? []).map((b) => b.renderedRepresentation).join('; ') || undefined,
        pubDate: article.firstPublished,
        html: parts.join(''),
    };
}

async function handler(ctx): Promise<Data> {
    const key = (ctx.req.param('section') || '').toLowerCase();
    const section = sections[key];
    if (!section) {
        throw new Error(`Unknown NYT section "${key}". Available: ${Object.keys(sections).join(', ')}`);
    }
    const limit = Number.parseInt(ctx.req.query('limit') ?? '5', 10);
    const cookie = ctx.env.NYT_S_COOKIE;
    if (!cookie) throw new Error('NYT subscriber credential required');

    const feed = await parser.parseURL(section.url);
    const candidates = feed.items.flatMap((item) => {
        if (!item.link) return [];
        const url = new URL(item.link);
        if (url.origin !== 'https://www.nytimes.com' ||
            !/^\/\d{4}\/\d{2}\/\d{2}\/[^?#]+\.html$/.test(url.pathname)) return [];
        return [{url:url.origin+url.pathname,title:item.title,pubDate:item.pubDate,author:item.creator || item['dc:creator']}];
    }).slice(0,limit);

    // Step 2: fetch full text per article (cached). Cache the article object (never
    // null, so the tryGet return type stays a Record) and build the item afterwards.
    const items = (
        await Promise.all(
            candidates.map(async (c) => {
                const article = (await cache.tryGet(`nytimes:fulltext:${c.url}`, async () => (await fetchArticle(c.url,cookie)) ?? {})) as {
                    headline?: string;
                    author?: string;
                    pubDate?: string;
                    html?: string;
                };
                if (!article?.html) {
                    return null;
                }
                return {
                    title: c.title || article.headline || c.url,
                    link: c.url,
                    description: article.html,
                    author: c.author || article.author,
                    pubDate: parseDate(c.pubDate || article.pubDate || ''),
                } as DataItem;
            })
        )
    ).filter((item): item is DataItem => Boolean(item));

    return {
        title: `NYT · ${section.title} (full text)`,
        link: 'https://www.nytimes.com',
        description: `The New York Times ${section.title} — full-text articles`,
        item: items,
    };
}

export const route: Route = {
    path: '/fulltext/:section',
    categories: ['traditional-media'],
    view: ViewType.Articles,
    example: '/nytimes/fulltext/homepage',
    parameters: {
        section: {
            description: 'NYT section',
            options: Object.entries(sections).map(([value, s]) => ({ value, label: s.title })),
        },
    },
    features: {
        requireConfig: [
            { name: 'NYT_S_COOKIE', optional: false, description: 'NYT subscriber cookie (at least the `NYT-S=...` value) used to unlock paywalled full text via the samizdat GraphQL gateway.' },
        ],
        requirePuppeteer: false,
        antiCrawler: false,
        supportBT: false,
        supportPodcast: false,
        supportScihub: false,
    },
    name: 'Full-text sections',
    maintainers: [],
    handler,
    description: 'Full-text NYT section feeds for the configured subscriber.',
};
