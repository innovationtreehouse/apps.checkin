/**
 * @jest-environment node
 */
/** Who may save Settings → Email, through the real withAuth: a refused caller writes nothing. */
import { getServerSession } from 'next-auth/next';
import prisma from '@/lib/prisma';
import { PUT } from '../route';

const put = () => PUT(new Request('http://localhost/api/settings/email', { method: 'PUT', body: JSON.stringify({ donorLetterOrgName: 'Example Makerspace' }) }) as never);

it.each([
    ['signed out', null, 401],
    ['a member', {}, 403],
    ['operations', { isOperations: true }, 403],
    ['finance', { isFinance: true }, 403],
])('refuses %s and writes nothing', async (_who, claims, status) => {
    jest.mocked(getServerSession).mockResolvedValue(claims && { user: { id: 5, ...claims }, expires: '2099-01-01' });
    const transaction = jest.fn();
    prisma.$transaction = transaction;
    expect((await put()).status).toBe(status);
    expect(transaction).not.toHaveBeenCalled();
});
