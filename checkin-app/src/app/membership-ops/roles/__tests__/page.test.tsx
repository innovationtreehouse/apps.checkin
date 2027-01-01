// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));
jest.mock("@mantine/modals", () => ({
    modals: {
        openConfirmModal: jest.fn((opts: { onConfirm: () => void }) => opts.onConfirm()),
    },
}));

import { screen, fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders, mockFetchJson, setSession, resetRtl } from "@/test-helpers/rtl";
import { settleAfter } from "@/test-helpers/settle";
import RolesPage from "../page";

beforeEach(() => resetRtl());

const people: Record<string, unknown>[] = [
    { id: 1, name: "Ann Admin", email: "ann@example.com", isYouth: false, isSysadmin: true, isBoardMember: false, isKeyholder: false, isBackgroundCheckReviewer: false, isOperations: false },
    { id: 2, name: "Bob Board", email: "bob@example.com", isYouth: false, isSysadmin: false, isBoardMember: true, isKeyholder: false, isBackgroundCheckReviewer: false, isOperations: false },
];

describe("RolesPage — holders-first roles editor", () => {
    it("groups holders per role as named pills", async () => {
        setSession({ id: 99, isBoardMember: true });
        mockFetchJson({ "/api/roles": { people } });
        renderWithProviders(<RolesPage />);

        expect(await screen.findByText("Ann Admin")).toBeInTheDocument();
        expect(screen.getByText("Bob Board")).toBeInTheDocument();
        // Roles with no holder render the empty state.
        expect(screen.getAllByText("No one holds this role.").length).toBeGreaterThan(0);
    });

    it("person-picker opens the edit modal for the picked person, and a save updates the group", async () => {
        setSession({ id: 99, isBoardMember: true });
        const cara = { id: 3, name: "Cara Candidate", email: "cara@example.com", isSysadmin: false, isBoardMember: false, isKeyholder: false, isBackgroundCheckReviewer: false, isOperations: false };
        const getFetch = mockFetchJson({ "/api/roles": { people }, "/api/people/search": { people: [cara] } });
        renderWithProviders(<RolesPage />);
        await screen.findByText("Ann Admin");

        fireEvent.change(screen.getByPlaceholderText("Search people by name, email, or ID..."), { target: { value: "cara" } });
        fireEvent.click(await screen.findByText("Cara Candidate"));

        // The shared modal opened for the picked person.
        expect(await screen.findByText(/Edit Roles — Cara Candidate/)).toBeInTheDocument();

        // Route the PATCH before triggering it — modals.openConfirmModal is mocked to
        // auto-confirm synchronously from inside the Save click handler.
        const patchFetch = jest.fn(async () => {
            // The page refetches /api/roles after a save; it now lists Cara.
            people.push({ ...cara, isYouth: false, isKeyholder: true });
            const body = { message: "ok", user: { ...cara, isKeyholder: true } };
            return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
        });
        global.fetch = ((...args: Parameters<typeof fetch>) => {
            const init = args[1] as RequestInit | undefined;
            if (init?.method === "PATCH") return patchFetch();
            return getFetch(...args);
        }) as unknown as typeof fetch;

        fireEvent.click(screen.getByLabelText("Keyholder"));
        fireEvent.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => expect(patchFetch).toHaveBeenCalled());
        // The new Keyholder holder now shows up in that role's section.
        await waitFor(() => expect(screen.getAllByText("Cara Candidate").length).toBeGreaterThan(0));
    });
});

describe("the viewer's own household", () => {
    const WHY = /You cannot change roles for yourself or anyone in your own household/;
    const household = { household: { householdMembers: [{ id: 99 }, { id: 1 }] } };
    const open = async (viewerId: number, name: string, routes: Record<string, unknown>) => {
        setSession({ id: viewerId, isBoardMember: true });
        mockFetchJson({ "/api/roles": { people }, ...routes });
        renderWithProviders(<RolesPage />);
        await settleAfter("/api/household");
        fireEvent.click(await screen.findByText(name));
        await screen.findByText(`Edit Roles — ${name}`);
    };

    it("turns the switches off for a household member", async () => {
        await open(99, "Ann Admin", { "/api/household": household });
        expect(await screen.findByText(WHY)).toBeInTheDocument();
        expect(screen.getByLabelText("Keyholder")).toBeDisabled();
    });

    it("turns the switches off for the viewer", async () => {
        await open(2, "Bob Board", { "/api/household": { household: { householdMembers: [{ id: 2 }] } } });
        expect(screen.getByText(WHY)).toBeInTheDocument();
        expect(screen.getByLabelText("Keyholder")).toBeDisabled();
    });

    it("leaves the switches on for someone outside it", async () => {
        await open(99, "Bob Board", { "/api/household": household });
        expect(screen.queryByText(WHY)).not.toBeInTheDocument();
        expect(screen.getByLabelText("Keyholder")).toBeEnabled();
    });

    it("leaves the switches on when the household can't be read", async () => {
        await open(99, "Ann Admin", {});
        expect(screen.queryByText(WHY)).not.toBeInTheDocument();
        expect(screen.getByLabelText("Keyholder")).toBeEnabled();
    });
});

