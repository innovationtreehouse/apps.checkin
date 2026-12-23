import { sameAddress, storedEmail } from '@/lib/prismaEmailNormalize';

describe('storedEmail', () => {
    it.each([
        ['an empty string', ''],
        ['spaces', '   '],
        ['tabs and newlines', '\t\n '],
    ])('stores %s as null', (_label, email) => {
        expect(storedEmail(email)).toBeNull();
    });

    it('trims and lowercases an address', () => {
        expect(storedEmail('  Foo.Bar@Example.COM ')).toBe('foo.bar@example.com');
    });
});

describe('sameAddress', () => {
    it('normalizes the address and escapes every LIKE wildcard in it', () => {
        expect(sameAddress(' Jane_Doe%a\\b@Example.com ')).toEqual({ equals: 'jane\\_doe\\%a\\\\b@example.com', mode: 'insensitive' });
    });
});
