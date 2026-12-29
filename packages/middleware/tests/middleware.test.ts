import { test } from 'node:test';
import assert from 'node:assert';
import { withTrafficPulse } from '../src/nextjs';
import { createTrafficPulseMiddleware } from '../src/express';
import { trafficPulseWorker } from '../src/cloudflare';
import { dispatchEventWithRetry } from '../src/dispatch';

test('Next.js Middleware - Classifies requests, triggers hook, and registers waitUntil', async () => {
  let classifiedResult: any = null;
  let waitUntilRegistered = false;

  const mw = withTrafficPulse({
    siteId: 'site_next_01',
    apiKey: 'tp_live_testkey',
    apiHost: 'http://127.0.0.1:59999',
    timeoutMs: 50,
    maxRetries: 0,
    onClassified: (_req, classification) => {
      classifiedResult = classification;
      if (classification.category === 'generic_bot') {
        return new Response('Blocked', { status: 403 });
      }
    },
  });

  // 1. Bypass static route
  const staticReq = new Request('https://example.com/_next/static/chunk.js');
  const staticRes = await mw(staticReq);
  assert.strictEqual(staticRes, undefined);
  assert.ok(!classifiedResult);

  // 2. Classify bot request
  const botReq = new Request('https://example.com/api/data', {
    headers: { 'user-agent': 'curl/8.4.0' },
  });
  const botRes = await mw(botReq);
  assert.ok(botRes);
  assert.strictEqual(botRes.status, 403);
  const result: any = classifiedResult;
  assert.ok(result);
  assert.strictEqual(result.category, 'generic_bot');
  assert.strictEqual(result.actorType, 'automation_tool');

  // 3. Verify event.waitUntil is invoked for non-blocked requests on Edge runtime
  const allowedReq = new Request('https://example.com/home', {
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/128.0',
      'accept-language': 'en-US,en;q=0.9',
    },
  });
  await mw(allowedReq, {
    waitUntil: (p: Promise<unknown>) => {
      waitUntilRegistered = p instanceof Promise;
    },
  });
  assert.strictEqual(waitUntilRegistered, true, 'Next.js middleware must register dispatch promise with event.waitUntil');
});

test('Express Middleware - Attaches classification to request and sets response headers', () => {
  const mw = createTrafficPulseMiddleware({
    siteId: 'site_exp_01',
    apiKey: 'tp_live_expkey',
    trustForwardedFor: true,
  });

  const req: any = {
    method: 'GET',
    url: '/blog/agentic-web',
    headers: {
      'user-agent': 'Mozilla/5.0 AppleWebKit/537.36 (compatible; GPTBot/1.2; +https://openai.com/gptbot)',
      'x-forwarded-for': '74.7.227.10', // inside OpenAI's published GPTBot ranges
    },
  };

  const headersSet: Record<string, string> = {};
  const res: any = {
    setHeader: (name: string, val: string) => {
      headersSet[name] = val;
    },
  };

  let nextCalled = false;
  mw(req, res, () => {
    nextCalled = true;
  });

  assert.strictEqual(nextCalled, true);
  assert.ok(req.trafficPulse);
  assert.strictEqual(req.trafficPulse.actorType, 'ai_crawler');
  assert.strictEqual(req.trafficPulse.category, 'llm_training');
  assert.strictEqual(headersSet['X-TrafficPulse-Category'], 'llm_training');
  assert.strictEqual(headersSet['X-TrafficPulse-ActorType'], 'ai_crawler');
  assert.strictEqual(headersSet['X-TrafficPulse-Verification'], 'verified');
  assert.strictEqual(headersSet['X-TrafficPulse-Bot'], 'GPTBot');
});

test('Express Middleware - Ignores spoofed X-Forwarded-For by default', () => {
  const mw = createTrafficPulseMiddleware({ siteId: 'site_exp_02' });
  const req: any = {
    method: 'GET',
    url: '/',
    socket: { remoteAddress: '198.51.100.7' },
    headers: {
      'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'x-forwarded-for': '66.249.66.1',
    },
  };
  const headersSet: Record<string, string> = {};
  mw(req, { setHeader: (n: string, v: string) => (headersSet[n] = v) }, () => {});
  assert.notStrictEqual(headersSet['X-TrafficPulse-Verification'], 'verified');
});