describe("recording a signature by hand", () => {
    it("shows the open window as signed, offers the gated switches and keeps an unsaved flip", async () => {
        setSession({ id: 99, isBoardMember: true });
        const kim = { id: 5, name: "Kim Volunteer", email: "kim@example.com", isKeyVolunteer: true, kvaSignedCurrent: false, kvaOpenProcessId: 41 };
        let row: Record<string, unknown> = kim;
        mockFetchJson({
            "/api/roles": () => ({ people: [...people, row] }),
            "/api/membership-ops/applications/external": () => {
                row = { ...kim, kvaSignedCurrent: true, kvaOpenProcessId: null };
                return {};
            },
        });
        renderWithProviders(<RolesPage />);
        fireEvent.click(await screen.findByText("Kim Volunteer · not signed"));
        expect(await screen.findByLabelText("Finance")).toBeDisabled();
        fireEvent.click(screen.getByLabelText("Keyholder"));

        fireEvent.click(screen.getByRole("button", { name: "Record signed by hand" }));

        expect(await screen.findByText("Signed the current agreement")).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Record signed by hand" })).not.toBeInTheDocument();
        expect(screen.getByLabelText("Finance")).toBeEnabled();
        expect(screen.getByLabelText("Keyholder")).toBeChecked();
    });
});

describe("while the roles load", () => {
    it("a sysadmin can't open a picked person, so isn't offered Key Volunteer as if there were no Board", async () => {
        setSession({ id: 99, isSysadmin: true });
        const dana = { id: 4, name: "Dana Candidate", email: "dana@example.com" };
        const answered = mockFetchJson({ "/api/roles": { people: [...people, dana] }, "/api/people/search": { people: [dana] } });
        let release = () => {};
        const held = new Promise<void>((resolve) => { release = resolve; });
        global.fetch = (async (...args: Parameters<typeof fetch>) => {
            if (String(args[0]).includes("/api/roles")) await held;
            return answered(...args);
        }) as typeof fetch;
        renderWithProviders(<RolesPage />);

        fireEvent.change(screen.getByPlaceholderText("Search people by name, email, or ID..."), { target: { value: "dana" } });
        fireEvent.click(await screen.findByText("Dana Candidate"));
        expect(screen.getByText("Roles haven't loaded yet")).toBeInTheDocument();
        expect(screen.queryByText(/Edit Roles/)).not.toBeInTheDocument();

        release();
        await screen.findByText("Ann Admin");
        fireEvent.click(screen.getByText("Dana Candidate"));
        expect(await screen.findByLabelText("Key Volunteer")).toBeDisabled();
    });
});

describe("failed load", () => {
    it("shows an error with a retry, never 'No one holds this role.'", async () => {
        setSession({ id: 99, isBoardMember: true });
        mockFetchJson({});
        renderWithProviders(<RolesPage />);

        await settleAfter("/api/roles");
        expect(screen.queryByText("No one holds this role.")).not.toBeInTheDocument();
        expect(await screen.findByText("Couldn't load roles")).toBeInTheDocument();

        mockFetchJson({ "/api/roles": { people } });
        fireEvent.click(screen.getByRole("button", { name: "Retry" }));
        expect(await screen.findByText("Ann Admin")).toBeInTheDocument();
        expect(screen.queryByText("Couldn't load roles")).not.toBeInTheDocument();
    });
});

describe("choosing a person after the roles failed to load", () => {
    it("says the roles haven't loaded, and opens no editor", async () => {
        setSession({ id: 99, isBoardMember: true });
        mockFetchJson({ "/api/people/search": { people: [{ id: 4, name: "Dana Candidate", email: "dana@example.com" }] } });
        renderWithProviders(<RolesPage />);
        await screen.findByText("Couldn't load roles");

        fireEvent.change(screen.getByPlaceholderText("Search people by name, email, or ID..."), { target: { value: "dana" } });
        fireEvent.click(await screen.findByText("Dana Candidate"));

        expect(screen.getByText("Roles haven't loaded yet")).toBeInTheDocument();
        expect(screen.queryByText(/Edit Roles/)).not.toBeInTheDocument();
    });
});

describe("person search", () => {
    const search = () => fireEvent.change(screen.getByPlaceholderText("Search people by name, email, or ID..."), { target: { value: "cara" } });

    it("shows a refused or unreachable search as an error, never as no results", async () => {
        setSession({ id: 99, isBoardMember: true });
        const loaded = mockFetchJson({ "/api/roles": { people } });
        renderWithProviders(<RolesPage />);
        await screen.findByText("Ann Admin");

        search();
        expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load the search results");
        expect(screen.queryByText("No results found.")).not.toBeInTheDocument();

        global.fetch = ((...args: Parameters<typeof fetch>) =>
            String(args[0]).includes("/api/people/search") ? Promise.reject(new TypeError("Failed to fetch")) : loaded(...args)) as typeof fetch;
        fireEvent.click(screen.getByRole("button", { name: "Retry" }));
        expect(await screen.findByText(/Couldn't reach the server/)).toBeInTheDocument();

        mockFetchJson({ "/api/roles": { people }, "/api/people/search": { people: [{ id: 3, name: "Cara Candidate", email: "cara@example.com" }] } });
        fireEvent.click(screen.getByRole("button", { name: "Retry" }));
        expect(await screen.findByText("Cara Candidate")).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("says a search with no match found nothing", async () => {
        setSession({ id: 99, isBoardMember: true });
        mockFetchJson({ "/api/roles": { people }, "/api/people/search": { people: [] } });
        renderWithProviders(<RolesPage />);
        await screen.findByText("Ann Admin");

        search();
        expect(await screen.findByText("No results found.")).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
});
