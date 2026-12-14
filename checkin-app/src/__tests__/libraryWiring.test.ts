/**
 * Every libraries.json entry must be a checkin-app dependency (a missing workspace
 * dep resolves locally but fails the Docker/CI build), transpiled by Next, and
 * wired at boot from src/lib/<camelCase name>/configure.ts by instrumentation.ts.
 */
import fs from "node:fs";
import path from "node:path";
import libraries from "../../libraries.json";
import pkgJson from "../../package.json";
import nextConfig from "../../next.config";

const camel = (name: string) => name.replace(/_(\w)/g, (_, c: string) => c.toUpperCase());
const instrumentation = fs.readFileSync(path.join(__dirname, "../instrumentation.ts"), "utf8");

/** The configure*Runtime functions a library's configure module exports. */
const runtimeExports = (dir: string) => {
  const source = fs.readFileSync(path.join(__dirname, `../lib/${dir}/configure.ts`), "utf8");
  return [...source.matchAll(/^export function (configure\w*Runtime)\(/gm)].map((m) => m[1]);
};

describe.each(libraries.map((lib) => [lib.name, lib.package]))("libraries.json %s", (name, pkg) => {
  it("is a checkin-app dependency", () => {
    expect(Object.keys(pkgJson.dependencies)).toContain(pkg);
  });

  it("is transpiled by Next", () => {
    expect(nextConfig.transpilePackages).toContain(pkg);
  });

  it("is wired at boot from its configure module", () => {
    const dir = camel(name);
    expect(fs.existsSync(path.join(__dirname, `../lib/${dir}/configure.ts`))).toBe(true);
    expect(instrumentation).toContain(`import("@/lib/${dir}/configure")`);
  });

  it("has its configure runtime called by register()", async () => {
    const dir = camel(name);
    expect(runtimeExports(dir)).toHaveLength(1);

    const configure = jest.fn();
    const runtimeEnv = process.env.NEXT_RUNTIME;
    process.env.NEXT_RUNTIME = "nodejs";
    try {
      await jest.isolateModulesAsync(async () => {
        for (const other of libraries.map((lib) => camel(lib.name))) {
          const stubs = runtimeExports(other).map((fn) => [fn, other === dir ? configure : jest.fn()]);
          jest.doMock(`@/lib/${other}/configure`, () => Object.fromEntries(stubs));
        }
        const { register } = await import("../instrumentation");
        await register();
      });
    } finally {
      if (runtimeEnv === undefined) delete process.env.NEXT_RUNTIME;
      else process.env.NEXT_RUNTIME = runtimeEnv;
    }
    expect(configure).toHaveBeenCalledTimes(1);
  });
});
