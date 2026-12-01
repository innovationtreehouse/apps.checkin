// Jest gives each test file a copy of process.env, so a test cannot move the
// process timezone itself. These environments hand the sandbox a setter that
// writes the host's real process.env.TZ, which Node applies to Date and Intl at
// once, and restore the original zone when the file ends, even if it threw.
function setHostTimezone(tz) {
    const previous = process.env.TZ;
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
    return previous;
}

export function withHostTimezone(BaseEnvironment) {
    return class HostTimezoneEnvironment extends BaseEnvironment {
        async setup() {
            this.originalTimezone = process.env.TZ;
            await super.setup();
            this.global.__setHostTimezone = setHostTimezone;
        }

        async teardown() {
            try {
                await super.teardown();
            } finally {
                setHostTimezone(this.originalTimezone);
            }
        }
    };
}
