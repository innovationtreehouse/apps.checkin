import { beforeEach, describe, expect, it, vi } from "vitest";

type ExecCallback = (err: (Error & { code?: string | number; killed?: boolean; signal?: string | null }) | null, stdout: string, stderr: string) => void;

const execFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile }));

import { claudeArgs, createClaudeReader, parseClaudeOutput } from "../../../scripts/claude-ocr";

const FILE = "/work/prep/files/m1-1.png";

const raw = {
  retailer: "Acme Hardware",
  receiptDate: "2023-05-01",
  currency: "usd",
  shipping: 1,
  tax: 0.5,
  discount: 0,
  receiptTotalText: "$11.50",
  receiptTotal: 1150,
  lineItems: [{ description: "Bolt", quantity: 2, unitPrice: 5, isDelayed: false }],
};

const envelope = (over: Record<string, unknown>) => JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "", ...over });

/** Makes the next `execFile` call answer through its callback. */
function answer(err: Parameters<ExecCallback>[0], stdout = "", stderr = "") {
  execFile.mockImplementationOnce((_cmd: string, _args: string[], _opts: object, cb: ExecCallback) => cb(err, stdout, stderr));
}

function execError(message: string, fields: { code?: string | number; killed?: boolean; signal?: string | null }) {
  return Object.assign(new Error(message), fields);
}

beforeEach(() => execFile.mockReset());

describe("parseClaudeOutput", () => {
  it("reads the structured output into the library's reading, taking the total from its printed text", () => {
    const result = parseClaudeOutput(envelope({ structured_output: raw }));
    expect(result).toEqual({
      success: true,
      data: expect.objectContaining({ retailer: "Acme Hardware", currency: "USD", receiptTotal: 11.5, receiptTotalText: "$11.50" }),
    });
  });

  it("falls back to a JSON object in the answer's text, fenced or bare", () => {
    expect(parseClaudeOutput(envelope({ result: "```json\n" + JSON.stringify(raw) + "\n```" })).success).toBe(true);
    expect(parseClaudeOutput(envelope({ result: `Here it is: ${JSON.stringify(raw)}` })).success).toBe(true);
  });

  it("finds the receipt among other text and braces in the answer", () => {
    const result = parseClaudeOutput(envelope({ result: `Fields {such as retailer} follow. ${JSON.stringify({ ...raw, retailer: "A {brace} shop" })} Also: {"note":1}` }));
    expect(result).toMatchObject({ success: true, data: { retailer: "A {brace} shop" } });
  });

  it("prefers the object with line items over an earlier JSON object", () => {
    const result = parseClaudeOutput(envelope({ result: `Checked: {"pages":1}. Receipt: ${JSON.stringify(raw)}` }));
    expect(result).toMatchObject({ success: true, data: { retailer: "Acme Hardware" } });
  });

  it("reads the answer's text when the structured output is not an object", () => {
    expect(parseClaudeOutput(envelope({ structured_output: [raw], result: JSON.stringify(raw) })).success).toBe(true);
    expect(parseClaudeOutput(envelope({ structured_output: "text", result: "no receipt here" }))).toEqual({ success: false, kind: "data", error: "the reader's answer could not be understood" });
  });

  it("refuses an answer with no receipt in it, one that fails the schema, and one without lines", () => {
    expect(parseClaudeOutput(envelope({ result: "I could not read this file." }))).toEqual({ success: false, kind: "data", error: "the reader's answer could not be understood" });
    const bad = parseClaudeOutput(envelope({ structured_output: { ...raw, lineItems: [{ description: "", quantity: 1, unitPrice: 1, isDelayed: false }] } }));
    expect(bad).toMatchObject({ success: false, kind: "data" });
    expect(!bad.success && bad.error).toContain("lineItems.0.description");
    expect(parseClaudeOutput(envelope({ structured_output: { ...raw, lineItems: [] } }))).toEqual({ success: false, kind: "data", error: "no line items were found" });
  });

  it("stops on an error the CLI reports, and on output that is not its JSON result", () => {
    expect(parseClaudeOutput(envelope({ is_error: true, result: "Not logged in · Please run /login" }))).toEqual({
      success: false,
      kind: "connection",
      error: "claude reported an error: Not logged in · Please run /login",
    });
    expect(parseClaudeOutput("Not JSON")).toMatchObject({ success: false, kind: "bug" });
    expect(parseClaudeOutput("[]")).toMatchObject({ success: false, kind: "bug" });
  });
});

describe("createClaudeReader", () => {
  it("runs claude without a shell, with the file's path in the prompt, from the file's folder, under a timeout", async () => {
    answer(null, envelope({ structured_output: raw }));
    const result = await createClaudeReader({ timeoutMs: 1234 })(FILE);
    expect(result.success).toBe(true);
    expect(execFile).toHaveBeenCalledWith("claude", claudeArgs(FILE), expect.objectContaining({ cwd: "/work/prep/files", timeout: 1234 }), expect.any(Function));
    const args = claudeArgs(FILE);
    expect(args[0]).toBe("-p");
    expect(args[1]).toContain(FILE);
    expect(args).toEqual(expect.arrayContaining(["--output-format", "json", "--tools", "Read", "--permission-mode", "dontAsk"]));
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
  });

  it("names the missing command when claude is not on the PATH", async () => {
    answer(execError("spawn claude ENOENT", { code: "ENOENT" }));
    expect(await createClaudeReader()(FILE)).toEqual({
      success: false,
      kind: "settings",
      error: "the claude command is not on the PATH; install Claude Code and sign in",
    });
  });

  it("reports a run killed by its timeout", async () => {
    answer(execError("killed", { killed: true, signal: "SIGTERM" }));
    expect(await createClaudeReader({ timeoutMs: 90_000 })(FILE)).toEqual({ success: false, kind: "system", error: "claude did not finish within 90 seconds" });
  });

  it("reports output over the buffer limit as too large, not as a timeout", async () => {
    answer(execError("stdout maxBuffer length exceeded", { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true, signal: "SIGTERM" }));
    expect(await createClaudeReader()(FILE)).toEqual({ success: false, kind: "system", error: "claude printed more than 16 MB" });
  });

  it("reports a failed exit with the CLI's own error, or with its first stderr line", async () => {
    answer(execError("exit 1", { code: 1 }), envelope({ is_error: true, result: "Credit balance is too low" }));
    expect(await createClaudeReader()(FILE)).toEqual({ success: false, kind: "connection", error: "claude reported an error: Credit balance is too low" });

    answer(execError("exit 2", { code: 2 }), "", "error: unknown option\nmore detail");
    expect(await createClaudeReader()(FILE)).toEqual({ success: false, kind: "connection", error: "claude exited with code 2: error: unknown option" });
  });
});
