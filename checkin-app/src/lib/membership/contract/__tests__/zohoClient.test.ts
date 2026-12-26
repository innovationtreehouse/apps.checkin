/**
 * @jest-environment node
 */
import {
    getAccessToken,
    createRequest,
    getEmbeddedSignUrl,
    getRequestStatus,
    recallRequest,
    submitRequest,
    ZohoError,
    _resetTokenCache,
} from "@/lib/membership/contract/zohoClient";
import * as zohoClient from "@/lib/membership/contract/zohoClient";

const ORIGINAL_ENV = { ...process.env };

function mockFetchOnce(body: unknown, ok = true, status = 200) {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok,
        status,
        json: async () => body,
        text: async () => JSON.stringify(body),
    });
}

describe("zohoClient", () => {
    beforeEach(() => {
        process.env.ZOHO_CLIENT_ID = "cid";
        process.env.ZOHO_CLIENT_SECRET = "csecret";
        process.env.ZOHO_REFRESH_TOKEN = "rtoken";
        delete process.env.ZOHO_ACCOUNTS_URL;
        delete process.env.ZOHO_SIGN_API;
        _resetTokenCache();
        global.fetch = jest.fn();
    });
    afterAll(() => {
        process.env = { ...ORIGINAL_ENV };
    });

    it("caches the access token across calls (one token exchange)", async () => {
        mockFetchOnce({ access_token: "tok-123", expires_in: 3600 });
        const a = await getAccessToken();
        const b = await getAccessToken();
        expect(a).toBe("tok-123");
        expect(b).toBe("tok-123");
        expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it("throws ZohoError when OAuth secrets are missing", async () => {
        delete process.env.ZOHO_REFRESH_TOKEN;
        await expect(getAccessToken()).rejects.toBeInstanceOf(ZohoError);
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it("createRequest returns request/action/document ids on success", async () => {
        mockFetchOnce({
            status: "success",
            requests: {
                request_id: "req-1",
                actions: [{ action_id: "act-1" }],
                document_ids: [{ document_id: "doc-1" }],
            },
        });
        const result = await createRequest({
            token: "t",
            pdf: Buffer.from("%PDF-1.4 fake"),
            filename: "a.pdf",
            recipientEmail: "x@example.com",
            recipientName: "X",
            requestName: "Agreement",
            expirationDays: 15,
            redirectPages: {
                sign_completed: "https://app.example.com/membership?signed=1",
                sign_success: "https://app.example.com/membership?signed=1",
                sign_declined: "https://app.example.com/membership?declined=1",
                sign_later: "https://app.example.com/membership",
            },
        });
        expect(result).toEqual({ requestId: "req-1", actionId: "act-1", documentId: "doc-1" });
        // redirect_pages must ride in the create payload so the embedded signer is
        // returned to checkin after signing (not stranded on Zoho's page).
        const sentData = JSON.parse(
            ((global.fetch as jest.Mock).mock.calls[0][1].body as FormData).get("data") as string,
        );
        expect(sentData.requests.redirect_pages.sign_completed).toContain("/membership?signed=1");
    });

    it("createRequest throws when Zoho reports a non-success status", async () => {
        mockFetchOnce({ status: "failure", message: "nope" });
        await expect(
            createRequest({
                token: "t",
                pdf: Buffer.from("x"),
                filename: "a.pdf",
                recipientEmail: "x@example.com",
                recipientName: "X",
                requestName: "Agreement",
                expirationDays: 15,
                redirectPages: {
                    sign_completed: "https://app.example.com/membership?signed=1",
                    sign_success: "https://app.example.com/membership?signed=1",
                    sign_declined: "https://app.example.com/membership?declined=1",
                    sign_later: "https://app.example.com/membership",
                },
            }),
        ).rejects.toBeInstanceOf(ZohoError);
    });

    it.each([
        ["request id", { actions: [{ action_id: "act-1" }], document_ids: [{ document_id: "doc-1" }] }],
        ["action id", { request_id: "req-1", actions: [], document_ids: [{ document_id: "doc-1" }] }],
        ["document id", { request_id: "req-1", actions: [{ action_id: "act-1" }], document_ids: [] }],
    ])("createRequest refuses a success that carries no %s, rather than storing half a request", async (_label, requests) => {
        mockFetchOnce({ status: "success", requests });
        const page = "https://app.example.com/membership";
        await expect(
            createRequest({
                token: "t",
                pdf: Buffer.from("x"),
                filename: "a.pdf",
                recipientEmail: "x@example.com",
                recipientName: "X",
                requestName: "Agreement",
                expirationDays: 15,
                redirectPages: { sign_completed: page, sign_success: page, sign_declined: page, sign_later: page },
            }),
        ).rejects.toBeInstanceOf(ZohoError);
    });

    describe("submitRequest", () => {
        const submit = () => submitRequest({
            token: "t",
            requestId: "req-1",
            actionId: "act-1",
            documentId: "doc-1",
            recipientEmail: "x@example.com",
            recipientName: "Xan Signer",
            lastPageNo: 3,
            pageWidth: 600,
            pageHeight: 800,
            fieldSpecs: [
                { field_type_name: "Signature", field_name: "Signature", field_label: "Signature", is_mandatory: true, x_pct: 10, y_pct: 50, w_pct: 20, h_pct: 5 },
                { field_type_name: "Textfield", field_name: "PrintedName", field_label: "Printed Name", is_mandatory: true, x_pct: 10, y_pct: 75, w_pct: 20, h_pct: 5 },
            ],
            prefill: { PrintedName: "Xan Signer" },
        });

        it("places the fields on the last page for the one signer, who stays embedded", async () => {
            mockFetchOnce({ status: "success" });
            await submit();

            const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
            expect(url).toBe("https://sign.zoho.com/api/v1/requests/req-1/submit");
            expect(init.method).toBe("POST");
            const { requests } = JSON.parse((init.body as FormData).get("data") as string);
            expect(requests.actions).toEqual([{
                action_id: "act-1",
                recipient_name: "Xan Signer",
                recipient_email: "x@example.com",
                action_type: "SIGN",
                is_embedded: true,
                fields: [
                    expect.objectContaining({ field_name: "Signature", document_id: "doc-1", page_no: 3, x_coord: 60, y_coord: 400, abs_width: 120, abs_height: 40, is_mandatory: true }),
                    expect.objectContaining({ field_name: "PrintedName", document_id: "doc-1", page_no: 3, x_coord: 60, y_coord: 600, default_value: "Xan Signer" }),
                ],
            }]);
        });

        it("throws when Zoho refuses it, by HTTP status or in the body", async () => {
            mockFetchOnce({ status: "failure" }, false, 400);
            await expect(submit()).rejects.toBeInstanceOf(ZohoError);
            mockFetchOnce({ status: "failure" });
            await expect(submit()).rejects.toBeInstanceOf(ZohoError);
        });
    });

    it("getEmbeddedSignUrl returns the sign_url and passes host", async () => {
        mockFetchOnce({ sign_url: "https://sign.zoho.com/embed/abc" });
        const url = await getEmbeddedSignUrl({ token: "t", requestId: "req-1", actionId: "act-1", host: "https://app.example.com" });
        expect(url).toBe("https://sign.zoho.com/embed/abc");
        const calledUrl = (global.fetch as jest.Mock).mock.calls[0][0] as URL;
        expect(calledUrl.toString()).toContain("/requests/req-1/actions/act-1/embedtoken");
        expect(calledUrl.searchParams.get("host")).toBe("https://app.example.com");
    });

    it("getRequestStatus normalizes completed / in-flight / dead request states", async () => {
        mockFetchOnce({ requests: { request_status: "completed" } });
        await expect(getRequestStatus("t", "req-1")).resolves.toBe("completed");

        mockFetchOnce({ requests: { request_status: "inprogress" } });
        await expect(getRequestStatus("t", "req-1")).resolves.toBe("in_progress");

        // Declined and expired requests can never be signed — they must surface as
        // terminal so the caller creates a fresh request.
        for (const dead of ["declined", "expired", "recalled"]) {
            mockFetchOnce({ requests: { request_status: dead } });
            await expect(getRequestStatus("t", "req-1")).resolves.toBe("terminal");
        }
    });

    it("recallRequest POSTs /requests/{id}/recall and surfaces a failure as ZohoError", async () => {
        mockFetchOnce({ code: 0, status: "success", message: "Document has been recalled" });
        await expect(recallRequest("t", "req-1")).resolves.toBeUndefined();
        const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
        expect(url).toBe("https://sign.zoho.com/api/v1/requests/req-1/recall");
        expect(init.method).toBe("POST");

        mockFetchOnce({ code: 4003, status: "failure" }, false, 400);
        await expect(recallRequest("t", "req-1")).rejects.toBeInstanceOf(ZohoError);
    });

    describe("the error for a reply the app can't use", () => {
        const page = "https://app.example.com/membership";
        const signer = { recipientEmail: "sam@example.com", recipientName: "Sam Signer" };
        const calls: [string, () => Promise<unknown>][] = [
            ["Zoho token exchange", () => getAccessToken()],
            ["Zoho createRequest", () => createRequest({
                token: "t", pdf: Buffer.from("x"), filename: "a.pdf", ...signer, requestName: "Agreement", expirationDays: 15,
                redirectPages: { sign_completed: page, sign_success: page, sign_declined: page, sign_later: page },
            })],
            ["Zoho submitRequest", () => submitRequest({
                token: "t", requestId: "req-1", actionId: "act-1", documentId: "doc-1", ...signer, lastPageNo: 1, pageWidth: 600, pageHeight: 800, fieldSpecs: [],
            })],
            ["Zoho embedtoken", () => getEmbeddedSignUrl({ token: "t", requestId: "req-1", actionId: "act-1", host: "https://app.example.com" })],
            ["Zoho getRequestStatus", () => getRequestStatus("t", "req-1")],
            ["Zoho recallRequest", () => recallRequest("t", "req-1")],
        ];
        const refusal = {
            code: 4003,
            status: "failure",
            message: "Sam Signer <sam@example.com> cannot sign",
            refresh_token: "secret-token",
            requests: { actions: [{ recipient_name: "Sam Signer", recipient_email: "sam@example.com" }] },
        };

        function mockTextOnce(text: string, status: number) {
            (global.fetch as jest.Mock).mockResolvedValueOnce(new Response(text, { status }));
        }

        async function errorFrom(call: () => Promise<unknown>): Promise<ZohoError> {
            const error = await call().then(() => null, (e: unknown) => e);
            if (!(error instanceof ZohoError)) throw new Error(`expected a ZohoError, got ${String(error)}`);
            // The stack is stored beside the message, so it is held to the same rule.
            expect(`${error.message} ${error.stack}`).not.toMatch(/Sam Signer|sam@example\.com|secret-token/);
            return error;
        }

        it.each(calls)("%s: a refusal keeps the status and Zoho's code, and none of the reply's text", async (label, call) => {
            mockTextOnce(JSON.stringify(refusal), 400);
            expect((await errorFrom(call)).message).toBe(`${label} failed (HTTP 400, Zoho code 4003)`);
        });

        it.each(calls)("%s: a refusal that isn't JSON, is empty or has no code keeps the status alone", async (label, call) => {
            for (const text of ["<html>Sam Signer sam@example.com</html>", "", "null", JSON.stringify({ message: "sam@example.com" })]) {
                mockTextOnce(text, 502);
                expect((await errorFrom(call)).message).toBe(`${label} failed (HTTP 502)`);
            }
        });

        it.each(calls)("%s: a 200 that isn't JSON is refused without quoting it", async (label, call) => {
            for (const text of ["Sam Signer sam@example.com", ""]) {
                mockTextOnce(text, 200);
                expect((await errorFrom(call)).message).toBe(`${label} returned an unreadable reply (HTTP 200)`);
            }
        });

        it.each([
            ["Zoho token exchange", "Zoho token exchange returned no access_token"],
            ["Zoho createRequest", "Zoho createRequest failed"],
            ["Zoho submitRequest", "Zoho submitRequest failed"],
            ["Zoho embedtoken", "Zoho embedtoken reply is missing sign_url"],
            ["Zoho recallRequest", "Zoho recallRequest failed"],
        ])("%s: a 200 whose body is a refusal keeps Zoho's code and none of the reply's text", async (label, problem) => {
            mockTextOnce(JSON.stringify(refusal), 200);
            expect((await errorFrom(new Map(calls).get(label)!)).message).toBe(`${problem} (HTTP 200, Zoho code 4003)`);
        });

        it("names the ids a created request came back without", async () => {
            mockTextOnce(JSON.stringify({ ...refusal, code: 0, status: "success" }), 200);
            expect((await errorFrom(new Map(calls).get("Zoho createRequest")!)).message)
                .toBe("Zoho createRequest reply is missing request id, action id, document id (HTTP 200, Zoho code 0)");
        });

        it("leaves out a code that isn't a number", async () => {
            mockTextOnce(JSON.stringify({ code: "sam@example.com" }), 400);
            expect((await errorFrom(() => recallRequest("t", "req-1"))).message).toBe("Zoho recallRequest failed (HTTP 400)");
        });
    });

    it("rejects with a ZohoError timeout when the connection hangs (never resolves)", async () => {
        // Drive the deadline manually: the per-request AbortSignal.timeout is replaced with a
        // controller we fire ourselves, standing in for the timeout elapsing. The fetch only
        // settles on abort — a hung TCP connection that would otherwise never resolve.
        const deadline = new AbortController();
        const timeoutSpy = jest.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
        (global.fetch as jest.Mock).mockImplementation(
            (_url, init: RequestInit) =>
                new Promise((_resolve, reject) => {
                    const signal = init.signal as AbortSignal;
                    signal.addEventListener("abort", () => reject(signal.reason));
                }),
        );

        const p = getAccessToken();
        deadline.abort(new DOMException("The operation timed out", "TimeoutError"));
        await expect(p).rejects.toThrow(/Zoho token exchange timed out after 20000ms/);
        timeoutSpy.mockRestore();
    });
});

describe("zohoClient exports", () => {
    it("offers no call that downloads a signed document", () => {
        const calls = Object.entries(zohoClient).filter(([, value]) => typeof value === "function" && !/^[A-Z]/.test(value.name)).map(([name]) => name);
        expect(calls.sort()).toEqual(["_resetTokenCache", "createRequest", "getAccessToken", "getEmbeddedSignUrl", "getRequestStatus", "recallRequest", "submitRequest"]);
    });
});
