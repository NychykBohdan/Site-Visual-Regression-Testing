// Локальний тестовий сайт з відомими змінами.
// Версія визначається за заголовком Host: localhost — «до змін» (v1), 127.0.0.1 — «після змін» (v2).
// Так референс і копію можна зняти з одного сервера: --base http://localhost:PORT і --base http://127.0.0.1:PORT.
//
// Сторінки:            v1                         v2 (127.0.0.1)
//   /                  без змін                   без змін                      -> OK
//   /about/            h1, нормальний макет       без h1, JS-помилка, бите зображення, горизонтальний overflow -> FAIL
//   /gone/             200                        404                           -> FAIL (статус)
//   /private/secret/   є в sitemap, але Disallow у robots.txt (discover має відкинути)
//   інше               404
// robots.txt -> /sitemap_index.xml -> /page-sitemap.xml.gz (gzip, з hreflang)
import http from 'node:http';
import zlib from 'node:zlib';

const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const page = ({ title, h1, body, extraHead = '' }) => `<!doctype html><html lang="uk"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><meta name="description" content="${title} — опис">${extraHead}
<style>body{margin:0;font:16px/1.5 sans-serif}header,footer{background:#234;color:#fff;padding:20px}main{padding:20px;min-height:400px}img{width:120px;height:80px;background:#ccc}</style></head>
<body><header><nav><a href="/">Головна</a> · <a href="/about/">Про нас</a> · <a href="/gone/">Архів</a></nav></header>
<main>${h1 ? `<h1>${h1}</h1>` : ''}${body}</main><footer>© Тестовий сайт</footer></body></html>`;

function render(path, v2) {
  switch (path) {
    case '/':
      return { status: 200, html: page({ title: 'Головна', h1: 'Ласкаво просимо', body: '<p>Головна сторінка тестового сайту.</p><img src="/img/a.png" alt="">' }) };
    case '/about/':
      return v2
        ? { status: 200, html: page({ title: 'Про нас', h1: null, extraHead: '<script>window.addEventListener("load",()=>{throw new Error("regression boom")})</script>',
            body: '<p>Сторінка про нас.</p><img src="/img/missing.png" alt=""><div style="width:3000px;height:20px;background:red">широкий блок</div>' }) }
        : { status: 200, html: page({ title: 'Про нас', h1: 'Про нас', body: '<p>Сторінка про нас.</p><img src="/img/a.png" alt="">' }) };
    case '/gone/':
      return v2 ? { status: 404, html: page({ title: 'Не знайдено', h1: '404', body: '' }) } : { status: 200, html: page({ title: 'Архів', h1: 'Архів', body: '<p>Старий розділ.</p>' }) };
    case '/private/secret/':
      return { status: 200, html: page({ title: 'Приватне', h1: 'Приватне', body: '' }) };
    default:
      return { status: 404, html: page({ title: 'Не знайдено', h1: '404', body: '<p>Сторінку не знайдено.</p>' }) };
  }
}

export function startSite() {
  const server = http.createServer((req, res) => {
    const host = req.headers.host;
    const v2 = host.startsWith('127.0.0.1');
    const origin = `http://${host}`;
    const url = new URL(req.url, origin);
    if (url.pathname === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end(`User-agent: *\nDisallow: /private/\n\nSitemap: ${origin}/sitemap_index.xml\n`);
    }
    if (url.pathname === '/sitemap_index.xml') {
      res.writeHead(200, { 'content-type': 'application/xml' });
      return res.end(`<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>${origin}/page-sitemap.xml.gz</loc></sitemap></sitemapindex>`);
    }
    if (url.pathname === '/page-sitemap.xml.gz') {
      const urls = ['/', '/about/', '/gone/', '/private/secret/'].map(p =>
        `<url><loc>${origin}${p}</loc><xhtml:link rel="alternate" hreflang="uk" href="${origin}${p}"/></url>`).join('');
      res.writeHead(200, { 'content-type': 'application/gzip' });
      return res.end(zlib.gzipSync(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">${urls}</urlset>`));
    }
    if (url.pathname === '/img/a.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(PNG_1PX); }
    const r = render(url.pathname, v2);
    res.writeHead(r.status, { 'content-type': 'text/html; charset=utf-8' });
    res.end(r.html);
  });
  // без адреси — слухає і IPv4, і IPv6 (localhost може резолвитись у ::1)
  return new Promise(resolve => server.listen(0, () => resolve({ port: server.address().port, close: () => new Promise(r => server.close(r)) })));
}