test('Cloudflare Worker Wrapper - Executes fetch handler with headers and classification', async () => {
  const handler = async (request: Request) => {
    return new Response('Hello Edge', { status: 200 });
  };

  const worker = trafficPulseWorker(handler, {
    siteId: 'site_cf_01',
    apiKey: 'tp_live_cfkey',
  });

  const req = new Request('https://cf-worker.test/docs', {
    headers: {
      'user-agent': 'Mozilla/5.0 (compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)',
      'cf-connecting-ip': '18.97.9.100',
    },
  });

  const res = await worker(req, {}, { waitUntil: () => {} });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('X-TrafficPulse-Category'), 'ai_agent');
  assert.strictEqual(res.headers.get('X-TrafficPulse-ActorType'), 'ai_agent');
  assert.strictEqual(res.headers.get('X-TrafficPulse-Verification'), 'verified');
  assert.strictEqual(res.headers.get('X-TrafficPulse-Bot'), 'PerplexityBot');
});

test('Resilience - Next.js Middleware fails open when ingestion backend is offline', async () => {
  const mw = withTrafficPulse({
    siteId: 'site_offline_01',
    apiHost: 'http://127.0.0.1:59999', // Non-existent offline port
    timeoutMs: 100,
    maxRetries: 1,
  });

  const req = new Request('https://example.com/checkout');
  // Must execute without throwing and return undefined to allow Next.js routing to proceed
  const res = await mw(req);
  assert.strictEqual(res, undefined);
});

test('Resilience - Next.js Middleware fails open when onClassified hook throws', async () => {
  const mw = withTrafficPulse({
    siteId: 'site_throw_01',
    onClassified: () => {
      throw new Error('Unexpected crash in user hook');
    },
  });

  const req = new Request('https://example.com/products');
  const res = await mw(req);
  // Must not throw or return a 500 Response: request is allowed through
  assert.strictEqual(res, undefined);
});

test('Resilience - Express Middleware fails open when backend is offline or hook throws', () => {
  const mw = createTrafficPulseMiddleware({
    siteId: 'site_exp_fail',
    apiHost: 'http://127.0.0.1:59999',
    timeoutMs: 100,
    maxRetries: 1,
    onClassified: () => {
      throw new Error('Hook failure');
    },
  });

  const req: any = {
    method: 'GET',
    url: '/home',
    headers: {},
  };
  const res: any = {
    setHeader: () => {},
  };

  let nextCalled = false;
  mw(req, res, () => {
    nextCalled = true;
  });

  assert.strictEqual(nextCalled, true, 'next() must be called even on failure');
});

test('Resilience - Dispatch utility terminates cleanly on network connection refusal', async () => {
  let completed = false;
  await dispatchEventWithRetry({
    apiHost: 'http://127.0.0.1:59999',
    siteId: 'test_site',
    payload: { idempotencyKey: 'mw_test_retry' },
    timeoutMs: 50,
    maxRetries: 1,
  });
  completed = true;
  assert.strictEqual(completed, true, 'Dispatch utility must resolve without throwing');
});

test('pickVisitorHeaders forwards the allowlisted headers and drops everything else', async () => {
  const { pickVisitorHeaders } = await import('../src/dispatch');
  const source: Record<string, string | string[]> = {
    'accept': 'text/html',
    'accept-language': 'en-US',
    'sec-ch-ua': '"Chromium";v="128"',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
    'signature-agent': '"https://agent.example"',
    'cookie': 'session=secret',
    'authorization': 'Bearer secret',
    'x-custom': 'nope',
    'via': ['1.1 proxy-a', '1.1 proxy-b'],
  };
  const out = pickVisitorHeaders((n) => source[n]);
  assert.strictEqual(out['sec-fetch-mode'], 'navigate');
  assert.strictEqual(out['sec-ch-ua-platform'], '"Windows"');
  assert.strictEqual(out['signature-agent'], '"https://agent.example"');
  assert.strictEqual(out['via'], '1.1 proxy-a, 1.1 proxy-b');
  assert.strictEqual(out['cookie'], undefined);
  assert.strictEqual(out['authorization'], undefined);
  assert.strictEqual(out['x-custom'], undefined);

  const long = pickVisitorHeaders((n) => (n === 'accept' ? 'a'.repeat(2000) : undefined));
  assert.strictEqual(long['accept'].length, 512);
});

test('pickUtmSource reads only utm_source from the URL', async () => {
  const { pickUtmSource } = await import('../src/dispatch');
  assert.strictEqual(pickUtmSource('https://example.com/a?utm_source=chatgpt.com&token=abc'), 'chatgpt.com');
  assert.strictEqual(pickUtmSource('/a?utm_source=perplexity'), 'perplexity');
  assert.strictEqual(pickUtmSource('/a?ref=x'), undefined);
  assert.strictEqual(pickUtmSource(undefined), undefined);
});

