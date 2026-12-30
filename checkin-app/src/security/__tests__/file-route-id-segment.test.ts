/**
 * @jest-environment node
 *
 * Every registered file route names its served row with an `[id]` path segment,
 * so the row a file comes from is always the one the path names.
 */
import '@/security/registry';
import { allFileRoutes } from '@/security/core';

describe('registered file routes', () => {
    const endpoints = [...allFileRoutes()].map(([endpoint]) => endpoint);

    it('include the registry file routes', () => {
        expect(endpoints.length).toBeGreaterThan(0);
    });

    it.each(endpoints)('%s carries an [id] segment', endpoint => {
        expect(endpoint.split(' ')[1].split('/')).toContain('[id]');
    });
});
