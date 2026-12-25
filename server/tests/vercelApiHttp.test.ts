import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createApp } from '../../server.ts';

interface VercelApiHttpTestResult {
  id: string;
  title: string;
  passed: boolean;
  error?: string;
}

interface HttpResponse {
  statusCode: number;
  body: string;
  headers: IncomingHttpHeaders;
}

function sendHttpRequest(
  port: number,
  route: string,
  method: string,
  payload?: Record<string, unknown>,
  extraHeaders: Record<string, string> = {}
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path: route,
        method,
        headers: {
          ...(payload ? { 'content-type': 'application/json' } : {}),
          ...extraHeaders,
        },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => { body += chunk; });
        res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body, headers: res.headers }));
      }
    );

    req.on('error', reject);
    if (payload) req.write(JSON.stringify(payload));
    req.end();
  });
}

export async function runVercelApiHttpTests(): Promise<{
  total: number;
  passed: number;
  failed: number;
  results: VercelApiHttpTestResult[];
}> {
  const results: VercelApiHttpTestResult[] = [];
  let server: Server | undefined;

  const check = async (id: string, title: string, test: () => Promise<void>) => {
    try {
      await test();
      results.push({ id, title, passed: true });
    } catch (error) {
      results.push({
        id,
        title,
        passed: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  try {
    server = createServer(createApp());
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', () => resolve());
    });

    const address = server.address();
    assert.ok(address && typeof address !== 'string', 'Temporary HTTP server must bind to an ephemeral TCP port.');
    const port = address.port;

    await check('VERCEL-HTTP-01', 'GET /api/health returns HTTP 200', async () => {
      const response = await sendHttpRequest(port, '/api/health', 'GET');
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(JSON.parse(response.body).status, 'ok');
    });

    await check('VERCEL-HTTP-02', 'Membership verification rejects missing credentials with HTTP 401', async () => {
      const response = await sendHttpRequest(port, '/api/tenant/verify-membership', 'POST', {});
      assert.equal(response.statusCode, 401, response.body);
    });

    await check('VERCEL-HTTP-03', 'Lease issuance rejects missing credentials with HTTP 401', async () => {
      const response = await sendHttpRequest(port, '/api/tenant/issue-lease', 'POST', {});
      assert.equal(response.statusCode, 401, response.body);
    });

    await check('VERCEL-HTTP-04', 'Membership verification rejects an invalid token with HTTP 401', async () => {
      const response = await sendHttpRequest(port, '/api/tenant/verify-membership', 'POST', {
        idToken: 'not-a-valid-firebase-token',
        organizationId: 'org-vercel-http-test',
      });
      assert.equal(response.statusCode, 401, response.body);
    });

    await check('VERCEL-HTTP-05', 'Lease issuance rejects an invalid token with HTTP 401', async () => {
      const response = await sendHttpRequest(port, '/api/tenant/issue-lease', 'POST', {
        idToken: 'not-a-valid-firebase-token',
        organizationId: 'org-vercel-http-test',
      });
      assert.equal(response.statusCode, 401, response.body);
    });


    await check('HIGH-03-CSP-01', 'Production CSP allows required Firebase and Google Drive endpoints without unsafe-eval', async () => {
      const previousNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        const response = await sendHttpRequest(port, '/api/health', 'GET');
        assert.equal(response.statusCode, 200, response.body);
        const cspHeader = response.headers['content-security-policy'];
        const csp = Array.isArray(cspHeader) ? cspHeader.join(' ') : cspHeader;
        assert.equal(typeof csp, 'string', 'Content-Security-Policy header must be present.');
        for (const domain of [
          'https://firestore.googleapis.com',
          'https://identitytoolkit.googleapis.com',
          'https://securetoken.googleapis.com',
          'https://www.googleapis.com',
          'https://oauth2.googleapis.com',
        ]) {
          assert.ok(csp!.includes(domain), `CSP connect-src must include ${domain}`);
        }
        const scriptSrc = csp!.split(';').find((directive) => directive.trim().startsWith('script-src'));
        assert.ok(scriptSrc, 'CSP script-src directive must be present.');
        assert.ok(!scriptSrc!.includes("'unsafe-eval'"), 'Production script-src must not contain unsafe-eval.');
      } finally {
        if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = previousNodeEnv;
      }
    });

    await check('HIGH-04-OCR-01', 'Unauthenticated OCR burst is rejected with 401 before concurrency slots are consumed', async () => {
      const responses = await Promise.all(
        Array.from({ length: 12 }, () => sendHttpRequest(port, '/api/ocr/analyze', 'POST', {}))
      );
      assert.ok(
        responses.every((response) => response.statusCode === 401),
        `Every unauthenticated OCR request must return 401; received: ${responses.map((r) => r.statusCode).join(', ')}`
      );
    });

    await check('HIGH-04-AI-01', 'Unauthenticated AI burst is rejected with 401 before concurrency slots are consumed', async () => {
      const responses = await Promise.all(
        Array.from({ length: 16 }, () => sendHttpRequest(port, '/api/ai/chat', 'POST', {}))
      );
      assert.ok(
        responses.every((response) => response.statusCode === 401),
        `Every unauthenticated AI request must return 401; received: ${responses.map((r) => r.statusCode).join(', ')}`
      );
    });

    await check('VERCEL-HTTP-06', 'Importing server.ts with VERCEL=1 never opens an HTTP listener', async () => {
      const serverPath = path.resolve(process.cwd(), 'server.ts');
      const moduleUrl = pathToFileURL(serverPath).href;
      const childScript = `
        import net from 'node:net';
        let listenCalls = 0;
        const originalListen = net.Server.prototype.listen;
        net.Server.prototype.listen = function (...args) {
          listenCalls += 1;
          return originalListen.apply(this, args);
        };
        process.argv[1] = ${JSON.stringify(serverPath)};
        await import(${JSON.stringify(moduleUrl)});
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (listenCalls !== 0) {
          console.error('Unexpected server.listen() call count:', listenCalls);
          process.exitCode = 17;
        }
      `;
      const child = spawnSync(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', childScript],
        {
          cwd: process.cwd(),
          encoding: 'utf8',
          timeout: 15000,
          env: {
            ...process.env,
            VERCEL: '1',
            VITEST: '',
            NODE_TEST_CONTEXT: '',
          },
        }
      );
      assert.equal(child.error, undefined, child.error?.message);
      assert.equal(child.status, 0, `Child process failed. stdout: ${child.stdout}\nstderr: ${child.stderr}`);
    });
  } finally {
    if (server?.listening) {
      await new Promise<void>((resolve, reject) => {
        server!.close((error) => error ? reject(error) : resolve());
      });
    }
  }

  const passed = results.filter((result) => result.passed).length;
  return {
    total: results.length,
    passed,
    failed: results.length - passed,
    results,
  };
}
