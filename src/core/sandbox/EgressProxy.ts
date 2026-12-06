/**
 * Tiny allowlist egress proxy for the per-guild sandbox.
 *
 * Listens on 127.0.0.1 only, supports plain HTTP proxying and CONNECT tunnels,
 * and rejects everything that is not on the allowlist. Denied hosts are logged
 * at debug level once per host (no warning spam).
 *
 * Honesty note: in `proxy` network mode the sandbox keeps the host network
 * namespace, so this proxy is a cooperative filter (`http_proxy`/`https_proxy`
 * environment variables), not a kernel boundary. Only `network: "none"` is
 * enforced by the kernel.
 */
import http from 'node:http';
import net from 'node:net';
import type { Socket } from 'node:net';
import { Logger } from '../../utils/Logger.js';

/** Initial allowlist: exact host or any subdomain of these domains. */
export const SANDBOX_ALLOWED_HOSTS: readonly string[] = Object.freeze([
    'api.pexserver.com',
    'graphql.anilist.co',
    'api.jikan.moe',
    'piccoma.com',
    'cdn.discordapp.com',
    'media.discordapp.net',
    'en.wikipedia.org',
    'ja.wikipedia.org',
]);

const HOP_BY_HOP = [
    'connection', 'proxy-connection', 'proxy-authorization', 'keep-alive',
    'transfer-encoding', 'te', 'trailer', 'upgrade',
];
const UPSTREAM_TIMEOUT_MS = 30_000;
const TUNNEL_IDLE_TIMEOUT_MS = 120_000;

/**
 * Lowercases, strips a port, brackets and a trailing dot.
 * Returns '' for anything that is not a plausible host.
 */
export function normalizeHost(raw: string): string {
    let host = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!host) return '';
    if (host.startsWith('[')) {
        const end = host.indexOf(']');
        if (end < 0) return '';
        host = host.slice(1, end);
    } else {
        const first = host.indexOf(':');
        if (first >= 0 && first === host.lastIndexOf(':')) host = host.slice(0, first);
    }
    host = host.replace(/\.+$/, '');
    if (!host || host.length > 253) return '';
    if (!/^[a-z0-9.:_-]+$/.test(host)) return '';
    return host;
}

/** Pure allowlist matcher: exact match or `.<domain>` suffix match. */
export function isHostAllowed(rawHost: string, allowlist: readonly string[] = SANDBOX_ALLOWED_HOSTS): boolean {
    const host = normalizeHost(rawHost);
    if (!host) return false;
    for (const entry of allowlist) {
        const allowed = normalizeHost(entry);
        if (!allowed) continue;
        if (host === allowed || host.endsWith(`.${allowed}`)) return true;
    }
    return false;
}

export interface EgressProxyOptions {
    /** 0 (default) picks an ephemeral port. */
    port?: number;
    host?: string;
    allowlist?: readonly string[];
    /** Set false in tests that intentionally generate denials. */
    logDenials?: boolean;
}

export interface EgressProxyHandle {
    host: string;
    port: number;
    /** e.g. `http://127.0.0.1:34567` */
    url: string;
    allowlist: readonly string[];
    close(): Promise<void>;
}

const deny = (socketOrResponse: http.ServerResponse, reason: string, status = 403): void => {
    const body = `${reason}\n`;
    socketOrResponse.writeHead(status, {
        'content-type': 'text/plain; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'connection': 'close',
    });
    socketOrResponse.end(body);
};

