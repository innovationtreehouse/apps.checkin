// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import ReceiptFile from "../../components/ReceiptFile";

const show = (answer: () => Promise<Response>) => {
  vi.stubGlobal("fetch", vi.fn(answer));
  render(createElement(ReceiptFile, { src: "/r1/file", mimeType: "text/plain" }));
};

const UNREACHABLE = "Couldn't load the file. Check your connection and reload the page.";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ReceiptFile with a text receipt", () => {
  it("shows the text", async () => {
    show(async () => new Response("Acme: $10.00"));
    expect(await screen.findByText("Acme: $10.00")).toBeDefined();
  });

  it("says the file couldn't load when the request fails", async () => {
    show(() => Promise.reject(new TypeError("Failed to fetch")));
    expect(await screen.findByText(UNREACHABLE)).toBeDefined();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("says the file couldn't load when the connection drops while its text is read", async () => {
    show(async () => new Response(new ReadableStream({ start: (body) => body.error(new TypeError("network error")) })));
    expect(await screen.findByText(UNREACHABLE)).toBeDefined();
  });
});
