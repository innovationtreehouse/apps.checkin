import { resetTokenCache } from '../shopify/client';
import { ensurePlaceNotice, createShopifySingleVariantProgram, createClaimantProduct } from '../shopify/products';
import { syncProgramPrice, setProgramProductOffSale } from '../shopify/stock';
import { mintMemberDiscountCode } from '../shopify/discounts';
import { emailListDecision } from '../emailOutbox';

// The sysadmin alert goes through the email outbox; its text is the intro and the error detail.
jest.mock('../emailOutbox', () => ({ emailListDecision: jest.fn().mockResolvedValue(undefined) }));
const alerts = () => jest.mocked(emailListDecision).mock.calls
    .filter(([list, key]) => list === 'sysadmin' && key === 'shopify.error')
    .map(([, , ctx]) => { const c = ctx as { intro: string; errorDetail: string }; return `${c.intro}\n${c.errorDetail}`; });

jest.mock('../prisma', () => ({
    __esModule: true,
    default: {
        boardSettings: {
            findUnique: async () => ({ sysadminEmailAddress: 'admin@test.com', donorLetterOrgName: mockNames.saved })
        }
    }
}));
/** The organization's name on Settings → Email, and in the org registry. */
const mockNames: { saved: string | null; registered: string | null } = { saved: 'Example Makerspace', registered: null };
jest.mock('../components/host', () => ({
    getOrg: async () => {
        if (!mockNames.registered) throw new Error('Org registry is empty');
        return { id: 'org-1', name: mockNames.registered };
    },
}));

jest.mock('../logger', () => ({
    logIntegrationError: jest.fn().mockResolvedValue(undefined),
}));
import { logIntegrationError } from '../logger';

// Helper: mock a successful token response
function mockTokenResponse(fetchMock: jest.Mock) {
    fetchMock.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: 'test_token', scope: 'write_products,write_inventory,read_locations,read_orders', expires_in: 86400 })
    });
}

type StoreItem = { id: string; descriptionHtml: string };
const noticeFor = (whose: string) => `<p>Claim a place in ${whose} app before you pay. Buying this item does not reserve or guarantee a place in the program. If a place was not claimed in the app first, your payment is subject to refund.</p>`;
/** Shopify's answer to the description read. */
const descriptions = (...nodes: (StoreItem | null)[]) => ({ ok: true, json: async () => ({ data: { nodes } }) });
const item = (id: number, descriptionHtml = ''): StoreItem => ({ id: `gid://shopify/Product/${id}`, descriptionHtml });
const described = () => ({ ok: true, json: async () => ({ data: { productUpdate: { product: { id: 'x' }, userErrors: [] } } }) });
const variablesOf = (fetchMock: jest.Mock, call: number) => JSON.parse((fetchMock.mock.calls[call][1] as RequestInit).body as string).variables;

describe('setProgramProductOffSale', () => {
    let originalEnv: NodeJS.ProcessEnv;
    let fetchMock: jest.Mock;

    beforeEach(() => {
        originalEnv = { ...process.env };
        fetchMock = jest.fn();
        global.fetch = fetchMock;
        jest.clearAllMocks();
        resetTokenCache();
    });

    afterEach(() => {
        process.env = originalEnv;
        jest.restoreAllMocks();
    });

    it('returns false and emails admins when credentials are missing, so the sweep retries', async () => {
        delete process.env.SHOPIFY_STORE_DOMAIN;
        delete process.env.SHOPIFY_CLIENT_ID;
        delete process.env.SHOPIFY_CLIENT_SECRET;

        const result = await setProgramProductOffSale({ shopifyProductId: '4242' });

        expect(result).toBe(false);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(logIntegrationError).toHaveBeenCalledWith('shopify', expect.any(Error), expect.objectContaining({ operation: 'setProgramProductOffSale' }));
        expect(alerts()).toContainEqual(expect.stringContaining('retried on the next daily run'));
    });

    it('treats a product Shopify no longer has (404) as already off sale, with no alert', async () => {
        process.env.SHOPIFY_STORE_DOMAIN = 'test.myshopify.com';
        process.env.SHOPIFY_CLIENT_ID = 'test_client_id';
        process.env.SHOPIFY_CLIENT_SECRET = 'test_client_secret';
        mockTokenResponse(fetchMock);
        fetchMock.mockResolvedValueOnce({ ok: false, status: 404, text: async () => '{"errors":"Not Found"}' });

        const result = await setProgramProductOffSale({ shopifyProductId: '4242' });

        expect(result).toBe(true);
        expect(logIntegrationError).not.toHaveBeenCalled();
        expect(emailListDecision).not.toHaveBeenCalled();
    });
});