export async function startEgressProxy(options: EgressProxyOptions = {}): Promise<EgressProxyHandle> {
    const allowlist = options.allowlist ?? SANDBOX_ALLOWED_HOSTS;
    const bindHost = options.host ?? '127.0.0.1';
    const deniedHosts = new Set<string>();

    const noteDenial = (host: string, reason: string): void => {
        if (options.logDenials === false) return;
        const key = host || '(empty)';
        if (deniedHosts.has(key)) return;
        deniedHosts.add(key);
        if (deniedHosts.size > 200) deniedHosts.clear();
        Logger.debug(`[SandboxProxy] denied ${key}: ${reason}`);
    };

    const server = http.createServer((req, res) => {
        let target: URL;
        try {
            target = new URL(req.url ?? '');
        } catch {
            deny(res, 'bad proxy request', 400);
            return;
        }
        if (target.protocol !== 'http:') {
            // Backstop: under Bun the HTTP parser already drops absolute URIs with
            // a non-http scheme (connection reset), so this branch mainly serves
            // Node/other hosts and keeps the intent explicit.
            deny(res, 'only http:// proxy requests and CONNECT are supported', 405);
            return;
        }
        const host = normalizeHost(target.hostname);
        if (!isHostAllowed(host, allowlist)) {
            noteDenial(host, 'host is not on the allowlist');
            deny(res, 'forbidden: host is not on the egress allowlist');
            return;
        }
        const headers: http.OutgoingHttpHeaders = { ...req.headers };
        for (const name of HOP_BY_HOP) delete headers[name];
        headers.host = target.host;
        const port = Number(target.port || 80);
        const upstream = http.request({
            host: host, port: Number.isInteger(port) && port > 0 ? port : 80,
            method: req.method, path: `${target.pathname}${target.search}`, headers,
        }, upstreamRes => {
            res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
            upstreamRes.pipe(res);
        });
        upstream.setTimeout(UPSTREAM_TIMEOUT_MS, () => upstream.destroy(new Error('upstream timeout')));
        upstream.on('error', () => {
            if (!res.headersSent) deny(res, 'bad gateway', 502);
            else res.destroy();
        });
        req.pipe(upstream);
    });

    server.on('connect', (req: http.IncomingMessage, clientSocket: Socket, head: Buffer) => {
        const [rawHost, rawPort] = (req.url ?? '').split(':');
        const host = normalizeHost(rawHost ?? '');
        const port = Number(rawPort || 443);
        if (!isHostAllowed(host, allowlist)) {
            noteDenial(host, 'CONNECT target is not on the allowlist');
            try { clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); } catch { /* already gone */ }
            return;
        }
        if (!Number.isInteger(port) || port <= 0 || port > 65535) {
            try { clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch { /* already gone */ }
            return;
        }
        const upstream = net.connect({ host, port });
        upstream.on('connect', () => {
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head?.length) clientSocket.write(head);
            upstream.pipe(clientSocket);
            clientSocket.pipe(upstream);
        });
        upstream.on('error', () => {
            try { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch { /* already gone */ }
        });
        clientSocket.on('error', () => upstream.destroy());
        clientSocket.setTimeout(TUNNEL_IDLE_TIMEOUT_MS, () => { upstream.destroy(); clientSocket.destroy(); });
    });

    server.on('clientError', (_error, socket) => {
        try { socket.destroy(); } catch { /* already gone */ }
    });

    await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        server.once('error', onError);
        server.listen({ port: options.port ?? 0, host: bindHost }, () => {
            server.off('error', onError);
            resolve();
        });
    });

    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : (options.port ?? 0);
    return {
        host: bindHost,
        port,
        url: `http://${bindHost}:${port}`,
        allowlist,
        close: async () => {
            const closeAll = (server as unknown as { closeAllConnections?: () => void }).closeAllConnections;
            if (typeof closeAll === 'function') {
                try { closeAll.call(server); } catch { /* not supported */ }
            }
            await new Promise<void>(resolve => server.close(() => resolve()));
        },
    };
}

let proxyHandle: EgressProxyHandle | null = null;
let proxyStarting: Promise<EgressProxyHandle> | null = null;

/** Synchronous accessor for the runner; null until the proxy is listening. */
export function getEgressProxyUrl(): string | null {
    return proxyHandle?.url ?? null;
}

/** Starts the shared proxy once (lazily); concurrent callers share the start. */
export function ensureEgressProxy(options: EgressProxyOptions = {}): Promise<EgressProxyHandle> {
    if (proxyHandle) return Promise.resolve(proxyHandle);
    if (!proxyStarting) {
        proxyStarting = startEgressProxy(options)
            .then(handle => { proxyHandle = handle; return handle; })
            .finally(() => { proxyStarting = null; });
    }
    return proxyStarting;
}

export async function stopEgressProxy(): Promise<void> {
    const handle = proxyHandle;
    proxyHandle = null;
    if (handle) await handle.close();
}
