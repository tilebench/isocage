// SPDX-License-Identifier: Apache-2.0
import { ClientRequest, createServer, IncomingMessage, request, RequestOptions, Server } from 'http';
import { request as httpsRequest } from 'https';
import { AddressInfo } from 'net';
import { join } from 'path';
import { Worker } from 'worker_threads';
import { DEFAULT_BLOCKED_RANGES, IsolatePool, PoolOptions, poolWorkerData } from './index';

// Plain JavaScript: the worker's runtime, and what it exports to test.
const runtime = require('./worker-runtime.js');

/** isocage's egress guard: a script's HTTP calls, made in the worker, reach no blocked address. */
describe('isocage: egress', () => {
  let server: Server;
  let port: number;

  beforeAll(async () => {
    // Required here, the runtime has no workerData and so no list (it refuses every address); a pool's worker is given one.
    runtime.internals.useInternalRanges(DEFAULT_BLOCKED_RANGES);
    server = createServer((incoming, response) => {
      if (incoming.url === '/metadata') {
        response.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' }).end();
      } else if (incoming.url === '/away') {
        response.writeHead(302, { location: `http://127.0.0.2:${port}/` }).end();
      } else if (incoming.url === '/slow') {
        setTimeout(() => response.writeHead(200).end(), 1000);
      } else {
        response.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ method: incoming.method }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  // Here 127.0.0.1 stands for an outside address and 127.0.0.2 for a blocked one.
  const onlyLoopbackTwoIsInternal = (address: string): boolean => address === '127.0.0.2';

  describe("a script's HTTP call", () => {
    it('returns status, headers and data', async () => {
      const { response } = await runtime.internals.httpRequest(
        { method: 'post', url: `http://127.0.0.1:${port}/`, data: { a: 1 } },
        onlyLoopbackTwoIsInternal,
      );
      expect(response).toMatchObject({ status: 201, data: { method: 'POST' } });
      expect(response.headers['content-type']).toBe('application/json');
    });

    it('is refused a blocked address, by number, by name and on a redirect', async () => {
      const refused = async (url: string, isInternal = onlyLoopbackTwoIsInternal) => {
        const { response, error } = await runtime.internals.httpRequest({ url }, isInternal);
        return error ? `${error.code} ${error.message}` : `reached ${response.status}`;
      };
      expect(await refused(`http://127.0.0.2:${port}/`)).toBe('EINTERNALADDRESS 127.0.0.2 is an internal address, which a script may not reach');
      expect(await refused(`http://127.0.0.1:${port}/away`)).toMatch(/127\.0\.0\.2 is an internal address/);
      expect(await refused(`http://localhost:${port}/`, (address) => address === '127.0.0.1' || address === '::1')).toMatch(
        /^EINTERNALADDRESS localhost \((127\.0\.0\.1|::1)\) is an internal address/,
      );
      // IPv4 written as IPv6, which the URL writes in hex: checked as IPv4.
      expect(await refused(`http://[::ffff:127.0.0.1]:${port}/`, runtime.isInternalAddress)).toMatch(/^EINTERNALADDRESS ::ffff:7f00:1 is an internal/);
    });

    it('goes direct, whatever proxy the process is set to use', async () => {
      let proxied = 0;
      const proxy = createServer((_request, response) => {
        proxied++;
        response.writeHead(502).end();
      });
      await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
      const saved = process.env.http_proxy;
      process.env.http_proxy = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
      try {
        const { response } = await runtime.internals.httpRequest({ url: `http://127.0.0.1:${port}/` }, onlyLoopbackTwoIsInternal);
        expect(response.status).toBe(201);
        expect(proxied).toBe(0);
      } finally {
        process.env.http_proxy = saved;
        if (saved === undefined) delete process.env.http_proxy;
        proxy.close();
      }
    });

    it("outlasts neither its run's timeout nor its own", async () => {
      const slow = { url: `http://127.0.0.1:${port}/slow`, timeout: 5000 };
      const { error } = await runtime.internals.httpRequest(slow, onlyLoopbackTwoIsInternal, 100);
      expect(error.message).toMatch(/timeout of 100ms exceeded/);
      const { response } = await runtime.internals.httpRequest(slow, onlyLoopbackTwoIsInternal, 5000);
      expect(response.status).toBe(200);
    });

    it('is refused other protocols', async () => {
      const { error } = await runtime.internals.httpRequest({ url: 'file:///etc/passwd' }, () => false);
      expect(error.message).toMatch(/http and https addresses only/);
    });
  });

  describe("the host's agents", () => {
    const attempt = (send: (options: RequestOptions, callback: (response: IncomingMessage) => void) => ClientRequest, options: RequestOptions) =>
      new Promise<string>((resolve) => {
        send(options, (response) => resolve(response.resume() && 'reached'))
          .on('error', (error: NodeJS.ErrnoException) => resolve(`${error.code} ${error.message}`))
          .end();
      });

    it('refuse a local socket, a blocked address over https too, and with a new agent of their kind', async () => {
      const agents = runtime.guardedAgents(onlyLoopbackTwoIsInternal, () => undefined);
      expect(await attempt(request, { socketPath: '/var/run/docker.sock', agent: agents.http })).toMatch(/^EINTERNALADDRESS \/var\/run\/docker\.sock/);
      expect(await attempt(httpsRequest, { host: '127.0.0.2', port: port, agent: agents.https })).toMatch(/^EINTERNALADDRESS 127\.0\.0\.2/);
      // What a request made with `agent: false` is given.
      expect(await attempt(request, { host: '127.0.0.2', port: port, agent: new agents.http.constructor() })).toMatch(/^EINTERNALADDRESS 127\.0\.0\.2/);
      expect(await attempt(request, { host: '127.0.0.1', port: port, path: '/', agent: agents.http })).toBe('reached');
    });

    it('let through the one address the host exempts, at its port alone', async () => {
      const agents = runtime.guardedAgents(() => true, () => ({ host: '127.0.0.1', port }));
      expect(await attempt(request, { host: '127.0.0.1', port, path: '/', agent: agents.http })).toBe('reached');
      expect(await attempt(request, { host: '127.0.0.1', port: port + 1, path: '/', agent: agents.http })).toMatch(/^EINTERNALADDRESS 127\.0\.0\.1/);
    });
  });

  describe('the blocked ranges', () => {
    it.each([
      ['127.0.0.1', true],
      ['10.1.2.3', true],
      ['172.20.0.5', true],
      ['192.168.1.1', true],
      ['169.254.169.254', true],
      ['100.64.0.1', true],
      ['::1', true],
      ['::ffff:127.0.0.1', true],
      ['::ffff:169.254.169.254', true],
      ['::ffff:8.8.8.8', false],
      ['fd00:ec2::254', true],
      ['fe80::1', true],
      ['8.8.8.8', false],
      ['2a00:1450:4001::200e', false],
    ])('take %s as blocked: %s', (address, internal) => {
      expect(runtime.isInternalAddress(address)).toBe(internal);
    });

    // Every default range, pinned as the first and last address inside it and the first one outside on each side,
    // written out here and not read from the list: a range taken out, narrowed or moved fails here.
    it.each([
      ['0.0.0.0', '0.255.255.255', '1.0.0.0', undefined],
      ['10.0.0.0', '10.255.255.255', '11.0.0.0', '9.255.255.255'],
      ['100.64.0.0', '100.127.255.255', '100.128.0.0', '100.63.255.255'],
      ['127.0.0.0', '127.255.255.255', '128.0.0.0', '126.255.255.255'],
      ['169.254.0.0', '169.254.255.255', '169.255.0.0', '169.253.255.255'],
      ['172.16.0.0', '172.31.255.255', '172.32.0.0', '172.15.255.255'],
      ['192.0.0.0', '192.0.0.255', '192.0.1.0', '191.255.255.255'],
      ['192.168.0.0', '192.168.255.255', '192.169.0.0', '192.167.255.255'],
      ['198.18.0.0', '198.19.255.255', '198.20.0.0', '198.17.255.255'],
      ['224.0.0.0', '255.255.255.255', undefined, '223.255.255.255'],
      ['::', '::', '::2', undefined],
      ['::1', '::1', '::2', undefined],
      ['64:ff9b::', '64:ff9b::ffff:ffff', '64:ff9b:0:1::', '64:ff9a:ffff:ffff:ffff:ffff:ffff:ffff'],
      ['fc00::', 'fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'fe00::', 'fbff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
      ['fe80::', 'febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'fec0::', 'fe7f:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
      ['ff00::', 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', undefined, 'feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
    ])('block %s to %s and nothing beside it (%s, %s)', (first, last, after, before) => {
      expect(runtime.isInternalAddress(first)).toBe(true);
      expect(runtime.isInternalAddress(last)).toBe(true);
      for (const outside of [after, before]) {
        if (outside !== undefined) expect(runtime.isInternalAddress(outside)).toBe(false);
      }
    });

    it('block every address when none were given, and only those of a list given again', () => {
      try {
        for (const none of [undefined, [], 'not a list']) {
          runtime.internals.useInternalRanges(none);
          expect(runtime.isInternalAddress('8.8.8.8')).toBe(true);
          expect(runtime.isInternalAddress('2606:4700::1111')).toBe(true);
          expect(runtime.isInternalAddress('10.0.0.1')).toBe(true);
        }
        runtime.internals.useInternalRanges([['10.0.0.0', 8, 'ipv4']]);
        expect(runtime.isInternalAddress('10.0.0.1')).toBe(true);
        expect(runtime.isInternalAddress('127.0.0.1')).toBe(false);
      } finally {
        runtime.internals.useInternalRanges(DEFAULT_BLOCKED_RANGES);
      }
    });

    it("let an allowed range through, in the worker's check for scripts", async () => {
      const probe = (options: PoolOptions) =>
        new Promise<boolean[]>((resolve, reject) => {
          const started = new Worker(
            `const { parentPort } = require('worker_threads');
             const runtime = require(${JSON.stringify(join(__dirname, 'worker-runtime.js'))});
             parentPort.postMessage(['10.1.2.3', '10.2.0.1', '::ffff:10.1.2.3', 'fd00:1::1', '192.168.1.1', '8.8.8.8'].map(runtime.internals.isInternalForScripts));`,
            { eval: true, workerData: poolWorkerData(options) },
          );
          started.once('message', (answer) => resolve(answer)).once('error', reject);
          started.once('message', () => started.terminate());
        });
      expect(await probe({ egress: { allowRanges: [['10.1.0.0', 16, 'ipv4']] } })).toEqual([false, true, false, true, true, false]);
      expect(await probe({ egress: {} })).toEqual([true, true, true, true, true, false]);
    });

    it("are a pool's worker's: the defaults, the pool's own, or with an empty list every address", async () => {
      const probe = (options: PoolOptions) =>
        new Promise<boolean[]>((resolve, reject) => {
          const started = new Worker(
            `const { parentPort } = require('worker_threads');
             const runtime = require(${JSON.stringify(join(__dirname, 'worker-runtime.js'))});
             parentPort.postMessage(['8.8.8.8', '10.0.0.1', '192.168.1.1'].map(runtime.isInternalAddress));`,
            { eval: true, workerData: poolWorkerData(options) },
          );
          started.once('message', (answer) => resolve(answer)).once('error', reject);
          started.once('message', () => started.terminate());
        });
      expect(await probe({ egress: {} })).toEqual([false, true, true]);
      expect(await probe({ egress: { ranges: [['10.0.0.0', 8, 'ipv4']] } })).toEqual([false, true, false]);
      expect(await probe({ egress: { ranges: [] } })).toEqual([true, true, true]);
      expect(await probe({})).toEqual([true, true, true]);
    });
  });

  describe('in a script', () => {
    const pools: IsolatePool[] = [];
    const run = async (options: PoolOptions, script: string) => {
      const pool = new IsolatePool({ size: 1, ...options });
      pools.push(pool);
      return ((await pool.run(script, { variables: {} }, { timeout: 10000 })) as { variables: Record<string, unknown> }).variables;
    };

    afterEach(async () => {
      await Promise.all(pools.splice(0).map((pool) => pool.close()));
    });

    it('refuses a blocked address, by number or by name, unless the pool allows it', async () => {
      const script = `const http = require('axios');
        for (const url of ['http://127.0.0.1:${port}/', 'http://[::1]:9/', 'http://[::ffff:127.0.0.1]:${port}/', 'http://169.254.169.254/latest/meta-data/', 'http://localhost:${port}/']) {
          try { variables[url] = (await http.get(url)).status } catch (e) { variables[url] = e.code }
        }`;
      expect(Object.values(await run({ egress: {} }, script))).toEqual(Array(5).fill('EINTERNALADDRESS'));
      const allowed = await run({ egress: { allow: ['127.0.0.1'] } }, script);
      expect(allowed[`http://127.0.0.1:${port}/`]).toBe(201);
      expect(allowed['http://169.254.169.254/latest/meta-data/']).toBe('EINTERNALADDRESS');
    });

    it('reaches an address in a range the pool allows, and still refuses the rest, a redirect from it, a name that resolves to it and IPv4 written as IPv6', async () => {
      const urls = [`http://127.0.0.1:${port}/`, `http://localhost:${port}/`, `http://127.0.0.1:${port}/metadata`, 'http://169.254.169.254/latest/meta-data/', `http://[::ffff:127.0.0.1]:${port}/`];
      const script = `const http = require('axios');
        for (const url of ${JSON.stringify(urls)}) {
          try { variables[url] = (await http.get(url)).status } catch (e) { variables[url] = e.message }
        }`;
      const reached = (variables: Record<string, unknown>) => urls.map((url) => variables[url]);
      const refused = expect.stringMatching(/is an internal address/);
      // No range, or one that holds none of them: everything is refused.
      expect(reached(await run({ egress: {} }, script))).toEqual(Array(5).fill(refused));
      expect(reached(await run({ egress: { allowRanges: [['10.0.0.0', 8, 'ipv4']] } }, script))).toEqual(Array(5).fill(refused));
      // Loopback listed: it, its name and its IPv6 spelling are reached; the redirect from it to the metadata address, and that address, are not.
      const loopback = reached(await run({ egress: { allowRanges: [['127.0.0.0', 8, 'ipv4'], ['::1', 128, 'ipv6']] } }, script));
      expect(loopback).toEqual([201, 201, refused, refused, 201]);
    });

    it('gives the client by the name the pool says, and none without egress', async () => {
      const script = `for (const name of ['axios', 'http']) { try { require(name); variables[name] = true } catch (e) { variables[name] = e.message } }`;
      expect(await run({ egress: { module: 'http' } }, script)).toEqual({ axios: 'Cannot find module axios', http: true });
      expect(await run({}, script)).toEqual({ axios: 'Cannot find module axios', http: 'Cannot find module http' });
    });

    it('hands an error with its code and response, as axios does', async () => {
      const variables = await run(
        { egress: { allow: ['127.0.0.1'] } },
        `const http = require('axios');
         variables.post = (await http.post('http://127.0.0.1:${port}/', { a: 1 })).data;
         try { await http.get('ftp://127.0.0.1/') } catch (e) { variables.ftp = e.message }`,
      );
      expect(variables).toEqual({ post: { method: 'POST' }, ftp: 'A script may call http and https addresses only, not ftp:' });
    });
  });
});