describe('with Shopify set up', () => {
    let originalEnv: NodeJS.ProcessEnv;
    let fetchMock: jest.Mock;

    beforeEach(() => {
        originalEnv = { ...process.env };
        process.env.SHOPIFY_STORE_DOMAIN = 'test.myshopify.com';
        process.env.SHOPIFY_CLIENT_ID = 'test_client_id';
        process.env.SHOPIFY_CLIENT_SECRET = 'test_client_secret';
        fetchMock = jest.fn();
        global.fetch = fetchMock;
        jest.clearAllMocks();
        resetTokenCache();
        jest.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        process.env = originalEnv;
        jest.restoreAllMocks();
    });

    it('takes a product off sale by setting that product to draft', async () => {
        mockTokenResponse(fetchMock);
        fetchMock.mockResolvedValueOnce({ ok: true, status: 200 });

        expect(await setProgramProductOffSale({ shopifyProductId: '4242' })).toBe(true);

        const [url, init] = fetchMock.mock.calls[1];
        expect(url).toMatch(/\/products\/4242\.json$/);
        expect(init.method).toBe('PUT');
        expect(JSON.parse(init.body)).toEqual({ product: { id: 4242, status: 'draft' } });
        expect(alerts()).toEqual([]);
    });

    it.each([
        ['refuses the change', () => fetchMock.mockResolvedValueOnce({ ok: false, status: 500, text: async () => 'store error' }), 'store error'],
        ['cannot be reached', () => fetchMock.mockRejectedValueOnce(new Error('socket hang up')), 'socket hang up'],
    ])('reports a product still on sale when Shopify %s, so the sweep retries', async (_label, fail, detail) => {
        mockTokenResponse(fetchMock);
        fail();

        expect(await setProgramProductOffSale({ shopifyProductId: '4242' })).toBe(false);

        expect(alerts()).toEqual([expect.stringContaining(detail)]);
        expect(alerts()[0]).toContain('retried on the next daily run');
    });

    it('sends no product change without a token when the token exchange cannot be reached', async () => {
        fetchMock.mockRejectedValue(new Error('socket hang up'));

        expect(await setProgramProductOffSale({ shopifyProductId: '4242' })).toBe(false);

        expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['https://test.myshopify.com/admin/oauth/access_token']);
        expect(alerts()).toHaveLength(1);
    });

    it('returns no reserved-seat product, and alerts, when Shopify refuses to create it', async () => {
        mockTokenResponse(fetchMock);
        fetchMock.mockResolvedValueOnce({ ok: false, status: 422, text: async () => 'title taken' });

        expect(await createClaimantProduct('Robotics', 5000)).toBeNull();

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(alerts()).toEqual([expect.stringContaining('title taken')]);
    });
});

