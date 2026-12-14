type SetHostTimezone = (tz: string | undefined) => string | undefined;

declare global {
    var __setHostTimezone: SetHostTimezone | undefined;
}

/**
 * Pin the process timezone to a zone west of UTC for the duration of a suite.
 *
 * Calendar-date fields read back at UTC midnight; rendering one through a
 * wall-clock zone west of UTC yields the previous day. These tests only prove
 * that if the process is actually in such a zone — CI runs in UTC, where the
 * bug is invisible. See docs/conventions.md, "A day is not a moment".
 *
 * The test file's own process.env is a copy, so the zone is set through the
 * host setter that test/tzJsdomEnvironment.mjs and test/tzNodeEnvironment.mjs
 * provide; under any other environment this throws rather than pin nothing.
 *
 * A jest lifecycle wrapper, not a React hook — call it inside a describe block.
 */
export function pinTimezone(tz = "America/Chicago") {
    let original: string | undefined;
    beforeAll(() => { original = hostTimezoneSetter()(tz); });
    afterAll(() => { hostTimezoneSetter()(original); });
}

function hostTimezoneSetter(): SetHostTimezone {
    const setter = globalThis.__setHostTimezone;
    if (!setter) {
        throw new Error(
            "pinTimezone needs a host-timezone test environment: the default jsdom one, " +
            "or `@jest-environment ./test/tzNodeEnvironment.mjs` in place of `node`.",
        );
    }
    return setter;
}
