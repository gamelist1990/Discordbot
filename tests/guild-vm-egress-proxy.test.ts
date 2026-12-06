import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {
    SANDBOX_ALLOWED_HOSTS, isHostAllowed, normalizeHost, startEgressProxy,
} from '../src/core/sandbox/EgressProxy.ts';

// ---------------------------------------------------------------- pure matcher

test('normalizeHost: lowercases, strips port/brackets/trailing dot', () => {
    assert.equal(normalizeHost('API.PEXSERVER.COM:443'), 'api.pexserver.com');
    assert.equal(normalizeHost('  CDN.DiscordApp.com.  '), 'cdn.discordapp.com');
    assert.equal(normalizeHost('[::1]:8080'), '::1');
    assert.equal(normalizeHost('ja.wikipedia.org'), 'ja.wikipedia.org');
    assert.equal(normalizeHost(''), '');
    assert.equal(normalizeHost('bad host..x'), '');
    assert.equal(normalizeHost('host/path'), '');
    assert.equal(normalizeHost('user@host'), '');
});

test('isHostAllowed: exact, subdomain suffix, and no prefix tricks', () => {
    assert.equal(isHostAllowed('api.pexserver.com'), true);
    assert.equal(isHostAllowed('API.PEXSERVER.COM:443'), true);
    assert.equal(isHostAllowed('static.api.pexserver.com'), true, 'subdomains are allowed');
    assert.equal(isHostAllowed('pexserver.com'), false, 'the bare parent domain is not implied');
    assert.equal(isHostAllowed('discordapp.com'), false);
    assert.equal(isHostAllowed('cdn.discordapp.com'), true);
    assert.equal(isHostAllowed('discordapp.com.evil.com'), false);
    assert.equal(isHostAllowed('evilcdn.discordapp.com'), false, 'the suffix must be dot-delimited');
    assert.equal(isHostAllowed('x.cdn.discordapp.com'), true, 'a real subdomain of an allowlisted host');
    assert.equal(isHostAllowed('en.wikipedia.org'), true);
    assert.equal(isHostAllowed('ja.wikipedia.org'), true);
    assert.equal(isHostAllowed('de.wikipedia.org'), false);
    assert.equal(isHostAllowed(''), false);
    assert.equal(isHostAllowed('127.0.0.1'), false);
    assert.equal(isHostAllowed('anything.test', ['anything.test']), true);
});

test('the shipped allowlist contains the requested domains only', () => {
    assert.deepEqual([...SANDBOX_ALLOWED_HOSTS].sort(), [
        'api.jikan.moe', 'api.pexserver.com', 'cdn.discordapp.com', 'en.wikipedia.org',
        'graphql.anilist.co', 'ja.wikipedia.org', 'media.discordapp.net', 'piccoma.com',
    ].sort());
});

// ---------------------------------------------------------------- live proxy

async function originServer(body: string): Promise<{ port: number; close(): Promise<void> }> {
    const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(body);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    return {
        port,
        close: async () => new Promise<void>(resolve => server.close(() => resolve())),
    };
}

/** Sends an absolute-form request through the proxy (plain HTTP proxying). */
function proxyGet(proxyPort: number, target: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1', port: proxyPort, method: 'GET', path: target,
            headers: { host: new URL(target).host },
        }, res => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { body += chunk; });
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        });
        req.on('error', reject);
        req.end();
    });
}

test('proxy: allowlisted host is forwarded, everything else is 403', async () => {
    const origin = await originServer('origin-ok');
    const proxy = await startEgressProxy({ allowlist: ['127.0.0.1'], logDenials: false });
    try {
        const allowed = await proxyGet(proxy.port, `http://127.0.0.1:${origin.port}/hello`);
        assert.equal(allowed.status, 200);
        assert.equal(allowed.body, 'origin-ok');

        const denied = await proxyGet(proxy.port, 'http://not-allowed.test/secret');
        assert.equal(denied.status, 403);
        assert.match(denied.body, /allowlist/);
    } finally {
        await proxy.close();
        await origin.close();
    }
});

test('proxy: CONNECT tunnels to allowlisted hosts and refuses others', async () => {
    const origin = await originServer('tunnel-ok');
    const proxy = await startEgressProxy({ allowlist: ['127.0.0.1'], logDenials: false });
    try {
        const body = await new Promise<string>((resolve, reject) => {
            const socket = net.connect(proxy.port, '127.0.0.1');
            let buffer = '';
            let tunnelled = false;
            socket.setEncoding('utf8');
            socket.on('connect', () => {
                socket.write(`CONNECT 127.0.0.1:${origin.port} HTTP/1.1\r\nHost: 127.0.0.1:${origin.port}\r\n\r\n`);
            });
            socket.on('data', chunk => {
                buffer += chunk;
                if (!tunnelled && buffer.includes('200 Connection Established')) {
                    tunnelled = true;
                    buffer = '';
                    socket.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
                    return;
                }
                if (tunnelled && buffer.includes('tunnel-ok')) { socket.end(); resolve(buffer); }
            });
            socket.on('error', reject);
            socket.setTimeout(10_000, () => reject(new Error('CONNECT test timed out')));
        });
        assert.match(body, /tunnel-ok/);

        const refusal = await new Promise<string>((resolve, reject) => {
            const socket = net.connect(proxy.port, '127.0.0.1');
            let buffer = '';
            socket.setEncoding('utf8');
            socket.on('connect', () => socket.write('CONNECT evil.test:443 HTTP/1.1\r\n\r\n'));
            socket.on('data', chunk => { buffer += chunk; });
            socket.on('close', () => resolve(buffer));
            socket.on('error', reject);
            socket.setTimeout(10_000, () => reject(new Error('CONNECT denial test timed out')));
        });
        assert.match(refusal, /403 Forbidden/);
    } finally {
        await proxy.close();
        await origin.close();
    }
});

test('proxy: non-http schemes are rejected and never forwarded', async () => {
    let hits = 0;
    const origin = http.createServer((_req, res) => { hits++; res.writeHead(200); res.end('leak'); });
    await new Promise<void>(resolve => origin.listen(0, '127.0.0.1', () => resolve()));
    const address = origin.address();
    const originPort = typeof address === 'object' && address ? address.port : 0;
    const proxy = await startEgressProxy({ allowlist: ['127.0.0.1'], logDenials: false });
    try {
        // Raw socket: Bun's HTTP parser closes connections whose absolute URI has
        // a non-http scheme before the handler runs, so a 405 body is not
        // guaranteed. What matters is that nothing reaches the origin.
        const response = await new Promise<string>(resolve => {
            const socket = net.connect(proxy.port, '127.0.0.1');
            let buffer = '';
            socket.setEncoding('utf8');
            socket.on('connect', () => {
                socket.write(`GET ftp://127.0.0.1:${originPort}/leak HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
            });
            socket.on('data', chunk => { buffer += chunk; });
            socket.on('close', () => resolve(buffer));
            socket.on('error', () => resolve(buffer));
            socket.setTimeout(5_000, () => { socket.destroy(); resolve(buffer); });
        });
        assert.equal(hits, 0, 'the origin must never be contacted');
        if (response) assert.match(response, /^HTTP\/1\.1 4\d\d/);
    } finally {
        await proxy.close();
        await new Promise<void>(resolve => origin.close(() => resolve()));
    }
});
