import puppeteer from '@cloudflare/puppeteer';

export const linuxDoNews = 'https://linux.do/c/news/34.rss';

// Use the publisher's public RSS in Cloudflare's managed Chromium session.
export async function fetchLinuxDoNews(binding) {
  const browser = await puppeteer.launch(binding);
  try {
    const page = await browser.newPage();
    await page.setJavaScriptEnabled(false);
    const response = await page.goto(linuxDoNews,{waitUntil:'domcontentloaded',timeout:15000});
    if (!response || response.url()!==linuxDoNews || !response.ok()) {
      return new Response(null,{status:response?.status()===429 ? 429 : 403});
    }
    const body=await response.text();
    if (body.length>2*1024*1024 || !/^\s*(?:<\?xml[^>]*>\s*)?<rss(?:\s|>)/i.test(body)) {
      return new Response(null,{status:502});
    }
    return new Response(body,{headers:{'content-type':'application/rss+xml; charset=utf-8'}});
  } finally {
    await browser.close();
  }
}
