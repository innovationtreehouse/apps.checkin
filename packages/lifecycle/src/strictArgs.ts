/**
 * Prisma query arguments that refuse an unknown key at any depth. Prisma's own
 * argument types check only the top-level keys of a generic call, so a stale field
 * inside `where`, `data` or `select` would compile and fail at runtime.
 *
 * `../scripts/strict-args-generator.mjs` copies this file into every generated Prisma
 * client, so it imports nothing.
 */

type StrictLeaf = string | number | bigint | boolean | symbol | null | undefined | Date | Uint8Array | ((...a: never[]) => unknown);
type StrictElem<U> = U extends readonly (infer E)[] ? E : U;
type StrictKeys<U> = U extends StrictLeaf ? never : keyof U;
type StrictAt<U, K> = U extends StrictLeaf ? never : K extends keyof U ? U[K] : never;
/** `true` when a member of `U` takes any key, as a Json column does. */
type StrictOpen<U> = U extends StrictLeaf ? never : string extends keyof U ? true : never;
/**
 * `true` when `V` is already typed as a member of `U`, such as a `Prisma.PersonWhereInput`
 * variable, which ends the recursion through Prisma's recursive inputs. A literal
 * `{ where, data }` has the keys of its input too, so the member must also be assignable to `V`.
 */
type StrictSame<V, U> = U extends StrictLeaf
    ? never
    : [keyof V] extends [keyof U]
      ? [keyof U] extends [keyof V]
        ? [U] extends [V]
          ? true
          : never
        : never
      : never;

/** `V` checked against `U`. `any`, `unknown`, scalars, `Decimal` and Json values pass through. */
type StrictValue<V, U> = 0 extends 1 & U
    ? V
    : unknown extends U
      ? V
      : V extends StrictLeaf
        ? V
        : V extends { toFixed: unknown }
          ? V
          : true extends StrictOpen<StrictElem<U>>
            ? V
            : V extends readonly (infer E)[]
              ? StrictValue<E, U>[]
              : true extends StrictSame<V, StrictElem<U>>
                ? V
                : StrictArgs<V, U>;

/** What an unknown key takes: a message naming it, or `never` for an `any` value, which any string type would accept. */
type StrictUnknown<V, K> = 0 extends 1 & V ? never : `Unknown argument ${K & string}`;

/**
 * `T` with every key that `U` lacks typed as {@link StrictUnknown}. Parameters take
 * this type alone, not intersected with `T`: an intersection leaves `T` unchecked.
 */
export type StrictArgs<T, U> = {
    [K in keyof T]: K extends StrictKeys<StrictElem<U>> ? StrictValue<T[K], StrictAt<StrictElem<U>, K>> : StrictUnknown<T[K], K>;
};
