import { fireEvent, screen, waitFor, within } from "@testing-library/react";
jest.mock("next/navigation", () => jest.requireActual("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => jest.requireActual("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));
import { renderWithProviders, resetRtl, setSearchParams, setSession } from "@/test-helpers/rtl";
import AdminParticipantsIndex from "../page";

const household = { id: 20, name: "The B Family", householdMembers: [
    { id: 2, name: "Bob B", email: null, isHouseholdLead: true },
    { id: 3, name: "Sis B", email: null, isHouseholdLead: false },
] };
type Ages = { dateOfBirth?: string | null; isDeclaredAdult?: boolean; ageToCome?: "ADULT" | "CHILD" | null };
const person = (id: number, name: string, ages: Ages = {}) => ({ id, name, email: null, phone: null, dateOfBirth: null, isDeclaredAdult: false, ageToCome: null, ...ages, household });

let people: ReturnType<typeof person>[];
let searches: URLSearchParams[];
let saves: Record<string, unknown>[];

/** Answers a search from `people` as the route does, and applies an edit's age fields to them. */
function serve() {
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname === "/api/people/search") {
            searches.push(url.searchParams);
            const noAge = url.searchParams.get("filter") === "noAge";
            return new Response(JSON.stringify({ people: people.filter((p) => !noAge || (!p.dateOfBirth && !p.isDeclaredAdult)) }));
        }
        const id = Number(url.pathname.split("/").pop());
        const save = JSON.parse(String(init?.body));
        saves.push(save);
        const { isDeclaredAdult, ageToCome } = save;
        people = people.map((p) => (p.id === id ? { ...p, isDeclaredAdult, ...(ageToCome && { ageToCome }) } : p));
        return new Response(JSON.stringify({ participant: { id } }));
    }) as unknown as typeof fetch;
}

beforeEach(() => {
    resetRtl();
    setSearchParams("");
    setSession({ id: 999, isBoardMember: true });
    people = [person(1, "Ann A", { dateOfBirth: "1980-01-01T00:00:00.000Z" }), person(2, "Bob B"), person(3, "Sis B")];
    searches = [];
    saves = [];
    serve();
});

const row = (name: string) => screen.getByText(name).closest("tr")!;
const filter = () => screen.getByRole("checkbox", { name: "No age on file" });

describe("People page: No age on file", () => {
    it("is off at first, and lists only people with no age once ticked, with household and lead", async () => {
        renderWithProviders(<AdminParticipantsIndex />);
        expect(await screen.findByText("Ann A")).toBeInTheDocument();
        expect(filter()).not.toBeChecked();
        expect(screen.queryByText("Household lead")).not.toBeInTheDocument();

        fireEvent.click(filter());
        await waitFor(() => expect(screen.queryByText("Ann A")).not.toBeInTheDocument());
        expect(within(row("Bob B")).getByText("The B Family")).toBeInTheDocument();
        expect(within(row("Bob B")).getByText("Household lead")).toBeInTheDocument();
        expect(within(row("Sis B")).queryByText("Household lead")).not.toBeInTheDocument();
    });

    it("sends the search term with the filter", async () => {
        renderWithProviders(<AdminParticipantsIndex />);
        fireEvent.click(filter());
        fireEvent.change(screen.getByPlaceholderText("Search by name, email, or ID..."), { target: { value: "bob" } });
        await waitFor(() => expect(Object.fromEntries(searches.at(-1)!)).toEqual({ q: "bob", filter: "noAge" }));
    });

    it("opens filtered from the System Status link, and drops someone marked Adult", async () => {
        setSearchParams("filter=noAge");
        renderWithProviders(<AdminParticipantsIndex />);
        expect(await screen.findByText("Bob B")).toBeInTheDocument();
        expect(filter()).toBeChecked();
        expect(screen.queryByText("Ann A")).not.toBeInTheDocument();

        fireEvent.click(within(row("Bob B")).getByRole("button", { name: "Details" }));
        fireEvent.click(await screen.findByRole("radio", { name: "Adult (25 or older)" }));
        fireEvent.click(screen.getByRole("button", { name: "Save Details" }));

        await waitFor(() => expect(screen.queryByText("Bob B")).not.toBeInTheDocument());
        expect(screen.getByText("Sis B")).toBeInTheDocument();
    });

    it("says so when nobody is left", async () => {
        people = [];
        setSearchParams("filter=noAge");
        renderWithProviders(<AdminParticipantsIndex />);
        expect(await screen.findByText("No people found.")).toBeInTheDocument();
    });

    it("is not offered to Operations, even from the link", async () => {
        setSession({ id: 42, isOperations: true });
        setSearchParams("filter=noAge");
        renderWithProviders(<AdminParticipantsIndex />);
        expect(await screen.findByText("Ann A")).toBeInTheDocument();
        expect(screen.queryByRole("checkbox", { name: "No age on file" })).not.toBeInTheDocument();
        expect(searches.every((s) => !s.has("filter"))).toBe(true);
    });
});

