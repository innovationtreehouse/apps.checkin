/**
 * @jest-environment node
 */
// No per-file mock: a node suite must load the real authOptions, not a stub.
import { authOptions } from '@/lib/auth-options';

test('a node suite with no per-file mock gets the real authOptions', () => {
    expect(authOptions.providers.map((p) => p.id)).toContain('google');
    expect(typeof authOptions.callbacks?.jwt).toBe('function');
    expect(typeof authOptions.callbacks?.signIn).toBe('function');
    expect(typeof authOptions.adapter?.getUserByEmail).toBe('function');
});
