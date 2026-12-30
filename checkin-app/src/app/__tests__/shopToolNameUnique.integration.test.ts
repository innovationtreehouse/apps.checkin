/**
 * @jest-environment node
 *
 * A tool's name is never blank and no two tools share one, compared trimmed and
 * case-insensitively; the unique index holds when two creates race.
 */
import { POST as createTool } from '@/app/api/shop/tools/route';
import { PATCH as editTool } from '@/app/api/shop/tools/[id]/route';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { toolNameFields } from '@/lib/shop/toolName';
import { getServerSession } from 'next-auth/next';
import type { NextRequest } from 'next/server';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

const TAG = 'shop-tool-name-unique-test';
const NAME = `Lathe ${TAG}`;

const req = (method: string, body: unknown) =>
    new Request('http://localhost:4000/api/shop/tools', { method, body: JSON.stringify(body) }) as unknown as NextRequest;
const create = (name: unknown) => createTool(req('POST', { name }));
const rename = (id: number, name: unknown) => editTool(req('PATCH', { name }), { params: Promise.resolve({ id: String(id) }) });
const toolsNamed = (name: string) => prisma.tool.findMany({ where: { name: { equals: name, mode: 'insensitive' } } });

describe('tool names are unique and never blank', () => {
    let boardId: number;
    let householdId: number;

    beforeAll(async () => {
        const board = await fixtureClient.person.create({
            data: { email: `board-${TAG}@example.com`, name: 'Board', isBoardMember: true, isHouseholdLead: true, household: { create: { name: TAG } } },
        });
        boardId = board.id;
        householdId = board.householdId;
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isSysadmin: false, isBoardMember: true } });
    });

    afterEach(() => prisma.tool.deleteMany({ where: { name: { contains: TAG, mode: 'insensitive' } } }));

    afterAll(async () => {
        await prisma.auditLog.deleteMany({ where: { actorId: boardId } });
        await prisma.person.deleteMany({ where: { id: boardId } });
        await prisma.household.deleteMany({ where: { id: householdId } });
    });

    it('stores a new tool trimmed', async () => {
        const res = await create(`  ${NAME} `);
        expect(res.status).toBe(200);
        expect((await res.json()).tool).toMatchObject({ name: NAME });
        expect(await prisma.tool.findFirst({ where: { name: NAME } })).toMatchObject({ nameKey: NAME.toLowerCase() });
    });

    it.each([[''], ['   ']])('refuses to create the blank name %p', async (name) => {
        expect((await create(name)).status).toBe(400);
    });

    it('refuses a repeat, ignoring case and outer spaces, naming the tool that holds it', async () => {
        await create(NAME);
        const res = await create(` ${NAME.toUpperCase()}`);
        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe(`A tool named "${NAME}" already exists.`);
        expect(await toolsNamed(NAME)).toHaveLength(1);
    });

    it('refuses a rename into another tool\'s name and keeps both tools', async () => {
        await create(NAME);
        const other = (await (await create(`${NAME} 2`)).json()).tool;
        const res = await rename(other.id, NAME.toLowerCase());
        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe(`A tool named "${NAME}" already exists.`);
        expect(await prisma.tool.findUnique({ where: { id: other.id } })).toMatchObject({ name: `${NAME} 2` });
    });

    it('refuses to rename a tool to a blank name', async () => {
        const tool = (await (await create(NAME)).json()).tool;
        expect((await rename(tool.id, '  ')).status).toBe(400);
        expect(await prisma.tool.findUnique({ where: { id: tool.id } })).toMatchObject({ name: NAME });
    });

    it('lets a tool change the case of its own name', async () => {
        const tool = (await (await create(NAME)).json()).tool;
        expect((await rename(tool.id, NAME.toUpperCase())).status).toBe(200);
    });

    it('makes one tool when two creates of one name race', async () => {
        const statuses = (await Promise.all([create(NAME), create(NAME)])).map((r) => r.status).sort();
        expect(statuses).toEqual([200, 409]);
        expect(await toolsNamed(NAME)).toHaveLength(1);
    });

    it('refuses a blank name written past the routes', async () => {
        await expect(prisma.tool.create({ data: toolNameFields('  ') })).rejects.toThrow();
    });
});
