// Local ESLint rules for time: code may not read or build a day, an hour or a
// wall-clock time from the zone the process happens to run in. lib/time.ts is
// the one module that converts between moments and days; every rule here points
// to it. See docs/conventions.md, "A day is not a moment".
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// What a message tells the reader to use. A library package can't import the app's
// lib/time, so it takes the day and the zone from its host.
const APP_HELP = {
  day: "use calendarDayIn(moment, zone) or dayStartIn(day, zone) from lib/time",
  isoDay: "use isoDay(day) from lib/time",
  parseDay: "use parseDateOnly from lib/time for a day",
  print: "Use formatDate/formatTime/formatDateTime (moments) or formatDateOnly (days) from lib/time",
};
const PACKAGE_HELP = {
  day: "ask the host for the organization's day (the runtime's orgDay or orgDates port)",
  isoDay: "keep it as its yyyy-mm-dd string",
  parseDay: "give a day alone, as yyyy-mm-dd",
  print: "Pass the organization's zone as timeZone (useOrgTimeZone() from @checkin/component-ui on a page), or UTC for a calendar day",
};
const repoPath = (file) => path.relative(REPO, file).split(path.sep).join("/");

const LOCAL_FIELDS = new Set([
  "getFullYear", "getYear", "getMonth", "getDate", "getDay", "getHours", "getMinutes",
  "getSeconds", "getMilliseconds", "getTimezoneOffset",
  "setFullYear", "setYear", "setMonth", "setDate", "setHours", "setMinutes",
  "setSeconds", "setMilliseconds",
]);

// date-fns reads and writes the process's local fields; date-fns-tz's toZonedTime
// returns a Date whose local fields are another zone's, which only local reads can use.
const LOCAL_IMPORTS = {
  "date-fns": new Set([
    "addDays", "addWeeks", "addMonths", "addYears", "subDays", "subWeeks", "subMonths", "subYears",
    "startOfDay", "endOfDay", "startOfWeek", "endOfWeek", "startOfMonth", "endOfMonth",
    "startOfQuarter", "startOfYear", "endOfYear", "getDay", "getDate", "getMonth", "getYear",
    "getHours", "getMinutes", "setHours", "setMinutes", "setDate", "setMonth", "setYear",
    "differenceInCalendarDays", "isSameDay", "isToday", "format", "parse", "parseISO",
    "eachDayOfInterval", "differenceInDays",
  ]),
  "date-fns-tz": new Set(["toZonedTime", "utcToZonedTime"]),
};

const DATE_OPTION_KEYS = new Set(["dateStyle", "timeStyle", "year", "month", "day", "weekday", "hour", "minute"]);
const ZONE_SUFFIX = /(Z|[+-]\d\d:?\d\d)$/i;
const TIME_IN_STRING = /T\d|\d:\d/;
const SQL_ZONE = /\b(now\(\)|current_date|current_timestamp|localtimestamp|localtime)(?!\s+at\s+time\s+zone)|::\s*date\b/i;
const SQL_TAGS = new Set(["$queryRaw", "$executeRaw", "sql", "raw"]);

const keyName = (p) => (p.type === "Property" && (p.key.type === "Identifier" ? p.key.name : p.key.value)) || null;
const propName = (m) => (m.type === "MemberExpression" && !m.computed && m.property.type === "Identifier" ? m.property.name : null);

// Methods an array has and a string doesn't.
const LIST_METHODS = new Set(["map", "forEach", "filter", "flatMap", "join", "reduce", "some", "every", "find"]);

/** The value a `const` was declared with, or the node itself. */
function constValue(node, sourceCode) {
  if (node?.type !== "Identifier") return node;
  for (let scope = sourceCode.getScope(node); scope; scope = scope.upper) {
    const def = scope.set.get(node.name)?.defs[0];
    if (def) return def.type === "Variable" && def.parent.kind === "const" && def.node.id.type === "Identifier" ? def.node.init : node;
  }
  return node;
}

/** Whether every option is visible here and none names a zone. Options built elsewhere get the benefit of the doubt. */
function lacksZone(arg, sourceCode) {
  const options = constValue(arg, sourceCode);
  if (!options || (options.type === "Identifier" && options.name === "undefined")) return true;
  if (options.type !== "ObjectExpression") return false;
  return options.properties.every((p) => (p.type === "SpreadElement" ? lacksZone(p.argument, sourceCode) : keyName(p) !== "timeZone"));
}
function isDateOptions(arg, sourceCode) {
  const options = constValue(arg, sourceCode);
  return options?.type === "ObjectExpression" && options.properties.some((p) => DATE_OPTION_KEYS.has(keyName(p)));
}
function isNewDate(node, sourceCode) {
  const value = constValue(node, sourceCode);
  return value?.type === "NewExpression" && value.callee.type === "Identifier" && value.callee.name === "Date";
}

/** A string the Date parser reads in the local zone: it has a time and no zone. */
function isLocalDateString(node) {
  if (node.type === "Literal" && typeof node.value === "string") {
    return TIME_IN_STRING.test(node.value) && !ZONE_SUFFIX.test(node.value.trim());
  }
  if (node.type === "TemplateLiteral" && node.expressions.length > 0) {
    const tail = node.quasis.at(-1).value.cooked ?? "";
    return !ZONE_SUFFIX.test(tail.trim());
  }
  return false;
}

/**
 * A ratchet for code that predates the rule: the `baseline` file (repo-relative) maps a
 * repo-relative path to the hits it may still have. A file within its allowance reports
 * nothing; a file over it reports every hit; a file under it reports once, so an
 * allowance only shrinks. TIME_BASELINE=off ignores the file, to list every hit.
 */
