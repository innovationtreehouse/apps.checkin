/**
 * Every event the package records on a gift is in IN_KIND_EVENT_TYPES, so the gift page has a
 * label for it. The type checker reads each `recordEvent` call, so an event named by a constant
 * or picked by a condition counts, and so does an entity spread in from a helper.
 */
import { dirname, join, relative } from "node:path";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";
import { IN_KIND_EVENT_TYPES } from "../../components/inKindEvents";

const PACKAGE = join(__dirname, "../../..");
const GIFT_ENTITIES = ["in_kind", "manual_in_kind"];

/** The string values an expression's type allows; null when it is not limited to known strings. */
function literals(type: ts.Type): string[] | null {
  const parts = type.isUnion() ? type.types : [type];
  return parts.every((t) => t.isStringLiteral()) ? parts.map((t) => (t as ts.StringLiteralType).value) : null;
}

/** Each event recorded on a gift, by where it is recorded. An event whose name can't be read is "unreadable". */
function giftEvents(): { at: string; eventType: string }[] {
  const configPath = join(PACKAGE, "tsconfig.json");
  const config = ts.parseJsonConfigFileContent(ts.readConfigFile(configPath, ts.sys.readFile).config, ts.sys, dirname(configPath));
  const files = config.fileNames.filter((f) => f.startsWith(join(PACKAGE, "src")) && !/\/(__tests__|generated)\//.test(f));
  const program = ts.createProgram(files, config.options);
  const checker = program.getTypeChecker();
  const found: { at: string; eventType: string }[] = [];

  function visit(node: ts.Node, file: ts.SourceFile): void {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "recordEvent") {
      const event = node.arguments[1];
      const read = (name: string) => {
        const own = ts.isObjectLiteralExpression(event)
          ? event.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText(file) === name)
          : undefined;
        if (own) return literals(checker.getTypeAtLocation(own.initializer));
        const property = checker.getTypeAtLocation(event).getProperty(name);
        return property ? literals(checker.getTypeOfSymbolAtLocation(property, event)) : null;
      };
      const entities = read("entityType");
      if (entities === null || entities.some((e) => GIFT_ENTITIES.includes(e))) {
        const at = `${relative(PACKAGE, file.fileName)}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}`;
        for (const eventType of read("eventType") ?? ["unreadable"]) found.push({ at, eventType });
      }
    }
    ts.forEachChild(node, (child) => visit(child, file));
  }
  for (const path of files) {
    const file = program.getSourceFile(path);
    if (file) visit(file, file);
  }
  return found;
}

describe("the events a gift's history can hold", () => {
  let found: { at: string; eventType: string }[];
  beforeAll(() => {
    found = giftEvents();
  }, 60_000);

  it("reads an event named by a string, a constant and a condition, and passes one on another entity", () => {
    const types = found.map((e) => e.eventType);
    expect(types).toEqual(expect.arrayContaining(["MANUAL_IN_KIND_RECORDED", "IN_KIND_QB_SETTLED", "IN_KIND_CAPITAL_DESIGNATED", "IN_KIND_CAPITAL_PERIOD_SET"]));
    expect(types).not.toContain("IN_KIND_QB_SWITCHED_ON");
  });

  it("are all listed", () => {
    const listed: readonly string[] = IN_KIND_EVENT_TYPES;
    expect(found.filter((e) => !listed.includes(e.eventType))).toEqual([]);
  });
});
