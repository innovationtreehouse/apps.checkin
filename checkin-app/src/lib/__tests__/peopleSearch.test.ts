import { peoplePickerUrl } from "../peopleSearch";

describe("peoplePickerUrl", () => {
    it("limits a text search and keeps the caller's params", () => {
        expect(peoplePickerUrl("Ann B", { filter: "adults", year: "2026" })).toBe("/api/people/search?q=Ann%20B&filter=adults&year=2026&limit=50");
    });

    it("sends no limit for an id search, whose match a cut could drop", () => {
        expect(peoplePickerUrl("7")).toBe("/api/people/search?q=7");
    });
});
