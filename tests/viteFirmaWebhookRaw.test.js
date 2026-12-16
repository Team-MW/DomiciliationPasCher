// @vitest-environment node
/**
 * Serveur de dev (vite.config.js) : le webhook Firma reçoit le corps BRUT (Buffer), comme le webhook Stripe.
 * Sans cela, le JSON serait re-sérialisé et la signature HMAC (calculée sur les octets d'origine) ne collerait jamais.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'node:path';
import viteConfig from '../vite.config.js';

const RAW = '{"id":"evt_1","type":"signing_request.completed",  "data":{"signing_request":{"id":"abc"}}}';

function callMiddleware(middleware, { url, method = 'POST', raw = RAW }) {
    return new Promise((resolve) => {
        const req = {
            url,
            method,
            headers: { host: 'localhost:5173' },
            on: (event, cb) => {
                if (event === 'data') cb(Buffer.from(raw));
                if (event === 'end') cb();
            },
        };
        const res = {
            statusCode: 200,
            headersSent: false,
            setHeader: vi.fn(),
            end: vi.fn(),
        };
        // Le handler simulé résout la promesse avec la requête qu'il a reçue.
        req.resolve = resolve;
        middleware(req, res, () => resolve({ next: true }));
    });
}

describe('Plugin Vite : corps brut des webhooks', () => {
    let middleware;
    let loaded;

    beforeEach(() => {
        loaded = [];
        const plugin = viteConfig.plugins.find((p) => p && p.name === 'local-stripe-api');
        const middlewares = [];
        plugin.configureServer({
            middlewares: { use: (mw) => middlewares.push(mw) },
            // Handler factice : on ne teste ici que ce que le serveur de dev lui transmet.
            ssrLoadModule: async (file) => {
                loaded.push(path.basename(file));
                return { default: async (req) => { req.resolve({ body: req.body, file: path.basename(file) }); } };
            },
        });
        middleware = middlewares[0];
    });

    it('/api/firma-webhook : req.body est le Buffer d’origine, octet pour octet', async () => {
        const out = await callMiddleware(middleware, { url: '/api/firma-webhook' });
        expect(out.file).toBe('firma-webhook.js');
        expect(Buffer.isBuffer(out.body)).toBe(true);
        expect(out.body.toString('utf8')).toBe(RAW);
    });

    it('/api/stripe-webhook : toujours le Buffer brut', async () => {
        const out = await callMiddleware(middleware, { url: '/api/stripe-webhook' });
        expect(Buffer.isBuffer(out.body)).toBe(true);
        expect(out.body.toString('utf8')).toBe(RAW);
    });

    it('les autres routes reçoivent toujours du JSON analysé', async () => {
        const out = await callMiddleware(middleware, { url: '/api/email' });
        expect(Buffer.isBuffer(out.body)).toBe(false);
        expect(out.body).toEqual(JSON.parse(RAW));
    });

    it('la query string n’empêche pas le corps brut', async () => {
        const out = await callMiddleware(middleware, { url: '/api/firma-webhook?x=1' });
        expect(Buffer.isBuffer(out.body)).toBe(true);
        expect(loaded).toEqual(['firma-webhook.js']);
    });
});