describe('createShopifySingleVariantProgram', () => {
    let originalEnv: NodeJS.ProcessEnv;
    let fetchMock: jest.Mock;

    beforeEach(() => {
        originalEnv = { ...process.env };
        process.env.SHOPIFY_STORE_DOMAIN = 'test.myshopify.com';
        process.env.SHOPIFY_CLIENT_ID = 'test_client_id';
        process.env.SHOPIFY_CLIENT_SECRET = 'test_client_secret';

        fetchMock = jest.fn();
        global.fetch = fetchMock;

        jest.clearAllMocks();
        resetTokenCache();
    });

    afterEach(() => {
        process.env = originalEnv;
        jest.restoreAllMocks();
    });

    it('returns null for a free program (no base price) without calling fetch', async () => {
        const result = await createShopifySingleVariantProgram('Free Prog', null);
        expect(result).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns null and emails admins if credentials are missing in prod', async () => {
        // In prod, unconfigured Shopify fails closed to null (no mock stand-in).
        process.env.CHECKIN_ENV = 'prod';
        delete process.env.SHOPIFY_STORE_DOMAIN;

        const result = await createShopifySingleVariantProgram('Test Program', 3500);

        expect(result).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(alerts()).toContainEqual(expect.stringContaining('credentials are missing'));
    });

    it('returns null and emails admins when the token request fails', async () => {
        fetchMock.mockResolvedValueOnce({ ok: false, status: 401, text: async () => '{"error":"invalid_client"}' });

        const result = await createShopifySingleVariantProgram('Test Program', 3500);

        expect(result).toBeNull();
        expect(fetchMock).toHaveBeenCalledTimes(1); // only the token request
        expect(alerts()).toContainEqual(expect.stringContaining('no access token'));
    });

    it('emails admins when the product fetch throws', async () => {
        mockTokenResponse(fetchMock);
        fetchMock.mockRejectedValueOnce(new Error('Network error'));

        const result = await createShopifySingleVariantProgram('Test Network Error', 3500);

        expect(result).toBeNull();
        expect(alerts()).toContainEqual(expect.stringContaining('Network error'));
    });

    it('times out a hung product request and emails admins (does not hang)', async () => {
        mockTokenResponse(fetchMock); // token succeeds (its own AbortSignal.timeout is untouched)...
        // ...then the product create hangs: a fetch that only settles on abort stands in for a
        // hung TCP connection. We drive the deadline by replacing AbortSignal.timeout for that
        // one call with a controller we fire ourselves; without the timeout it never resolves.
        const deadline = new AbortController();
        const timeoutSpy = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
        fetchMock.mockImplementationOnce((_url: string, init: RequestInit) =>
            new Promise((_resolve, reject) => {
                const signal = init.signal as AbortSignal;
                if (signal.aborted) return reject(signal.reason);
                signal.addEventListener('abort', () => reject(signal.reason));
            }),
        );

        const p = createShopifySingleVariantProgram('Test Hang', 3500);
        deadline.abort(new DOMException('The operation timed out', 'TimeoutError'));
        const result = await p;

        expect(result).toBeNull();
        expect(alerts()).toContainEqual(expect.stringContaining('timed out after 20000ms'));
        timeoutSpy.mockRestore();
    });

    it('returns a synthetic single variant id on local (mock active)', async () => {
        process.env.CHECKIN_ENV = 'local';
        delete process.env.SHOPIFY_STORE_DOMAIN;
        delete process.env.SHOPIFY_CLIENT_ID;
        delete process.env.SHOPIFY_CLIENT_SECRET;

        const result = await createShopifySingleVariantProgram('Test Program', 3500, 10);
        expect(result).not.toBeNull();
        expect(result?.shopifyProductId).toMatch(/^dev-mock-product-/);
        expect(result?.shopifyVariantId).toMatch(/^dev-mock-variant-/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('creates the product with its ONE variant inline (non-physical, base price) and leaves stock to the caller', async () => {
        mockTokenResponse(fetchMock);
        fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ product: { id: 700, variants: [{ id: 800, inventory_item_id: 900 }] } }) });

        const result = await createShopifySingleVariantProgram('Single Pool Program', 3500, 10);

        expect(result).toEqual({ shopifyProductId: '700', shopifyVariantId: '800' });
        expect(fetchMock).toHaveBeenCalledTimes(2); // token + product (variant inline); stock goes through adjustProgramInventory

        // The variant MUST ride inside the product create: a bare create mints a
        // physical $0 "Default Title" variant that 422s the follow-up variant
        // POST (no variant stored) and makes checkout ask for shipping.
        const productCall = fetchMock.mock.calls[1];
        expect(String(productCall[0])).toContain('/products.json');
        expect(JSON.parse((productCall[1] as RequestInit).body as string)).toMatchObject({
            product: { variants: [{ price: '35.00', requires_shipping: false, inventory_management: 'shopify', inventory_policy: 'deny' }] },
        });
    });

    it.each([[0, 'shopify', 'deny'], [null, null, 'continue']])('a cap of %s creates the variant with inventory_management %s and policy %s', async (cap, management, policy) => {
        mockTokenResponse(fetchMock);
        fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ product: { id: 700, variants: [{ id: 800 }] } }) });

        await createShopifySingleVariantProgram('Capped Program', 3500, cap);

        const body = JSON.parse((fetchMock.mock.calls[1][1] as RequestInit).body as string);
        expect(body.product.variants[0]).toMatchObject({ inventory_management: management, inventory_policy: policy });
    });

    it('returns null and emails admins when product creation fails', async () => {
        mockTokenResponse(fetchMock);
        fetchMock.mockResolvedValueOnce({ ok: false, status: 422, statusText: 'Unprocessable Entity', text: async () => '{"errors":"bad variant"}' });

        const result = await createShopifySingleVariantProgram('Broken Program', 3500);

        expect(result).toBeNull();
        expect(alerts()).toContainEqual(expect.stringContaining('Shopify API responded with status: 422'));
    });

    it('returns null and emails admins when the created product comes back without a variant', async () => {
        mockTokenResponse(fetchMock);
        fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ product: { id: 702, variants: [] } }) });

        const result = await createShopifySingleVariantProgram('Variantless Program', 3500);

        expect(result).toBeNull();
        expect(alerts()).toContainEqual(expect.stringContaining('missing the created variant'));
    });

    describe('with a handle', () => {
        const handle = 'checkin-program-7-robotics';

        it('returns the product already carrying the handle and creates nothing', async () => {
            mockTokenResponse(fetchMock);
            fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ products: [{ id: 701, title: 'Robotics Program Enrollment', status: 'active', variants: [{ id: 801 }] }] }) });
            fetchMock.mockResolvedValueOnce(descriptions(item(701)));
            fetchMock.mockResolvedValueOnce(described());

            const result = await createShopifySingleVariantProgram('Robotics', 3500, 10, handle);

            expect(result).toEqual({ shopifyProductId: '701', shopifyVariantId: '801' });
            expect(fetchMock).toHaveBeenCalledTimes(4);
            expect(variablesOf(fetchMock, 3)).toEqual({ product: { id: 'gid://shopify/Product/701', descriptionHtml: `${noticeFor('the Example Makerspace')}` } });
            const lookupUrl = String(fetchMock.mock.calls[1][0]);
            expect(lookupUrl).toContain('/products.json?handle=checkin-program-7-robotics');
            expect((fetchMock.mock.calls[1][1] as RequestInit).method).toBe('GET');
        });

        it('still links the found product when adding the notice fails', async () => {
            mockTokenResponse(fetchMock);
            fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ products: [{ id: 701, variants: [{ id: 801 }] }] }) });
            fetchMock.mockResolvedValueOnce({ ok: false, status: 500, text: async () => 'boom' });

            expect(await createShopifySingleVariantProgram('Robotics', 3500, 10, handle)).toEqual({ shopifyProductId: '701', shopifyVariantId: '801' });
            expect(logIntegrationError).toHaveBeenCalledWith('shopify', expect.any(Error), expect.objectContaining({ operation: 'ensurePlaceNotice' }));
        });

        it('creates the product under the handle when none carries it yet', async () => {
            mockTokenResponse(fetchMock);
            fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ products: [] }) });
            fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ product: { id: 702, variants: [{ id: 802 }] } }) });

            const result = await createShopifySingleVariantProgram('Robotics', 3500, 10, handle);

            expect(result).toEqual({ shopifyProductId: '702', shopifyVariantId: '802' });
            expect((fetchMock.mock.calls[2][1] as RequestInit).method).toBe('POST');
            const body = JSON.parse((fetchMock.mock.calls[2][1] as RequestInit).body as string);
            expect(body.product.handle).toBe(handle);
        });

        it('returns null and reports when the found product has no variant', async () => {
            mockTokenResponse(fetchMock);
            fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ products: [{ id: 703, variants: [] }] }) });

            expect(await createShopifySingleVariantProgram('Robotics', 3500, 10, handle)).toBeNull();
            expect(fetchMock).toHaveBeenCalledTimes(2);
            expect(logIntegrationError).toHaveBeenCalledWith('shopify', expect.any(Error), expect.objectContaining({ operation: 'createShopifySingleVariantProgram' }));
        });

        it('returns null and creates nothing when the handle lookup fails', async () => {
            mockTokenResponse(fetchMock);
            fetchMock.mockResolvedValueOnce({ ok: false, status: 500, text: async () => 'boom' });

            expect(await createShopifySingleVariantProgram('Robotics', 3500, 10, handle)).toBeNull();
            expect(fetchMock).toHaveBeenCalledTimes(2);
        });
    });
});

