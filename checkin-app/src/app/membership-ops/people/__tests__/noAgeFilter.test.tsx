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
const person = (id: number, name: string, dateOfBirth: string | null) => ({ id, name, email: null, phone: null, dateOfBirth, isDeclaredAdult: false, household });

let people: ReturnType<typeof person>[];
let searches: URLSearchParams[];

/** Answers a search from `people` as the route does, and applies an edit's age mark to them. */
function serve() {
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname === "/api/people/search") {
            searches.push(url.searchParams);
            const noAge = url.searchParams.get("filter") === "noAge";
            return new Response(JSON.stringify({ people: people.filter((p) => !noAge || (!p.dateOfBirth && !p.isDeclaredAdult)) }));
        }
        const id = Number(url.pathname.split("/").pop());
        const { isDeclaredAdult } = JSON.parse(String(init?.body));
        people = people.map((p) => (p.id === id ? { ...p, isDeclaredAdult } : p));
        return new Response(JSON.stringify({ participant: { id } }));
    }) as unknown as typeof fetch;
}

beforeEach(() => {
    resetRtl();
    setSearchParams("");
    setSession({ id: 999, isBoardMember: true });
    people = [person(1, "Ann A", "1980-01-01T00:00:00.000Z"), person(2, "Bob B", null), person(3, "Sis B", null)];
    searches = [];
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
        fireEvent.click(await screen.findByRole("switch", { name: /Adult \(25 or older\)/ }));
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