function withBaseline(context, rule, report) {
  const file = repoPath(context.filename);
  const baselinePath = process.env.TIME_BASELINE === "off" ? null : context.options[0]?.baseline;
  const allowed = baselinePath ? (loadBaseline(path.resolve(REPO, baselinePath))[rule]?.[file] ?? 0) : 0;
  const hits = [];
  return {
    hit(node, message) {
      hits.push({ node, message });
    },
    done(program) {
      if (hits.length > allowed) {
        for (const h of hits) report({ node: h.node, message: allowed ? `${h.message} (this file may have ${allowed}, it has ${hits.length})` : h.message });
      } else if (hits.length < allowed) {
        report({ node: program, message: `${rule}: this file now has ${hits.length} of its ${allowed} allowed; lower its entry in the baseline to ${hits.length}.` });
      }
    },
  };
}
const baselines = new Map();
function loadBaseline(p) {
  if (!baselines.has(p)) baselines.set(p, JSON.parse(readFileSync(p, "utf8")));
  return baselines.get(p);
}

const schema = [{ type: "object", properties: { baseline: { type: "string" } }, additionalProperties: false }];

const noServerZone = {
  meta: { type: "problem", schema, docs: { description: "Forbid Date use that reads or builds times in the process's zone" } },
  create(context) {
    const r = withBaseline(context, "no-server-zone", (d) => context.report(d));
    const { sourceCode } = context;
    const help = repoPath(context.filename).startsWith("packages/") ? PACKAGE_HELP : APP_HELP;
    const checkFormatter = (node) => {
      if (lacksZone(node.arguments[1], sourceCode)) r.hit(node, `Intl.DateTimeFormat without a timeZone uses the server's or reader's zone. Pass the organization's zone.`);
    };
    return {
      CallExpression(node) {
        const name = propName(node.callee);
        if (!name) return;
        if (LOCAL_FIELDS.has(name)) {
          r.hit(node, `${name}() reads or writes the server's zone. For a calendar day use the getUTC*/setUTC* form; for a moment ${help.day}.`);
        } else if (name === "toLocaleDateString" || name === "toLocaleTimeString") {
          if (lacksZone(node.arguments[1], sourceCode)) r.hit(node, `${name}() without a timeZone prints the reader's or the server's zone. ${help.print}.`);
        } else if (name === "toLocaleString") {
          // Numbers have toLocaleString too, so the receiver or the options must show a date.
          const isDate = isNewDate(node.callee.object, sourceCode) || isDateOptions(node.arguments[1], sourceCode);
          if (isDate && lacksZone(node.arguments[1], sourceCode)) r.hit(node, `toLocaleString() on a date without a timeZone prints the reader's or the server's zone. ${help.print}.`);
        } else if (name === "slice" || name === "substring" || name === "substr") {
          const [a, b] = node.arguments;
          if (LIST_METHODS.has(propName(node.parent))) return;
          if (a?.type === "Literal" && a.value === 0 && b?.type === "Literal" && b.value === 10) {
            r.hit(node, `Cutting a timestamp to its first 10 characters gives the UTC day of a moment. For a moment's day ${help.day}; for a calendar day ${help.isoDay}. To take ten items of a list, name the count in a constant.`);
          }
        } else if (name === "split" && node.arguments[0]?.type === "Literal" && node.arguments[0].value === "T" && node.parent.type === "MemberExpression") {
          r.hit(node, `Splitting a timestamp at "T" gives the UTC day of a moment. For a moment's day ${help.day}; for a calendar day ${help.isoDay}.`);
        } else if (name === "parse" && node.callee.object.type === "Identifier" && node.callee.object.name === "Date" && node.arguments[0] && isLocalDateString(node.arguments[0])) {
          r.hit(node, `Date.parse of a time with no zone reads it in the server's zone. ${help.day}.`);
        }
      },
      NewExpression(node) {
        if (node.callee.type !== "Identifier") return;
        if (node.callee.name === "Date") {
          if (node.arguments.length >= 2) {
            r.hit(node, `new Date(year, month, …) builds the date in the server's zone. Use new Date(Date.UTC(…)) for a calendar day, or ${help.day}.`);
          } else if (node.arguments.length === 1 && isLocalDateString(node.arguments[0])) {
            r.hit(node, `A date string with no zone reads any time in it in the server's zone. End it with Z, ${help.parseDay}, or ${help.day}.`);
          }
        }
      },
      "NewExpression[callee.property.name='DateTimeFormat']": checkFormatter,
      "CallExpression[callee.property.name='DateTimeFormat']": checkFormatter,
      ImportDeclaration(node) {
        const banned = LOCAL_IMPORTS[node.source.value];
        if (!banned) return;
        for (const s of node.specifiers) {
          if (s.type === "ImportNamespaceSpecifier") {
            r.hit(s, `Import ${node.source.value} functions by name, so the ones that work on the server's local fields can be seen.`);
          } else if (s.type === "ImportSpecifier" && banned.has(s.imported.name ?? s.imported.value)) {
            r.hit(s, `${s.imported.name} from ${node.source.value} works on the server's local fields. ${help.day}.`);
          }
        }
      },
      TaggedTemplateExpression(node) {
        const tag = node.tag.type === "Identifier" ? node.tag.name : propName(node.tag);
        if (!SQL_TAGS.has(tag)) return;
        if (node.quasi.quasis.some((q) => SQL_ZONE.test(q.value.raw))) {
          r.hit(node, `now(), current_date and ::date in SQL take the database session's zone once stored in a date or a timestamp without zone, which every Prisma DateTime column is. Pass the moment from code, or write AT TIME ZONE 'UTC'.`);
        }
      },
      "Program:exit"(program) {
        r.done(program);
      },
    };
  },
};

const plugin = {
  meta: { name: "checkin-time" },
  rules: { "no-server-zone": noServerZone },
};
export default plugin;