describe('mintMemberDiscountCode', () => {
    let originalEnv: NodeJS.ProcessEnv;
    let fetchMock: jest.Mock;

    beforeEach(() => {
        originalEnv = { ...process.env };
        process.env.SHOPIFY_STORE_DOMAIN = 'test.myshopify.com';
        process.env.SHOPIFY_CLIENT_ID = 'test_client_id';
        process.env.SHOPIFY_CLIENT_SECRET = 'test_client_secret';

        fetchMock = jest.fn();
        global.fetch = fetchMock;

        jest.clearAllMocks();
        resetTokenCache();
    });

    afterEach(() => {
        process.env = originalEnv;
        jest.restoreAllMocks();
    });

    it('returns null for a zero/negative discount without calling fetch', async () => {
        const result = await mintMemberDiscountCode({ id: 1, shopifyVariantId: 'variant-1' }, 7, 0);
        expect(result).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns a synthesized code on local (mock active), no network', async () => {
        process.env.CHECKIN_ENV = 'local';
        delete process.env.SHOPIFY_STORE_DOMAIN;
        delete process.env.SHOPIFY_CLIENT_ID;
        delete process.env.SHOPIFY_CLIENT_SECRET;

        const result = await mintMemberDiscountCode({ id: 42, shopifyVariantId: '999888' }, 7, 1000);
        expect(result).toMatch(/^PRG42-H7-[0-9A-F]{8}$/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('creates the discount via GraphQL discountCodeBasicCreate and returns the code', async () => {
        mockTokenResponse(fetchMock);
        fetchMock.mockResolvedValueOnce({
            ok: true,
            json: async () => ({ data: { discountCodeBasicCreate: { codeDiscountNode: { id: 'gid://shopify/DiscountCodeNode/1' }, userErrors: [] } } }),
        });

        const result = await mintMemberDiscountCode({ id: 42, shopifyVariantId: '999888' }, 7, 1000);

        expect(result).toMatch(/^PRG42-H7-[0-9A-F]{8}$/);
        expect(fetchMock).toHaveBeenCalledTimes(2); // token + one GraphQL mutation
        const gqlCall = fetchMock.mock.calls[1];
        expect(String(gqlCall[0])).toContain('/graphql.json');
        const body = JSON.parse((gqlCall[1] as RequestInit).body as string);
        expect(body.query).toContain('discountCodeBasicCreate');
        expect(body.variables.discount).toMatchObject({
            usageLimit: 1,
            appliesOncePerCustomer: true,
            customerSelection: { all: true },
            customerGets: {
                // appliesOnEachItem carries the 'each' per-unit semantics (multi-child carts).
                value: { discountAmount: { amount: '10.00', appliesOnEachItem: true } },
                items: { products: { productVariantsToAdd: ['gid://shopify/ProductVariant/999888'] } },
            },
        });
        expect(body.variables.discount.title).toBe(result);
        expect(body.variables.discount.code).toBe(result);
    });

    it('returns null and does NOT email admins when minting fails (quiet fallback, never blocks checkout)', async () => {
        mockTokenResponse(fetchMock);
        fetchMock.mockResolvedValueOnce({ ok: false, status: 422, text: async () => '{"errors":"bad request"}' });

        const result = await mintMemberDiscountCode({ id: 42, shopifyVariantId: '999888' }, 7, 1000);

        expect(result).toBeNull();
        expect(emailListDecision).not.toHaveBeenCalled();
    });

    it('returns null (quiet fallback) when the mutation reports userErrors', async () => {
        mockTokenResponse(fetchMock);
        fetchMock.mockResolvedValueOnce({
            ok: true,
            json: async () => ({ data: { discountCodeBasicCreate: { codeDiscountNode: null, userErrors: [{ field: ['basicCodeDiscount'], message: 'nope' }] } } }),
        });

        const result = await mintMemberDiscountCode({ id: 42, shopifyVariantId: '999888' }, 7, 1000);

        expect(result).toBeNull();
        expect(emailListDecision).not.toHaveBeenCalled();
        expect(logIntegrationError).toHaveBeenCalled();
    });

    it('returns null without calling fetch when credentials are missing', async () => {
        delete process.env.SHOPIFY_STORE_DOMAIN;
        delete process.env.SHOPIFY_CLIENT_ID;
        delete process.env.SHOPIFY_CLIENT_SECRET;

        const result = await mintMemberDiscountCode({ id: 42, shopifyVariantId: '999888' }, 7, 1000);
        expect(result).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe('createClaimantProduct', () => {
    let originalEnv: NodeJS.ProcessEnv;
    let fetchMock: jest.Mock;

    beforeEach(() => {
        originalEnv = { ...process.env };
        process.env.SHOPIFY_STORE_DOMAIN = 'test.myshopify.com';
        process.env.SHOPIFY_CLIENT_ID = 'test_client_id';
        process.env.SHOPIFY_CLIENT_SECRET = 'test_client_secret';
        fetchMock = jest.fn();
        global.fetch = fetchMock;
        jest.clearAllMocks();
        resetTokenCache();
    });

    afterEach(() => {
        process.env = originalEnv;
        jest.restoreAllMocks();
    });

    function unlistResponse(status: string) {
        return { ok: true, json: async () => ({ data: { productUpdate: { product: { id: 'gid://shopify/Product/710', status }, userErrors: [] } } }) };
    }

    it('returns null for a free program without calling fetch', async () => {
        expect(await createClaimantProduct('Free', null)).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns a synthetic claimant variant id on local (mock active)', async () => {
        process.env.CHECKIN_ENV = 'local';
        delete process.env.SHOPIFY_STORE_DOMAIN;
        delete process.env.SHOPIFY_CLIENT_ID;
        delete process.env.SHOPIFY_CLIENT_SECRET;
        const result = await createClaimantProduct('Test Program', 3500);
        expect(result?.claimantShopifyVariantId).toMatch(/^dev-mock-claimant-variant-/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('creates an untracked draft via REST, then sets UNLISTED via GraphQL', async () => {
        mockTokenResponse(fetchMock);
        fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ product: { id: 710, variants: [{ id: 810 }] } }) });
        fetchMock.mockResolvedValueOnce(unlistResponse('UNLISTED'));

        const result = await createClaimantProduct('Robotics', 3500);

        expect(result).toEqual({ claimantShopifyProductId: '710', claimantShopifyVariantId: '810' });
        const productBody = JSON.parse((fetchMock.mock.calls[1][1] as RequestInit).body as string);
        expect(productBody).toMatchObject({
            product: {
                title: 'Robotics Program Enrollment (reserved seat)',
                status: 'draft',
                published: true,
                variants: [{ price: '35.00', requires_shipping: false, inventory_management: null, inventory_policy: 'continue' }],
            },
        });
        expect(String(fetchMock.mock.calls[2][0])).toContain('/graphql.json');
        const gql = JSON.parse((fetchMock.mock.calls[2][1] as RequestInit).body as string);
        expect(gql.variables).toEqual({ product: { id: 'gid://shopify/Product/710', status: 'UNLISTED' } });
    });

    it('returns null and names the orphan when the status does not come back UNLISTED', async () => {
        mockTokenResponse(fetchMock);
        fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ product: { id: 711, variants: [{ id: 811 }] } }) });
        fetchMock.mockResolvedValueOnce(unlistResponse('ACTIVE'));

        expect(await createClaimantProduct('Old API', 3500)).toBeNull();
        expect(logIntegrationError).toHaveBeenCalledWith('shopify', expect.any(Error), expect.objectContaining({ operation: 'createClaimantProduct', orphanedProductId: '711' }));
    });
    describe('with a handle', () => {
        const handle = 'checkin-program-7-robotics-reserved-seat';

        it('unlists and returns the product already carrying the handle instead of creating another', async () => {
            mockTokenResponse(fetchMock);
            fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ products: [{ id: 720, status: 'active', variants: [{ id: 820 }] }] }) });
            fetchMock.mockResolvedValueOnce(unlistResponse('UNLISTED'));
            fetchMock.mockResolvedValueOnce(descriptions(item(720)));
            fetchMock.mockResolvedValueOnce(described());

            const result = await createClaimantProduct('Robotics', 3500, handle);

            expect(result).toEqual({ claimantShopifyProductId: '720', claimantShopifyVariantId: '820' });
            expect(fetchMock).toHaveBeenCalledTimes(5);
            expect(variablesOf(fetchMock, 4)).toEqual({ product: { id: 'gid://shopify/Product/720', descriptionHtml: `${noticeFor('the Example Makerspace')}` } });
            expect(String(fetchMock.mock.calls[1][0])).toContain(`/products.json?handle=${handle}`);
            expect(String(fetchMock.mock.calls[2][0])).toContain('/graphql.json');
            const gql = JSON.parse((fetchMock.mock.calls[2][1] as RequestInit).body as string);
            expect(gql.variables).toEqual({ product: { id: 'gid://shopify/Product/720', status: 'UNLISTED' } });
        });

        it('creates the draft under the handle when none carries it yet', async () => {
            mockTokenResponse(fetchMock);
            fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ products: [] }) });
            fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ product: { id: 721, variants: [{ id: 821 }] } }) });
            fetchMock.mockResolvedValueOnce(unlistResponse('UNLISTED'));

            const result = await createClaimantProduct('Robotics', 3500, handle);

            expect(result).toEqual({ claimantShopifyProductId: '721', claimantShopifyVariantId: '821' });
            const body = JSON.parse((fetchMock.mock.calls[2][1] as RequestInit).body as string);
            expect(body.product).toMatchObject({ handle, status: 'draft' });
        });

        it('returns null and names the found product when re-unlisting it fails', async () => {
            mockTokenResponse(fetchMock);
            fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ products: [{ id: 722, variants: [{ id: 822 }] }] }) });
            fetchMock.mockResolvedValueOnce(unlistResponse('ACTIVE'));

            expect(await createClaimantProduct('Robotics', 3500, handle)).toBeNull();
            expect(fetchMock).toHaveBeenCalledTimes(3);
            expect(logIntegrationError).toHaveBeenCalledWith('shopify', expect.any(Error), expect.objectContaining({ operation: 'createClaimantProduct', orphanedProductId: '722' }));
        });
    });
});