test('Cloudflare Worker sends edge evidence from request.cf and drops visitor-supplied tp-* headers', async () => {
  const { createServer } = await import('node:http');
  let received: any = null;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      received = JSON.parse(body);
      res.writeHead(201).end('{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  try {
    const worker = trafficPulseWorker(async () => new Response('ok'), {
      siteId: 'site_cf_edge',
      apiKey: 'tp_live_cfkey',
      apiHost: `http://127.0.0.1:${port}`,
      maxRetries: 0,
    });
    const req = new Request('https://cf-worker.test/docs', {
      headers: { 'user-agent': 'curl/8.4.0', 'tp-ja4': 't13d1516h2_aaaaaaaaaaaa_bbbbbbbbbbbb', 'tp-edge': 'fastly' },
    });
    Object.defineProperty(req, 'cf', {
      value: { tlsVersion: 'TLSv1.3', httpProtocol: 'HTTP/2', botManagement: { ja4: 't13d1516h2_8daaf6152771_b0da82dd1658' } },
    });
    let pending: Promise<unknown> = Promise.resolve();
    await worker(req, {}, { waitUntil: (p: Promise<unknown>) => (pending = p) });
    await pending;
    const h = received.visitorHeaders;
    assert.strictEqual(h['tp-edge'], 'cloudflare');
    assert.strictEqual(h['tp-ja4'], 't13d1516h2_8daaf6152771_b0da82dd1658');
    assert.strictEqual(h['tp-tls-version'], '1.3');
    assert.strictEqual(h['tp-alpn'], 'h2');
  } finally {
    server.close();
  }
});

async function captureIngest(run: (apiHost: string) => Promise<void> | void): Promise<any> {
  const { createServer } = await import('node:http');
  let resolveBody: (v: any) => void = () => {};
  const got = new Promise<any>((r) => (resolveBody = r));
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.writeHead(201).end('{}');
      resolveBody(JSON.parse(body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  try {
    await run(`http://127.0.0.1:${port}`);
    return await Promise.race([got, new Promise((_r, rej) => setTimeout(() => rej(new Error('no event received')), 3000))]);
  } finally {
    server.close();
  }
}

const EDGE_REQUEST_HEADERS = {
  'user-agent': 'curl/8.4.0',
  'tp-edge': 'fastly',
  'tp-ja4': 't13d1516h2_8daaf6152771_b0da82dd1658',
  accept: '*/*',
};

test('Express middleware drops tp-* edge headers unless trustEdgeHeaders is on', async () => {
  for (const trust of [false, true]) {
    const body = await captureIngest((apiHost) => {
      const mw = createTrafficPulseMiddleware({ siteId: 'site_exp_edge', apiKey: 'k', apiHost, maxRetries: 0, trustEdgeHeaders: trust });
      mw({ method: 'GET', url: '/x', socket: { remoteAddress: '198.51.100.7' }, headers: { ...EDGE_REQUEST_HEADERS } }, { setHeader: () => {} }, () => {});
    });
    assert.strictEqual(body.visitorHeaders.accept, '*/*');
    assert.strictEqual(body.visitorHeaders['tp-ja4'], trust ? EDGE_REQUEST_HEADERS['tp-ja4'] : undefined, `trust=${trust}`);
    assert.strictEqual(body.visitorHeaders['tp-edge'], trust ? 'fastly' : undefined);
  }
});

test('Next.js middleware drops tp-* edge headers unless trustEdgeHeaders is on', async () => {
  for (const trust of [false, true]) {
    const body = await captureIngest(async (apiHost) => {
      const mw = withTrafficPulse({ siteId: 'site_next_edge', apiKey: 'k', apiHost, maxRetries: 0, trustEdgeHeaders: trust });
      await mw(new Request('https://example.com/x', { headers: { ...EDGE_REQUEST_HEADERS } }), { waitUntil: () => {} });
    });
    assert.strictEqual(body.visitorHeaders['tp-ja4'], trust ? EDGE_REQUEST_HEADERS['tp-ja4'] : undefined, `trust=${trust}`);
  }
});

test('Cloudflare worker returns 101 WebSocket responses unmodified', async () => {
  const { trafficPulseWorker } = await import('../src/cloudflare');
  const upgrade = { status: 101, headers: new Headers() } as Response;
  const wrapped = trafficPulseWorker(
    async () => upgrade,
    { siteId: 'site_cf_ws', apiKey: 'k' }
  );
  const res = await wrapped(new Request('https://example.com/ws'), {}, {});
  assert.strictEqual(res, upgrade);
});

test('Express middleware calls next() once even when onClassified throws', () => {
  let calls = 0;
  const mw = createTrafficPulseMiddleware({
    siteId: 'site_exp_once',
    onClassified: () => {
      throw new Error('boom');
    },
  });
  mw(
    { method: 'GET', url: '/x', socket: { remoteAddress: '198.51.100.7' }, headers: { 'user-agent': 'curl/8.4.0' } },
    { setHeader: () => {} },
    () => {
      calls++;
    }
  );
  assert.strictEqual(calls, 1);
});
