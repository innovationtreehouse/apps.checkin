import {
    classifyPeople,
    DevDataCheckRefused,
    isAllowedDatabase,
    runDevDataCheck,
    type DataCheckDb,
} from "@/lib/dev/dataCheck";

const SEEDED = "parent.family@example.com";
const ORG = "staff@innovationtreehouse.org";
const OTHER = "someone@other.invalid";
const LOCAL_URL = "postgresql://u:p@localhost:5432/checkmein";
const REMOTE_URL = "postgresql://u:p@db.remote.invalid:5432/checkmein";

describe("classifyPeople", () => {
    it("flags people and households that are neither seeded nor org accounts", () => {
        const people = [
            { id: 1, email: SEEDED, householdId: 10 },
            { id: 2, email: null, householdId: 10 }, // emailless child in a seeded household
            { id: 3, email: ORG, householdId: 11 },
            { id: 4, email: OTHER, householdId: 12 },
            { id: 5, email: null, householdId: 12 }, // emailless child in an unseeded household
            { id: 7, email: "Mixed.Case@Example.COM", householdId: 13 },
            { id: 8, email: SEEDED.replace("parent", "other"), householdId: 14 },
            { id: 9, email: OTHER.replace("someone", "another"), householdId: 14 },
        ];
        const result = classifyPeople(people, [10, 11, 12, 13, 14, 15]);

        expect([...result.people].sort()).toEqual([4, 5, 9]);
        // 12 has an unseeded email; 14 mixes seeded and unseeded; 15 has nobody in it.
        expect([...result.households].sort()).toEqual([12, 14, 15]);
        expect(result.seededPeople).toBe(4);
        expect(result.orgAccounts).toBe(1);
    });
});

describe("runDevDataCheck", () => {
    const original = process.env.CHECKIN_ENV;
    afterEach(() => {
        process.env.CHECKIN_ENV = original;
    });

    function fakeDb(database = "checkin_dev") {
        const statements: string[] = [];
        const tx = {
            $executeRawUnsafe: jest.fn(async (sql: string) => {
                statements.push(sql);
                return 0;
            }),
            $queryRawUnsafe: jest.fn(async (sql: string) => {
                statements.push(sql);
                if (sql.includes("current_database()")) return [{ name: database }];
                if (sql.includes('FROM "Person"') && sql.includes("email")) {
                    return [
                        { id: 1, email: SEEDED, householdId: 10 },
                        { id: 4, email: OTHER, householdId: 12 },
                    ];
                }
                if (sql.includes('FROM "Household"')) return [{ id: 10 }, { id: 12 }];
                if (sql.includes("pg_constraint")) {
                    return [
                        { tbl: '"ProgramParticipant"', col: "personId", ref: '"Person"' },
                        { tbl: '"ProgramParticipant"', col: "programId", ref: '"Program"' },
                    ];
                }
                if (sql.includes("count(*)")) return [{ n: 2 }];
                if (sql.includes("DISTINCT")) return [{ id: "7" }];
                return [];
            }),
        };
        const db: DataCheckDb = { $transaction: jest.fn(async (fn) => fn(tx)) };
        return { db, statements };
    }

    it.each(["prod", "stg", "", undefined])("refuses to run when CHECKIN_ENV is %p", async (env) => {
        if (env === undefined) delete process.env.CHECKIN_ENV;
        else process.env.CHECKIN_ENV = env;
        const { db } = fakeDb();
        await expect(runDevDataCheck(db)).rejects.toThrow(/dev or local/);
        expect(db.$transaction).not.toHaveBeenCalled();
    });

    it("refuses prod's compose database, which the host check alone accepts", async () => {
        process.env.CHECKIN_ENV = "prod";
        const { db } = fakeDb("checkmein");
        await expect(runDevDataCheck(db, "postgresql://u:p@db:5432/checkmein")).rejects.toThrow(/dev or local/);
        expect(db.$transaction).not.toHaveBeenCalled();
    });

    it.each([
        ["dev", "checkmein"],
        ["dev", "checkin_prod"],
        ["local", "checkin_prod"],
        ["local", "checkin_dev_copy"],
    ])("refuses to read when CHECKIN_ENV is %p and the database is %p", async (env, database) => {
        process.env.CHECKIN_ENV = env;
        const { db, statements } = fakeDb(database);
        await expect(runDevDataCheck(db, LOCAL_URL)).rejects.toThrow(DevDataCheckRefused);
        expect(statements.some((s) => s.includes('"Person"'))).toBe(false);
    });

    it.each([
        ["dev", "checkin_dev"],
        ["local", "checkmein"],
        ["local", "checkin_test_abc_1"],
    ])("runs when CHECKIN_ENV is %p and the database is %p", async (env, database) => {
        process.env.CHECKIN_ENV = env;
        const { db } = fakeDb(database);
        await expect(runDevDataCheck(db, LOCAL_URL)).resolves.toBeDefined();
    });

    it("refuses a local database named checkmein on a remote host", async () => {
        process.env.CHECKIN_ENV = "local";
        const { db, statements } = fakeDb("checkmein");
        await expect(runDevDataCheck(db, REMOTE_URL)).rejects.toThrow(DevDataCheckRefused);
        expect(statements.some((s) => s.includes('"Person"'))).toBe(false);
    });

    it("reads inside a read-only transaction and reports counts with no personal data", async () => {
        process.env.CHECKIN_ENV = "dev";
        const { db, statements } = fakeDb();
        const report = await runDevDataCheck(db, REMOTE_URL);

        expect(statements[0]).toBe("SET TRANSACTION READ ONLY");
        expect(statements.slice(1).every((s) => /^\s*SELECT/i.test(s))).toBe(true);
        expect(report.people).toEqual({ total: 2, seeded: 1, orgAccounts: 0, notSeeded: 1 });
        expect(report.households).toEqual({ total: 2, notSeeded: 1 });
        expect(report.linkedRows).toEqual([{ table: "ProgramParticipant", column: "personId", rows: 2 }]);
        expect(report.linkedRecords).toEqual({ Program: 1 });
        expect(JSON.stringify(report)).not.toMatch(/@|other\.invalid|example\.com/);
    });
});

