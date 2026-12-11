/**
 * @jest-environment node
 */
import { DEV_SEED_TAG, devStoreAdmin, ensureDevStoreCatalog, type DevStoreAdmin } from "@/lib/dev/devStoreSetup";
import { DEV_SEED_MEMBERSHIP_HANDLE, DEV_SEED_PROGRAMS, DEV_SEED_VOLUNTEER_DISCOUNT_CODE, devSeedProgramHandle } from "@/lib/dev/linkNames";

const allHandles = DEV_SEED_PROGRAMS.flatMap((name) => [devSeedProgramHandle(name, "public"), devSeedProgramHandle(name, "claimant")]);

function fakeAdmin(products: Map<string, { id: string; variantTitles: string[] }>, codes: Set<string>) {
    const admin = {
        productByHandle: jest.fn(async (handle: string) => products.get(handle) ?? null),
        createProduct: jest.fn(async () => "900"),
        addYearVariant: jest.fn(async () => undefined),
        discountCodeExists: jest.fn(async (code: string) => codes.has(code)),
        createVolunteerDiscount: jest.fn(async () => undefined),
    } satisfies DevStoreAdmin;
    return admin;
}

it("creates the membership product with both years, every program's two products and the volunteer code on an empty store", async () => {
    const admin = fakeAdmin(new Map(), new Set());
    const report = await ensureDevStoreCatalog(admin, [2026, 2027]);

    expect(admin.createProduct).toHaveBeenCalledWith(expect.objectContaining({ handle: DEV_SEED_MEMBERSHIP_HANDLE, years: ["2026", "2027"] }));
    for (const handle of allHandles) expect(admin.createProduct).toHaveBeenCalledWith(expect.objectContaining({ handle }));
    expect(admin.createProduct).toHaveBeenCalledTimes(1 + allHandles.length);
    expect(admin.addYearVariant).not.toHaveBeenCalled();
    expect(admin.createVolunteerDiscount).toHaveBeenCalledWith(DEV_SEED_VOLUNTEER_DISCOUNT_CODE, "900");
    expect(report.present).toEqual([]);
});

it("adds only the missing membership year to an existing membership product", async () => {
    const products = new Map(allHandles.map((h) => [h, { id: "1", variantTitles: ["Default Title"] }]));
    products.set(DEV_SEED_MEMBERSHIP_HANDLE, { id: "100", variantTitles: ["2026"] });
    const admin = fakeAdmin(products, new Set([DEV_SEED_VOLUNTEER_DISCOUNT_CODE]));
    const report = await ensureDevStoreCatalog(admin, [2026, 2027]);

    expect(admin.addYearVariant).toHaveBeenCalledWith("100", "2027", expect.any(String));
    expect(admin.addYearVariant).toHaveBeenCalledTimes(1);
    expect(admin.createProduct).not.toHaveBeenCalled();
    expect(report.created).toEqual([`variant "2027" on "${DEV_SEED_MEMBERSHIP_HANDLE}"`]);
});

it("creates nothing when the whole catalog is already there", async () => {
    const products = new Map(allHandles.map((h) => [h, { id: "1", variantTitles: ["Default Title"] }]));
    products.set(DEV_SEED_MEMBERSHIP_HANDLE, { id: "100", variantTitles: ["2026", "2027"] });
    const admin = fakeAdmin(products, new Set([DEV_SEED_VOLUNTEER_DISCOUNT_CODE]));
    const report = await ensureDevStoreCatalog(admin, [2026, 2027]);

    expect(admin.createProduct).not.toHaveBeenCalled();
    expect(admin.addYearVariant).not.toHaveBeenCalled();
    expect(admin.createVolunteerDiscount).not.toHaveBeenCalled();
    expect(report.created).toEqual([]);
});

describe("devStoreAdmin", () => {
    let fetchMock: jest.SpiedFunction<typeof fetch>;
    beforeEach(() => {
        fetchMock = jest.spyOn(global, "fetch");
    });
    afterEach(() => fetchMock.mockRestore());
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

    it("creates a membership product tagged dev-seed with a variant per year", async () => {
        fetchMock.mockResolvedValue(json({ product: { id: 55 } }));
        const id = await devStoreAdmin("dev.myshopify.com", "tok").createProduct({ title: "t", handle: DEV_SEED_MEMBERSHIP_HANDLE, years: ["2026"], price: "1.00" });

        expect(id).toBe("55");
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toMatch(/^https:\/\/dev\.myshopify\.com\/admin\/api\/[^/]+\/products\.json$/);
        expect(JSON.parse(init.body as string).product).toMatchObject({
            handle: DEV_SEED_MEMBERSHIP_HANDLE,
            tags: DEV_SEED_TAG,
            variants: [{ option1: "2026", price: "1.00" }],
        });
    });

    it("reads a discount code's existence by code", async () => {
        fetchMock.mockResolvedValueOnce(json({ data: { codeDiscountNodeByCode: { id: "gid://x" } } }));
        fetchMock.mockResolvedValueOnce(json({ data: { codeDiscountNodeByCode: null } }));
        const admin = devStoreAdmin("dev.myshopify.com", "tok");

        await expect(admin.discountCodeExists("A")).resolves.toBe(true);
        await expect(admin.discountCodeExists("B")).resolves.toBe(false);
        expect(JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string).variables).toEqual({ code: "A" });
    });

    it("throws on a failed call rather than reading it as missing", async () => {
        fetchMock.mockResolvedValue(new Response("nope", { status: 403 }));
        await expect(devStoreAdmin("dev.myshopify.com", "tok").productByHandle("x")).rejects.toThrow(/403/);
    });
});
