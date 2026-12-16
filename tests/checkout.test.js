import { describe, test, expect, vi, beforeEach } from 'vitest';
// Réservation : date toujours à venir (une date fixe faisait échouer le test une fois passée).
const FUTURE_DATE = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
import handler, { withCheckoutSessionId } from '../api/checkout.js';
import Stripe from 'stripe';

// Mock stripe module
vi.mock('stripe', () => {
    const list = vi.fn();
    const create = vi.fn();
    const update = vi.fn();
    const sessionsCreate = vi.fn();
    const promoList = vi.fn();
    const subsList = vi.fn();
    const couponRetrieve = vi.fn();
    return {
        default: class {
            constructor() {
                return {
                    customers: {
                        list,
                        create,
                        update,
                    },
                    checkout: {
                        sessions: {
                            create: sessionsCreate,
                        }
                    },
                    promotionCodes: { list: promoList },
                    subscriptions: { list: subsList },
                    coupons: { retrieve: couponRetrieve },
                };
            }
        }
    };
});

// Mock fs to simulate env variables detection
vi.mock('fs', () => {
    return {
        default: {
            existsSync: vi.fn().mockReturnValue(false),
            readFileSync: vi.fn(),
        }
    };
});

const authMocks = vi.hoisted(() => ({ getAuthUser: vi.fn(), getOwnership: vi.fn() }));
vi.mock('../api/_auth.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getAuthUser: authMocks.getAuthUser,
    getOwnership: authMocks.getOwnership,
}));
// Demandes enregistrées : c'est leur forfait qui fait foi, pas celui envoyé par le navigateur.
const DEMANDES = {
    req_scan: { plan: 'Scan+', email: 'test@example.com', status: 'en_attente_paiement', extra_info: '{"frequence":"mensuel"}' },
    req_phys: { plan: 'Physique+', email: 'new-client@example.com', status: 'en_attente_paiement', extra_info: '{"frequence":"annuel"}' },
    req_paid: { plan: 'Essentiel', email: 'a@b.fr', status: 'en_attente', extra_info: '{}' },
    req_ess: { plan: 'Essentiel', email: 'ess@x.fr', status: 'en_attente_paiement', extra_info: '{"frequence":"mensuel"}' },
};
vi.mock('../api/_db.js', () => ({
    getDbConn: vi.fn(() => ({
        execute: vi.fn(async (sql, params = []) => ({ rows: /FROM demandes WHERE id/.test(sql) && DEMANDES[params[0]] ? [DEMANDES[params[0]]] : [] })),
    })),
}));

describe('withCheckoutSessionId', () => {
    test('ajoute session_id sur une URL custom (salles, souscription)', () => {
        expect(withCheckoutSessionId(
            'http://localhost:5173/app/espace-client?tab=meeting&booking_success=true',
            'http://localhost:5173'
        )).toBe('http://localhost:5173/app/espace-client?tab=meeting&booking_success=true&session_id={CHECKOUT_SESSION_ID}');
    });

    test('ne double pas le paramètre s’il est déjà là', () => {
        const url = 'http://x/?success=true&session_id={CHECKOUT_SESSION_ID}';
        expect(withCheckoutSessionId(url, 'http://x')).toBe(url);
    });

    test('fallback si URL absente', () => {
        expect(withCheckoutSessionId(null, 'http://localhost')).toBe(
            'http://localhost?success=true&session_id={CHECKOUT_SESSION_ID}'
        );
    });
});

