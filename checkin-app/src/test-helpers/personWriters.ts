/** Finds the source files that write a Person, for the tests that hold each writer to a follow-on step. */
import fs from "fs";
import path from "path";

const SRC_ROOT = path.join(__dirname, "..");
const SKIPPED_DIRS = ["__tests__", "generated", "dev", "test-helpers"];

const PERSON_WRITE = /\.person\.(create|createMany|createManyAndReturn|update|updateMany|upsert)\(|\bpeople\(tx\)\.(create|update|updateMany)\(|\bcreate(PersonInHousehold|InOwnHousehold)\(/g;

export type SourceFile = { rel: string; src: string };

/** Every app source file, without tests, dev seeds and generated code. */
export function sourceFiles(dir = SRC_ROOT): SourceFile[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) return SKIPPED_DIRS.includes(e.name) ? [] : sourceFiles(full);
        if (!/\.tsx?$/.test(e.name) || /\.test\.tsx?$/.test(e.name)) return [];
        return [{ rel: path.relative(SRC_ROOT, full), src: fs.readFileSync(full, "utf8") }];
    });
}

/** The source of the call opening just before `start`, by balancing parentheses. */
function callText(src: string, start: number): string {
    let depth = 1;
    let i = start;
    while (i < src.length && depth > 0) {
        if (src[i] === "(") depth++;
        if (src[i] === ")") depth--;
        i++;
    }
    return src.slice(start, i);
}

/** Whether `src` writes one of these Person columns itself, or writes data it was handed. */
export function writesPersonColumn(src: string, columns: readonly string[]): boolean {
    const anyColumn = columns.join("|");
    if (new RegExp(`\\bupdateData\\.(${anyColumn})\\s*=`).test(src)) return true;
    const setsColumn = new RegExp(`(^|[\\s{,])(${anyColumn})\\s*[:,}]|\\.\\.\\.data\\b|,\\s*data\\)`);
    return [...src.matchAll(PERSON_WRITE)].some((m) =>
        setsColumn.test(callText(src, m.index + m[0].length).replace(/(where|select):\s*\{[^}]*\}/g, "")));
}

/** Whether `src` calls the shared step that adds a person to an existing household. */
export const addsPersonToHousehold = (src: string): boolean => /\baddPersonToHousehold\(/.test(src);

/** Whether `src` calls the shared step that changes a person's sign-in email. */
export const changesSignInEmail = (src: string): boolean => /\bchangeSignInEmail\(/.test(src);
