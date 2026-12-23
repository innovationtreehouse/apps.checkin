import prisma from '@/lib/prisma';
import { sendTemplated } from '@/lib/email-templates/send';
import { POSITION_LABELS, positionPageHref, sendCheckEmail, type Position } from '../positionCheck';

jest.mock('@/lib/email-templates/send', () => ({ sendTemplated: jest.fn() }));

describe('sendCheckEmail', () => {
    const create = jest.fn();
    let errors: jest.SpyInstance;

    beforeEach(() => {
        errors = jest.spyOn(console, 'error').mockImplementation(() => {});
        create.mockReset().mockResolvedValue({ id: 1 });
        prisma.auditLog.create = create;
        prisma.auditLog.findMany = jest.fn().mockResolvedValue([{ affectedEntityId: 8, newData: { position: 'KEYHOLDER' } }]);
        prisma.person.findUnique = jest.fn().mockResolvedValue({ name: 'New Keyholder', email: 'keyholder@example.com' });
    });
    afterEach(() => errors.mockRestore());

    it('records a send that throws as failed, so it stays on the Problems list to retry', async () => {
        jest.mocked(sendTemplated).mockRejectedValue(new Error('provider down'));
        await expect(sendCheckEmail([41, 42], 3)).resolves.toBe(false);
        expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({ actorId: 3, affectedEntityId: 41, newData: { ok: false, ackIds: [41, 42] } }) });
    });

    it('reports the email sent even when its outcome could not be recorded', async () => {
        jest.mocked(sendTemplated).mockResolvedValue(true);
        create.mockRejectedValue(new Error('connection lost'));
        await expect(sendCheckEmail([41], 3)).resolves.toBe(true);
    });
});

describe('positionPageHref', () => {
    it('links a program position to its program', () => {
        expect(positionPageHref({ position: 'PROGRAM_VOLUNTEER', programId: 7 })).toBe('/program-ops/programs/7');
        expect(positionPageHref({ position: 'CORE_VOLUNTEER', programId: 7 })).toBe('/program-ops/programs/7');
    });

    it('links a bucket owner and a bucket treasurer to the budgets page', () => {
        expect(positionPageHref({ position: 'BUDGET_OWNER' })).toBe('/budgets');
        expect(positionPageHref({ position: 'BUDGET_TREASURER' })).toBe('/budgets');
    });

    it('links a tool certifier to the tools page', () => {
        expect(positionPageHref({ position: 'TOOL_CERTIFIER' })).toBe('/shop-ops/manage');
    });

    const roles: Position[] = ['SYSADMIN', 'BOARD', 'KEYHOLDER', 'BG_REVIEWER', 'OPERATIONS', 'INVENTORY_MANAGER', 'FINANCE', 'KEY_VOLUNTEER'];
    it.each(roles)('links the %s role to the roles page', (position) => {
        expect(positionPageHref({ position })).toBe('/membership-ops/roles');
    });

    it('covers every position', () => {
        const linked = [...roles, 'PROGRAM_VOLUNTEER', 'CORE_VOLUNTEER', 'BUDGET_OWNER', 'BUDGET_TREASURER', 'TOOL_CERTIFIER'];
        expect(linked.sort()).toEqual(Object.keys(POSITION_LABELS).sort());
    });

    it('links an acknowledgement with no position to the roles page', () => {
        expect(positionPageHref({})).toBe('/membership-ops/roles');
    });
});