describe('Checkout API Handler (api/checkout.js)', () => {
    let mockReq;
    let mockRes;
    let originalEnv;
    let stripeMocks;

    beforeEach(() => {
        vi.clearAllMocks();
        originalEnv = process.env;
        process.env = {
            ...originalEnv,
            STRIPE_SECRET_KEY: 'sk_test_mock_secret_key'
        };

        mockRes = {
            status: vi.fn().mockReturnThis(),
            json: vi.fn().mockReturnThis(),
        };

        mockReq = {
            method: 'POST',
            headers: {
                origin: 'http://localhost'
            },
            body: {}
        };

        // Retrieve mock references from a Stripe instance
        const stripe = new Stripe();
        stripeMocks = {
            list: stripe.customers.list,
            create: stripe.customers.create,
            update: stripe.customers.update,
            sessionsCreate: stripe.checkout.sessions.create,
            promoList: stripe.promotionCodes.list,
            subsList: stripe.subscriptions.list,
        };
    });

    test('should return 405 Method Not Allowed if request method is not POST', async () => {
        mockReq.method = 'GET';

        await handler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(405);
        expect(mockRes.json).toHaveBeenCalledWith({ message: 'Method Not Allowed' });
    });

    test('should reject request if STRIPE_SECRET_KEY is missing', async () => {
        delete process.env.STRIPE_SECRET_KEY;
        mockReq.body = {};

        await handler(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(500);
        expect(mockRes.json).toHaveBeenCalledWith(
            expect.objectContaining({ error: expect.stringContaining('STRIPE_SECRET_KEY') })
        );
    });

    test('le prix vient du catalogue : un montant falsifié par le navigateur est ignoré', async () => {
        mockReq.body = {
            planId: 'essentiel', // falsifié : la demande req_scan est en Scan+
            amount: 0.5, // tentative de paiement à 0,50 €
            productName: 'Forfait Scan+',
            interval: 'month',
            email: ' Test@Example.com ',
            clientName: 'Alice Test',
            successUrl: 'http://localhost/success',
            cancelUrl: 'http://localhost/cancel',
            metadata: { demande_id: 'req_scan', email: 'victime@x.fr', customField: 'value1' }
        };
        stripeMocks.list.mockResolvedValue({ data: [{ id: 'cus_existing123', name: 'Alice Test' }] });
        stripeMocks.sessionsCreate.mockResolvedValue({ id: 'cs_test_session123', url: 'https://stripe.com/checkout/mock-url' });

        await handler(mockReq, mockRes);

        expect(stripeMocks.list).toHaveBeenCalledWith({ email: 'test@example.com', limit: 1 });
        expect(stripeMocks.create).not.toHaveBeenCalled();
        const expectedMetadata = {
            demande_id: 'req_scan',
            planId: 'scan-plus',
            interval: 'month',
            email: 'test@example.com', // la valeur serveur l'emporte sur metadata.email
            clientName: 'Alice Test',
            amount_ttc: '28.8', // 24 € HT × 1,2 = 28,80 € TTC : prix du catalogue, pas celui du navigateur (0,50 €)
        };
        // Depuis le 14/12/2026 : la carte est ENREGISTRÉE (mode setup), rien n'est prélevé avant la validation du dossier.
        expect(stripeMocks.sessionsCreate).toHaveBeenCalledWith({
            payment_method_types: ['card'],
            mode: 'setup',
            currency: 'eur',
            success_url: 'http://localhost/success?session_id={CHECKOUT_SESSION_ID}',
            cancel_url: 'http://localhost/cancel',
            customer: 'cus_existing123',
            metadata: expectedMetadata,
            setup_intent_data: { metadata: expectedMetadata },
            custom_text: { submit: { message: expect.stringContaining('28,80 € TTC (forfait Confort, par mois)') } },
        });
        const opts = stripeMocks.sessionsCreate.mock.calls[0][0];
        expect(opts.line_items).toBeUndefined(); // aucun montant dû aujourd'hui
        expect(opts.custom_text.submit.message).toMatch(/Aucun prélèvement aujourd’hui/);
        expect(opts.custom_text.submit.message).toMatch(/Dossier refusé : rien n’est débité/);
        expect(mockRes.status).toHaveBeenCalledWith(200);
        expect(mockRes.json).toHaveBeenCalledWith({ id: 'cs_test_session123', url: 'https://stripe.com/checkout/mock-url' });
    });

    test('annuel : nouveau client Stripe (clé d’idempotence), prix annuel TTC, pas de code promo', async () => {
        mockReq.body = {
            planId: 'physique',
            amount: 38,
            productName: 'Forfait Physique+',
            interval: 'month', // falsifié : la demande est annuelle
            email: 'new-client@example.com',
            clientName: 'Bob Client',
            metadata: { demande_id: 'req_phys' },
        };
        stripeMocks.list.mockResolvedValue({ data: [] });
        stripeMocks.create.mockResolvedValue({ id: 'cus_new999' });
        stripeMocks.sessionsCreate.mockResolvedValue({ id: 'cs_test_session999', url: 'https://stripe.com/checkout/mock-url-2' });

        await handler(mockReq, mockRes);

        expect(stripeMocks.create).toHaveBeenCalledWith(
            expect.objectContaining({ email: 'new-client@example.com', name: 'Bob Client' }),
            { idempotencyKey: 'customer-create-new-client@example.com' }
        );
        expect(stripeMocks.sessionsCreate).toHaveBeenCalledWith(expect.objectContaining({
            customer: 'cus_new999',
            mode: 'setup',
            metadata: expect.objectContaining({ planId: 'physique', interval: 'year', amount_ttc: '437.76' }), // 38 € × 12 − 20 % = 364,80 € HT × 1,2
        }));
        expect(stripeMocks.sessionsCreate.mock.calls[0][0].custom_text.submit.message).toContain('437,76 € TTC (forfait Premium, par an)');
        expect(stripeMocks.sessionsCreate.mock.calls[0][0].line_items).toBeUndefined();
    });

    test('abonnement : refusé sans demande enregistrée, ou si elle est déjà payée', async () => {
        mockReq.body = { planId: 'essentiel', interval: 'month', email: 'a@b.fr' };
        await handler(mockReq, mockRes);
        expect(mockRes.status).toHaveBeenCalledWith(400);

        const res2 = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
        await handler({ ...mockReq, body: { planId: 'essentiel', interval: 'month', metadata: { demande_id: 'req_paid' } } }, res2);
        expect(res2.status).toHaveBeenCalledWith(400);
        expect(stripeMocks.sessionsCreate).not.toHaveBeenCalled();
    });

    test('URL de retour vers un autre domaine : remplacée par celle du site', async () => {
        mockReq.body = {
            planId: 'essentiel', interval: 'month', email: 'a@b.fr', metadata: { demande_id: 'req_scan' },
            successUrl: 'https://phishing.example/merci', cancelUrl: 'https://phishing.example/annule',
        };
        stripeMocks.list.mockResolvedValue({ data: [{ id: 'cus_a', name: 'A' }] });
        stripeMocks.sessionsCreate.mockResolvedValue({ id: 'cs_x', url: 'https://stripe.com/x' });

        await handler(mockReq, mockRes);

        expect(stripeMocks.sessionsCreate).toHaveBeenCalledWith(expect.objectContaining({
            success_url: 'http://localhost/?success=true&session_id={CHECKOUT_SESSION_ID}',
            cancel_url: 'http://localhost/souscription',
        }));
    });

    const meetingBody = (overrides = {}) => ({
        planId: 'salle',
        amount: 0.01, // ignoré
        productName: 'Réservation Salle de réunion (6-8 pers) (Matinée (9h-12h))',
        interval: 'one_time',
        successUrl: 'http://localhost/app/espace-client?tab=meeting&booking_success=true',
        cancelUrl: 'http://localhost/app/espace-client?tab=meeting&booking_cancel=true',
        email: 'jean@test.fr',
        clientName: 'Jean Dupont',
        metadata: {
            client_id: 'cli_42',
            type: 'meeting_booking',
            meeting_type: 'Salle de réunion (6-8 pers)',
            duration: 'Matinée (9h-12h)',
            date: FUTURE_DATE,
            city: 'Toulouse',
        },
        ...overrides,
    });

    test('réservation sans être connecté : 401', async () => {
        authMocks.getAuthUser.mockResolvedValue(null);
        mockReq.body = meetingBody();
        await handler(mockReq, mockRes);
        expect(mockRes.status).toHaveBeenCalledWith(401);
        expect(stripeMocks.sessionsCreate).not.toHaveBeenCalled();
    });

    test('réservation pour la fiche d’un autre client : 403', async () => {
        authMocks.getAuthUser.mockResolvedValue({ userId: 'user_1', email: 'jean@test.fr', isAdmin: false });
        authMocks.getOwnership.mockResolvedValue({ ids: new Set(['cli_autre']), emails: new Set(), stripeCustomerIds: new Set() });
        mockReq.body = meetingBody();
        await handler(mockReq, mockRes);
        expect(mockRes.status).toHaveBeenCalledWith(403);
        expect(stripeMocks.sessionsCreate).not.toHaveBeenCalled();
    });

    test('réservation : prix déduit de la prestation, métadonnées en liste blanche', async () => {
        authMocks.getAuthUser.mockResolvedValue({ userId: 'user_1', email: 'jean@test.fr', isAdmin: false });
        authMocks.getOwnership.mockResolvedValue({ ids: new Set(['cli_42']), emails: new Set(), stripeCustomerIds: new Set() });
        stripeMocks.list.mockResolvedValue({ data: [{ id: 'cus_jean', name: 'Jean Dupont' }] });
        stripeMocks.sessionsCreate.mockResolvedValue({ id: 'cs_meeting', url: 'https://checkout.stripe.com/c/pay/cs_meeting' });
        mockReq.body = meetingBody();

        await handler(mockReq, mockRes);

        expect('allow_promotion_codes' in stripeMocks.sessionsCreate.mock.calls[0][0]).toBe(false); // réservation : jamais de code
        expect(stripeMocks.sessionsCreate).toHaveBeenCalledWith(expect.objectContaining({
            mode: 'payment',
            customer: 'cus_jean',
            success_url: 'http://localhost/app/espace-client?tab=meeting&booking_success=true&session_id={CHECKOUT_SESSION_ID}',
            cancel_url: 'http://localhost/app/espace-client?tab=meeting&booking_cancel=true',
            metadata: expect.objectContaining({ client_id: 'cli_42', type: 'meeting_booking', date: FUTURE_DATE }),
            payment_intent_data: expect.objectContaining({
                metadata: expect.objectContaining({ type: 'meeting_booking' }),
            }),
            line_items: [{
                price_data: {
                    currency: 'eur',
                    product_data: { name: 'Réservation Salle de réunion (6-8 pers) (Matinée (9h-12h))' },
                    unit_amount: 9000, // matinée salle : 75 € HT → 90 € TTC (meetingPrices), pas 0,01 €
                },
                quantity: 1,
            }],
        }));
        expect(mockRes.status).toHaveBeenCalledWith(200);
    });

    test('réservation avec une prestation inexistante : 400', async () => {
        authMocks.getAuthUser.mockResolvedValue({ userId: 'user_1', email: 'jean@test.fr', isAdmin: false });
        mockReq.body = meetingBody({ metadata: { ...meetingBody().metadata, duration: '1 semaine' } });
        await handler(mockReq, mockRes);
        expect(mockRes.status).toHaveBeenCalledWith(400);
    });
});

describe('Codes promo (toutes les formules, mensuel et annuel)', () => {
    let stripeMocks;
    const res = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() });
    const BIENVENUE = { id: 'promo_1', code: 'BIENVENUE', coupon: { percent_off: 100, duration: 'once' } };
    beforeEach(() => {
        vi.clearAllMocks();
        process.env.STRIPE_SECRET_KEY = 'sk_test_mock_secret_key';
        const stripe = new Stripe();
        stripeMocks = {
            list: stripe.customers.list, sessionsCreate: stripe.checkout.sessions.create,
            promoList: stripe.promotionCodes.list, subsList: stripe.subscriptions.list,
        };
        stripeMocks.list.mockResolvedValue({ data: [] });
        stripeMocks.subsList.mockResolvedValue({ data: [] });
        stripeMocks.sessionsCreate.mockResolvedValue({ id: 'cs_1', url: 'https://stripe.com/x' });
    });
    const call = async (body) => {
        const r = res();
        await handler({ method: 'POST', headers: { origin: 'http://localhost' }, body }, r);
        return r;
    };

    test('vérification depuis le tunnel : Essentiel mensuel + code actif → « 1er mois : 0 € »', async () => {
        stripeMocks.promoList.mockResolvedValue({ data: [BIENVENUE] });
        const r = await call({ action: 'checkPromo', code: ' bienvenue ', planId: 'essentiel', interval: 'month', email: 'new@x.fr' });
        expect(stripeMocks.promoList).toHaveBeenCalledWith({ code: 'BIENVENUE', active: true, limit: 1 });
        expect(r.json).toHaveBeenCalledWith({ valid: true, code: 'BIENVENUE', label: '1er mois : 0 €', percentOff: 100, firstMonthOnly: true });
    });

    test.each([['scan-plus', 'month', '1er mois : 0 €'], ['physique', 'month', '1er mois : 0 €'], ['essentiel', 'year', '1re année : 0 €']])('accepté sur %s / %s → « %s »', async (planId, interval, label) => {
        stripeMocks.promoList.mockResolvedValue({ data: [BIENVENUE] });
        const r = await call({ action: 'checkPromo', code: 'BIENVENUE', planId, interval, email: 'new@x.fr' });
        expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ valid: true, label }));
    });

    test('code inconnu ou désactivé dans Stripe : refusé', async () => {
        stripeMocks.promoList.mockResolvedValue({ data: [] });
        const r = await call({ action: 'checkPromo', code: 'BIENVENUE', planId: 'essentiel', interval: 'month' });
        expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ valid: false, message: 'Ce code promo n’existe pas ou n’est plus valable.' }));
    });

    test('déjà client (abonnement passé) : refusé seulement si le code est « première transaction » dans Stripe', async () => {
        stripeMocks.promoList.mockResolvedValue({ data: [{ ...BIENVENUE, restrictions: { first_time_transaction: true } }] });
        stripeMocks.list.mockResolvedValue({ data: [{ id: 'cus_old' }] });
        stripeMocks.subsList.mockResolvedValue({ data: [{ id: 'sub_old' }] });
        const r = await call({ action: 'checkPromo', code: 'BIENVENUE', planId: 'essentiel', interval: 'month', email: 'old@x.fr' });
        expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ valid: false, message: 'Ce code est réservé à une première souscription.' }));
    });

    test('inscription Essentiel mensuel avec code : code vérifié et conservé pour l’abonnement (créé à la validation), carte enregistrée', async () => {
        stripeMocks.promoList.mockResolvedValue({ data: [BIENVENUE] });
        const r = await call({ interval: 'month', promoCode: 'BIENVENUE', metadata: { demande_id: 'req_ess' } });
        expect(r.status).toHaveBeenCalledWith(200);
        const opts = stripeMocks.sessionsCreate.mock.calls[0][0];
        expect(opts.mode).toBe('setup');
        // Le mode setup n'accepte ni discounts ni allow_promotion_codes : la remise est appliquée à la création de l'abonnement.
        expect('discounts' in opts).toBe(false);
        expect('allow_promotion_codes' in opts).toBe(false);
        expect(opts.metadata.promo_code).toBe('BIENVENUE');
        expect(opts.metadata.promo_code_id).toBe('promo_1');
        expect(opts.setup_intent_data.metadata.promo_code_id).toBe('promo_1');
    });

    test('Stripe indisponible au moment de l’inscription (fiche client impossible à créer) : 503, aucune session sans fiche', async () => {
        stripeMocks.list.mockRejectedValue(new Error('Stripe down'));
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const r = await call({ interval: 'month', metadata: { demande_id: 'req_ess' } });
        expect(r.status).toHaveBeenCalledWith(503);
        expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'STRIPE_UNAVAILABLE' }));
        expect(stripeMocks.sessionsCreate).not.toHaveBeenCalled();
    });

    test('inscription Essentiel mensuel sans code : session d’enregistrement de carte, sans code', async () => {
        await call({ interval: 'month', metadata: { demande_id: 'req_ess' } });
        const opts = stripeMocks.sessionsCreate.mock.calls[0][0];
        expect(opts.mode).toBe('setup');
        expect('allow_promotion_codes' in opts).toBe(false);
        expect(opts.discounts).toBeUndefined();
        expect(opts.metadata.promo_code).toBeUndefined();
    });

    test('paiement Confort avec un code inexistant forcé par le navigateur : refusé, aucune session', async () => {
        stripeMocks.promoList.mockResolvedValue({ data: [] });
        const r = await call({ interval: 'month', promoCode: 'FAUXCODE', metadata: { demande_id: 'req_scan' } });
        expect(r.status).toHaveBeenCalledWith(400);
        expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'PROMO_INVALID' }));
        expect(stripeMocks.sessionsCreate).not.toHaveBeenCalled();
    });

    test('règle Stripe : jamais allow_promotion_codes et discounts ensemble (promoSessionParams)', async () => {
        const { promoSessionParams } = await import('../api/checkout.js');
        expect(promoSessionParams({ promoEligible: true, promotionCodeId: 'promo_1' })).toEqual({ discounts: [{ promotion_code: 'promo_1' }] });
        expect(promoSessionParams({ promoEligible: true, promotionCodeId: null })).toEqual({ allow_promotion_codes: true });
        expect(promoSessionParams({ promoEligible: false, promotionCodeId: null })).toEqual({});
    });

    test('Stripe refuse la session (code inapplicable) : 400 lisible, pas « Erreur serveur »', async () => {
        stripeMocks.promoList.mockResolvedValue({ data: [BIENVENUE] });
        const err = Object.assign(new Error('This promotion code cannot be redeemed on this product.'), { type: 'StripeInvalidRequestError', raw: { message: 'This promotion code cannot be redeemed on this product.' } });
        stripeMocks.sessionsCreate.mockRejectedValueOnce(err);
        const r = await call({ interval: 'month', promoCode: 'BIENVENUE', metadata: { demande_id: 'req_scan' } });
        expect(r.status).toHaveBeenCalledWith(400);
        expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'PROMO_INVALID', error: expect.stringMatching(/code promo/) }));
    });

    test('coupon renvoyé sous forme d’identifiant : chargé pour afficher la remise', async () => {
        stripeMocks.promoList.mockResolvedValue({ data: [{ id: 'promo_2', code: 'TESTADMIN1', coupon: 'cpn_1' }] });
        new Stripe().coupons.retrieve.mockResolvedValue({ id: 'cpn_1', percent_off: 20, duration: 'once' });
        const r = await call({ action: 'checkPromo', code: 'TESTADMIN1', planId: 'scan-plus', interval: 'month', email: 'n@x.fr' });
        expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ valid: true, label: '-20 % sur le 1er mois', percentOff: 20 }));
    });

    test('inscription Confort avec un code valide : code conservé pour l’abonnement', async () => {
        stripeMocks.promoList.mockResolvedValue({ data: [BIENVENUE] });
        const r = await call({ interval: 'month', promoCode: 'BIENVENUE', metadata: { demande_id: 'req_scan' } });
        expect(r.status).toHaveBeenCalledWith(200);
        expect(stripeMocks.sessionsCreate.mock.calls[0][0].metadata.promo_code_id).toBe('promo_1');
    });
});
