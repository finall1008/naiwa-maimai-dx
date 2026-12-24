import { defineConfig, type Plugin } from 'vite';

const MAJDATA_UPSTREAM = 'https://majdata.net/api3/api/maichart';
const MAJDATA_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CHART_ID_RE = /^[0-9a-fA-F-]{8,64}$/;

function majdataDevProxyPlugin(): Plugin {
  return {
    name: 'majdata-dev-proxy',
    configureServer(server) {
      server.middlewares.use('/api/majdata', async (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          next();
          return;
        }
        try {
          const parsed = new URL(req.url || '/', 'http://127.0.0.1');
          const pathname = parsed.pathname;
          let targetUrl: string | null = null;

          if (pathname === '/list') {
            const sort = parsed.searchParams.get('sort') ?? 'timep';
            const page = parsed.searchParams.get('page') ?? '0';
            const search = parsed.searchParams.get('search') ?? '';
            const ranking = parsed.searchParams.get('ranking') === '1';
            if (ranking && !search.trim()) {
              targetUrl = `${MAJDATA_UPSTREAM}/list?isRanking=true&sort=${encodeURIComponent(sort || 'scorep')}`;
            } else {
              targetUrl = `${MAJDATA_UPSTREAM}/list?sort=${encodeURIComponent(sort)}&page=${encodeURIComponent(page)}&search=${encodeURIComponent(search)}`;
            }
          } else {
            const m = pathname.match(/^\/charts\/([^/]+)\/(summary|chart|track|image)$/);
            if (m && CHART_ID_RE.test(m[1])) {
              const [, chartId, asset] = m;
              if (asset === 'image' && parsed.searchParams.get('full') === '1') {
                targetUrl = `${MAJDATA_UPSTREAM}/${encodeURIComponent(chartId)}/image?fullImage=true`;
              } else {
                targetUrl = `${MAJDATA_UPSTREAM}/${encodeURIComponent(chartId)}/${asset}`;
              }
            }
          }

          if (!targetUrl) {
            res.statusCode = 404;
            res.end('Not Found');
            return;
          }

          const upstream = await fetch(targetUrl, {
            method: req.method,
            redirect: 'follow',
            headers: { 'User-Agent': MAJDATA_UA },
          });

          res.statusCode = upstream.status;
          const ct = upstream.headers.get('content-type');
          if (ct) res.setHeader('Content-Type', ct);
          const cc = upstream.headers.get('cache-control');
          if (cc) res.setHeader('Cache-Control', cc);
          if (req.method === 'HEAD') {
            res.end();
            return;
          }
          const buf = Buffer.from(await upstream.arrayBuffer());
          res.end(buf);
        } catch (err) {
          res.statusCode = 502;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ detail: String(err) }));
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [majdataDevProxyPlugin()],
  server: {
    host: '127.0.0.1',
    port: 5173,
  },
  build: {
    target: 'es2022',
  },
});