describe("runDevDataCheck linked-record traversal", () => {
    const original = process.env.CHECKIN_ENV;
    afterEach(() => {
        process.env.CHECKIN_ENV = original;
    });

    // Rows per table: each column holds the id it points at, null for none.
    const TABLES: Record<string, Record<string, number | null>[]> = {
        '"RSVP"': [
            { personId: 4, eventId: 100 },
            { personId: 4, eventId: 101 },
            { personId: 1, eventId: 102 },
        ],
        '"Visit"': [
            { personId: 4, associatedEventId: 100 },
            { personId: 4, associatedEventId: null },
        ],
        '"EmergencyContact"': [{ householdId: 12 }],
        '"TrustedAdult"': [{ householdId: 16 }],
        '"HouseholdMember"': [{ householdId: 12, personId: 4 }],
        '"Note"': [{ personId: 1 }],
    };
    const FOREIGN_KEYS = [
        { tbl: '"RSVP"', col: "personId", ref: '"Person"' },
        { tbl: '"RSVP"', col: "eventId", ref: '"Event"' },
        { tbl: '"Visit"', col: "personId", ref: '"Person"' },
        { tbl: '"Visit"', col: "associatedEventId", ref: '"Event"' },
        { tbl: '"EmergencyContact"', col: "householdId", ref: '"Household"' },
        { tbl: '"TrustedAdult"', col: "householdId", ref: '"Household"' },
        { tbl: '"HouseholdMember"', col: "householdId", ref: '"Household"' },
        { tbl: '"HouseholdMember"', col: "personId", ref: '"Person"' },
        { tbl: '"Note"', col: "personId", ref: '"Person"' },
    ];

    // Households 15 and 16 have nobody in them; a trusted adult still points at 16.
    function graphDb(householdIds = [10, 12]) {
        const tx = {
            $executeRawUnsafe: jest.fn(async () => 0),
            $queryRawUnsafe: jest.fn(async (sql: string, ids?: number[]) => {
                if (sql.includes("current_database()")) return [{ name: "checkin_dev" }];
                if (sql.includes("pg_constraint")) return FOREIGN_KEYS;
                if (sql.includes('FROM "Person"')) {
                    return [
                        { id: 1, email: SEEDED, householdId: 10 },
                        { id: 4, email: OTHER, householdId: 12 },
                    ];
                }
                if (sql.includes('FROM "Household"')) return householdIds.map((id) => ({ id }));
                const table = /FROM ("\w+")/.exec(sql)![1];
                const where = /"(\w+)" = ANY/.exec(sql)![1];
                const rows = TABLES[table].filter((r) => ids!.includes(r[where] as number));
                if (sql.includes("count(*)")) return [{ n: rows.length }];
                const column = /DISTINCT "(\w+)"/.exec(sql)![1];
                const notNull = new RegExp(`"${column}" IS NOT NULL`).test(sql);
                const reached = rows.map((r) => r[column]).filter((v) => !notNull || v !== null);
                return [...new Set(reached)].map((id) => ({ id: String(id) }));
            }),
        };
        const db: DataCheckDb = { $transaction: jest.fn(async (fn) => fn(tx)) };
        return db;
    }

    it("counts the rows on every foreign key to a flagged person or household", async () => {
        process.env.CHECKIN_ENV = "dev";
        const report = await runDevDataCheck(graphDb(), REMOTE_URL);

        expect(report.linkedRows).toEqual([
            { table: "RSVP", column: "personId", rows: 2 },
            { table: "Visit", column: "personId", rows: 2 },
            { table: "EmergencyContact", column: "householdId", rows: 1 },
            { table: "HouseholdMember", column: "householdId", rows: 1 },
            { table: "HouseholdMember", column: "personId", rows: 1 },
        ]);
    });

    it.each([
        ["leaves out an empty household no row points at", [10, 15], 0],
        ["counts an empty household a row still points at", [10, 16], 1],
        ["counts a household with an outside email", [10, 12], 1],
    ])("%s", async (_name, householdIds, notSeeded) => {
        process.env.CHECKIN_ENV = "dev";
        const report = await runDevDataCheck(graphDb(householdIds), REMOTE_URL);

        expect(report.households).toEqual({ total: 2, notSeeded });
    });

    it("counts each record reached through the linking rows once, skipping nulls and the person and household tables", async () => {
        process.env.CHECKIN_ENV = "dev";
        const report = await runDevDataCheck(graphDb(), REMOTE_URL);

        // Event 100 is reached through both RSVP and Visit; 102 belongs to the seeded person.
        expect(report.linkedRecords).toEqual({ Event: 2 });
    });
});

describe("isAllowedDatabase", () => {
    it.each([
        ["postgresql://u:p@localhost:5432/x", true],
        ["postgresql://u:p@127.0.0.1:5432/x", true],
        ["postgresql://u:p@[::1]:5432/x", true],
        ["postgresql://u:p@db:5432/x", true],
        ["postgresql://u:p@db.remote.invalid:5432/x", false],
        ["not a url", false],
        [undefined, false],
    ])("under local, accepts checkmein at %p: %p", (url, allowed) => {
        expect(isAllowedDatabase("local", "checkmein", url)).toBe(allowed);
    });

    it("checks the receipt database by its own names", () => {
        expect(isAllowedDatabase("dev", "receipt_dev", REMOTE_URL, "receipt")).toBe(true);
        expect(isAllowedDatabase("dev", "receipt_prod", REMOTE_URL, "receipt")).toBe(false);
        expect(isAllowedDatabase("dev", "checkin_dev", REMOTE_URL, "receipt")).toBe(false);
        expect(isAllowedDatabase("local", "receipt", LOCAL_URL, "receipt")).toBe(true);
        expect(isAllowedDatabase("local", "receipt", REMOTE_URL, "receipt")).toBe(false);
    });
});