describe("People page: age group", () => {
    const openDetails = async (name: string) => {
        renderWithProviders(<AdminParticipantsIndex />);
        await screen.findByText(name);
        fireEvent.click(within(row(name)).getByRole("button", { name: "Details" }));
        await screen.findByText("Edit Person");
    };
    const save = async () => {
        fireEvent.click(screen.getByRole("button", { name: "Save Details" }));
        await waitFor(() => expect(saves).toHaveLength(1));
        return saves[0];
    };

    it("shows each person's recorded group in the filtered list only", async () => {
        people = [person(2, "Bob B", { ageToCome: "ADULT" }), person(3, "Sis B", { ageToCome: "CHILD" }), person(4, "Cy C")];
        renderWithProviders(<AdminParticipantsIndex />);
        await screen.findByText("Bob B");
        expect(screen.queryByText("Age group")).not.toBeInTheDocument();

        fireEvent.click(filter());
        expect(await screen.findByText("Age group")).toBeInTheDocument();
        expect(within(row("Bob B")).getByText("Adult, exact age to come")).toBeInTheDocument();
        expect(within(row("Sis B")).getByText("Child, birthdate to come")).toBeInTheDocument();
        expect(within(row("Cy C")).getByText("None recorded")).toBeInTheDocument();
    });

    it("offers the Board three choices, sends the one picked, and keeps the person in the filtered list", async () => {
        setSearchParams("filter=noAge");
        await openDetails("Bob B");
        expect(screen.getAllByRole("radio")).toHaveLength(3);
        expect(screen.queryByRole("switch")).not.toBeInTheDocument();
        for (const radio of screen.getAllByRole("radio")) expect(radio).not.toBeChecked();

        fireEvent.click(screen.getByRole("radio", { name: "Child, birthdate to come" }));
        expect(await save()).toMatchObject({ isDeclaredAdult: false, ageToCome: "CHILD" });
        await waitFor(() => expect(within(row("Bob B")).getByText("Child, birthdate to come")).toBeInTheDocument());
    });

    it("starts on the recorded group and sends it only when another is picked", async () => {
        people = [person(2, "Bob B", { ageToCome: "CHILD" })];
        await openDetails("Bob B");
        expect(screen.getByRole("radio", { name: "Child, birthdate to come" })).toBeChecked();
        expect(await save()).not.toHaveProperty("ageToCome");
    });

    it("sends the over-25 mark without a group", async () => {
        people = [person(2, "Bob B", { ageToCome: "ADULT" })];
        await openDetails("Bob B");
        fireEvent.click(screen.getByRole("radio", { name: "Adult (25 or older)" }));
        const body = await save();
        expect(body).toMatchObject({ isDeclaredAdult: true });
        expect(body).not.toHaveProperty("ageToCome");
    });

    it("shows the Board text, not a choice, for someone already marked 25 or older", async () => {
        people = [person(2, "Bob B", { isDeclaredAdult: true })];
        await openDetails("Bob B");
        expect(screen.getByText("Age on file: Adult (25 or older).")).toBeInTheDocument();
        expect(screen.queryByRole("radio")).not.toBeInTheDocument();
        expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    });

    it("gives a sysadmin off the Board the switch, and sends no group", async () => {
        setSession({ id: 999, isSysadmin: true });
        people = [person(2, "Bob B", { ageToCome: "ADULT" })];
        await openDetails("Bob B");
        expect(screen.getByRole("switch", { name: /Adult \(25 or older\)/ })).not.toBeChecked();
        expect(screen.queryByRole("radio")).not.toBeInTheDocument();
        expect(await save()).not.toHaveProperty("ageToCome");
    });
});