describe('ensurePlaceNotice', () => {
    let originalEnv: NodeJS.ProcessEnv;
    let fetchMock: jest.Mock;

    beforeEach(() => {
        originalEnv = { ...process.env };
        process.env.SHOPIFY_STORE_DOMAIN = 'test.myshopify.com';
        process.env.SHOPIFY_CLIENT_ID = 'test_client_id';
        process.env.SHOPIFY_CLIENT_SECRET = 'test_client_secret';
        fetchMock = jest.fn();
        global.fetch = fetchMock;
        jest.clearAllMocks();
        resetTokenCache();
        Object.assign(mockNames, { saved: 'Example Makerspace', registered: null });
        jest.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        process.env = originalEnv;
        Object.assign(mockNames, { saved: 'Example Makerspace', registered: null });
        jest.restoreAllMocks();
    });

    it('reads the items in one batch and puts the notice above what staff wrote', async () => {
        mockTokenResponse(fetchMock);
        fetchMock.mockResolvedValueOnce(descriptions(item(1), item(2, '<p>Bring a laptop.</p>')));
        fetchMock.mockResolvedValueOnce(described());
        fetchMock.mockResolvedValueOnce(described());

        expect(await ensurePlaceNotice(['1', '2'])).toBe(2);

        expect(variablesOf(fetchMock, 1)).toEqual({ ids: ['gid://shopify/Product/1', 'gid://shopify/Product/2'] });
        expect(variablesOf(fetchMock, 2)).toEqual({ product: { id: 'gid://shopify/Product/1', descriptionHtml: `${noticeFor('the Example Makerspace')}` } });
        expect(variablesOf(fetchMock, 3)).toEqual({ product: { id: 'gid://shopify/Product/2', descriptionHtml: `${noticeFor('the Example Makerspace')}\n<p>Bring a laptop.</p>` } });
    });

    it('writes nothing when every item already carries the notice', async () => {
        mockTokenResponse(fetchMock);
        fetchMock.mockResolvedValueOnce(descriptions(item(1, noticeFor('the Example Makerspace'))));

        expect(await ensurePlaceNotice(['1'])).toBe(0);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('after the setting changes, replaces the name in the notice and keeps the other text', async () => {
        mockNames.saved = 'New Example Makerspace';
        mockTokenResponse(fetchMock);
        fetchMock.mockResolvedValueOnce(descriptions(item(1, `${noticeFor('the Example Makerspace')}\n<p>Bring a laptop.</p>`)));
        fetchMock.mockResolvedValueOnce(described());

        expect(await ensurePlaceNotice(['1'])).toBe(1);
        expect(variablesOf(fetchMock, 2).product.descriptionHtml).toBe(`${noticeFor('the New Example Makerspace')}\n<p>Bring a laptop.</p>`);
    });

    it.each([
        ['the registered name while the setting is blank', 'Registered Makerspace', 'the Registered Makerspace'],
        ['"our app" when no name can be found', null, 'our'],
    ])('names %s', async (_what, registered, whose) => {
        mockNames.saved = null;
        mockNames.registered = registered;
        mockTokenResponse(fetchMock);
        fetchMock.mockResolvedValueOnce(descriptions(item(1)));
        fetchMock.mockResolvedValueOnce(described());

        expect(await ensurePlaceNotice(['1'])).toBe(1);
        expect(variablesOf(fetchMock, 2).product.descriptionHtml).toBe(noticeFor(whose));
    });

    it('skips an item Shopify no longer has, without an alert', async () => {
        mockTokenResponse(fetchMock);
        fetchMock.mockResolvedValueOnce(descriptions(null));

        expect(await ensurePlaceNotice(['1'])).toBe(0);
        expect(alerts()).toEqual([]);
    });

    it('carries on past a refused write and reports every failure in one alert', async () => {
        const refused = (message: string) => ({ ok: true, json: async () => ({ data: { productUpdate: { product: null, userErrors: [{ field: null, message }] } } }) });
        mockTokenResponse(fetchMock);
        fetchMock.mockResolvedValueOnce(descriptions(item(1), item(2), item(3)));
        fetchMock.mockResolvedValueOnce(refused('first refusal'));
        fetchMock.mockResolvedValueOnce({ ok: false, status: 500, text: async () => 'second refusal' });
        fetchMock.mockResolvedValueOnce(described());

        expect(await ensurePlaceNotice(['1', '2', '3'])).toBe(1);
        expect(alerts()).toEqual([expect.stringMatching(/product 1: .*first refusal.*product 2: .*second refusal/)]);
    });

    it('writes nothing and reports when the read fails', async () => {
        mockTokenResponse(fetchMock);
        fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ errors: [{ message: 'Throttled' }] }) });

        expect(await ensurePlaceNotice(['1'])).toBe(0);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(alerts()).toEqual([expect.stringContaining('Throttled')]);
    });

    it('calls nothing on local, or for ids Shopify never issued', async () => {
        expect(await ensurePlaceNotice(['dev-mock-product-robotics'])).toBe(0);
        process.env.CHECKIN_ENV = 'local';
        expect(await ensurePlaceNotice(['1'])).toBe(0);
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe('syncProgramPrice', () => {
    let originalEnv: NodeJS.ProcessEnv;
    let fetchMock: jest.Mock;

    const program = { id: 7, name: 'Robotics', shopifyVariantId: '111', claimantShopifyVariantId: '222' };

    beforeEach(() => {
        originalEnv = { ...process.env };
        delete process.env.CHECKIN_ENV;
        process.env.SHOPIFY_STORE_DOMAIN = 'test.myshopify.com';
        process.env.SHOPIFY_CLIENT_ID = 'test_client_id';
        process.env.SHOPIFY_CLIENT_SECRET = 'test_client_secret';

        fetchMock = jest.fn();
        global.fetch = fetchMock;

        jest.clearAllMocks();
        resetTokenCache();
    });

    afterEach(() => {
        process.env = originalEnv;
        jest.restoreAllMocks();
    });

    it('sets the base price on both the public and the claimant variant', async () => {
        mockTokenResponse(fetchMock);
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });

        const result = await syncProgramPrice(program, 12500);

        expect(result).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(3); // token + 2 variant PUTs
        const puts = fetchMock.mock.calls.slice(1);
        expect(puts.map(([url]) => String(url))).toEqual([
            expect.stringContaining('/admin/api/2026-01/variants/111.json'),
            expect.stringContaining('/admin/api/2026-01/variants/222.json'),
        ]);
        for (const [, init] of puts) {
            expect((init as RequestInit).method).toBe('PUT');
            expect(JSON.parse((init as RequestInit).body as string).variant.price).toBe('125.00');
        }
    });

    it('updates only the public variant when the program has no claimant product', async () => {
        mockTokenResponse(fetchMock);
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });

        const result = await syncProgramPrice({ ...program, claimantShopifyVariantId: null }, 5000);

        expect(result).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(String(fetchMock.mock.calls[1][0])).toContain('variants/111.json');
    });

    it('no-ops successfully (no fetch, no alert) when the program has no variants', async () => {
        const result = await syncProgramPrice({ id: 7, name: 'Free', shopifyVariantId: null, claimantShopifyVariantId: null }, 0);

        expect(result).toBe(true);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(logIntegrationError).not.toHaveBeenCalled();
    });

    it.each([0, null])('never pushes a base of %p: alerts admins and returns false', async (base) => {

        const result = await syncProgramPrice(program, base);

        expect(result).toBe(false);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(logIntegrationError).toHaveBeenCalledWith('shopify', expect.any(Error), expect.objectContaining({ operation: 'syncProgramPrice', programId: 7 }));
        expect(alerts()).toContainEqual(expect.stringContaining('price for program'));
    });

    it('returns false and alerts admins when a variant update fails', async () => {
        mockTokenResponse(fetchMock);
        fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
        fetchMock.mockResolvedValueOnce({ ok: false, status: 404, text: async () => 'Not Found' });

        const result = await syncProgramPrice(program, 12500);

        expect(result).toBe(false);
        expect(logIntegrationError).toHaveBeenCalledWith('shopify', expect.objectContaining({ message: expect.stringContaining('222') }), expect.objectContaining({ operation: 'syncProgramPrice' }));
        expect(alerts()).toContainEqual(expect.stringContaining('out of date'));
    });

    it('returns false and alerts admins without fetching when credentials are missing', async () => {
        delete process.env.SHOPIFY_STORE_DOMAIN;
        delete process.env.SHOPIFY_CLIENT_ID;
        delete process.env.SHOPIFY_CLIENT_SECRET;

        const result = await syncProgramPrice(program, 12500);

        expect(result).toBe(false);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(logIntegrationError).toHaveBeenCalledWith('shopify', expect.any(Error), expect.objectContaining({ operation: 'syncProgramPrice' }));
    });

    it('logs and succeeds without fetching when the Shopify mock is active', async () => {
        process.env.CHECKIN_ENV = 'local';
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        const result = await syncProgramPrice(program, 12500);

        expect(result).toBe(true);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('125.00'));
    });
});
