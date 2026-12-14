import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * `sendTemplated` and the email outbox are the only ways app code sends an email: a text
 * scan of `checkin-app/src` for a `sendEmail` or `deliverEmail` call or import outside the
 * transport, the template send door and the outbox, which renders through the template
 * registry. Test files and `__mocks__` are exempt.
 *
 * Blind spot: a call through a renamed reference that never names `sendEmail`
 * (a namespace import used as `mail["send" + "Email"](...)`) escapes the scan.
 */

const SRC = join(__dirname, "..", "..", "..");
const DOORS = ["lib/email.ts", "lib/email-templates/send.ts"];
const uses = (name: string) => [new RegExp(`\\b${name}\\s*\\(`), new RegExp(`import\\s*(type\\s*)?\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from`)];
const USES_SEND_EMAIL = uses("sendEmail");
const DELIVER_DOORS = ["lib/emailTransport.ts", "lib/email.ts", "lib/emailOutbox.ts"];
const USES_DELIVER_EMAIL = uses("deliverEmail");

function walk(dir: string, out: string[] = []): string[] {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (["node_modules", "generated", "__tests__", "__mocks__"].includes(e.name)) continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p, out);
        else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p);
    }
    return out;
}

describe("sendEmail stays behind the template door", () => {
    const files = walk(SRC).map((f) => relative(SRC, f).split("\\").join("/"));

    it("finds both doors", () => {
        expect(files).toEqual(expect.arrayContaining(DOORS));
    });

    it("no other source file calls or imports sendEmail (send through sendTemplated instead)", () => {
        const offenders = files.filter((f) => !DOORS.includes(f) && USES_SEND_EMAIL.some((re) => re.test(readFileSync(join(SRC, f), "utf8"))));
        expect(offenders).toEqual([]);
    });

    it("no file outside the transport and the outbox calls or imports deliverEmail", () => {
        expect(files).toEqual(expect.arrayContaining(DELIVER_DOORS));
        const offenders = files.filter((f) => !DELIVER_DOORS.includes(f) && USES_DELIVER_EMAIL.some((re) => re.test(readFileSync(join(SRC, f), "utf8"))));
        expect(offenders).toEqual([]);
    });
});
