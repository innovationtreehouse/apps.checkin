/**
 * @jest-environment node
 */
/**
 * The settings reads with no settings row: each answers the schema's column defaults.
 * The prisma mock has read methods only, so a read that writes throws.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { GET as LOCALIZATION_GET } from '@/app/api/admin/settings/localization/route';
import { GET as EMAIL_GET } from '@/app/api/settings/email/route';
import { GET as MEMBERSHIP_GET } from '@/app/api/settings/membership/route';
import { APP_SETTINGS_DEFAULTS } from '@/lib/appSettings';
import { BOARD_SETTINGS_DEFAULTS } from '@/lib/boardSettings';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        appSettings: { findUnique: jest.fn().mockResolvedValue(null) },
        boardSettings: { findUnique: jest.fn().mockResolvedValue(null) },
    },
}));

const schema = readFileSync(path.join(process.cwd(), 'prisma/schema.prisma'), 'utf8');

/** What a row created with nothing but its id holds, read from the model in schema.prisma; `@updatedAt` and `@ignore` columns are left out. */
function columnDefaults(model: string): Record<string, unknown> {
    const body = schema.match(new RegExp(`^model ${model} \\{$([\\s\\S]*?)^\\}$`, 'm'))?.[1] ?? '';
    const defaults: Record<string, unknown> = {};
    for (const line of body.split('\n')) {
        const [, field, optional, attributes] = line.match(/^\s+(\w+)\s+\w+(?:\[\])?(\?)?(.*)$/) ?? [];
        if (!field || /@(updatedAt|ignore)\b/.test(attributes)) continue;
        const value = attributes.match(/@default\((.*?)\)/)?.[1];
        if (value === undefined && !optional) throw new Error(`${model}.${field} has no default`);
        defaults[field] = value === undefined ? null : JSON.parse(value);
    }
    return defaults;
}

const get = async (handler: (req: NextRequest) => Promise<Response>) => {
    const res = await handler(new Request('http://localhost:4000/x') as unknown as NextRequest);
    expect(res.status).toBe(200);
    return (await res.json()).settings;
};

beforeEach(() => {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 1, isSysadmin: true, isBoardMember: true } });
});

describe('settings defaults', () => {
    it('match the columns in schema.prisma', () => {
        expect(APP_SETTINGS_DEFAULTS).toEqual(columnDefaults('AppSettings'));
        expect(BOARD_SETTINGS_DEFAULTS).toEqual(columnDefaults('BoardSettings'));
    });
});

describe('a settings read with no row', () => {
    it('answers the localization defaults', async () => {
        expect(await get(LOCALIZATION_GET)).toEqual({ ...APP_SETTINGS_DEFAULTS, updatedAt: expect.any(String) });
    });

    it('answers the membership defaults, with no year variants', async () => {
        const { BoardSettings, MembershipYearVariant } = await get(MEMBERSHIP_GET);
        expect(BoardSettings).toEqual({ ...BOARD_SETTINGS_DEFAULTS, updatedAt: expect.any(String) });
        expect(MembershipYearVariant).toEqual([]);
    });

    it('answers every email setting as unset', async () => {
        const settings = await get(EMAIL_GET);
        expect(Object.keys(settings).sort()).toEqual([
            'bgReviewerEmailAddress', 'bgReviewerEmailBouncedAt', 'boardEmailAddress', 'boardEmailBouncedAt', 'donorLetterOrgName', 'emailFromAddress', 'emailReplyToAddress',
            'financeAlertEmailAddress', 'financeAlertEmailBouncedAt', 'financeContactEmail', 'sysadminEmailAddress', 'sysadminEmailBouncedAt', 'taxIdNumber',
        ]);
        expect(new Set(Object.values(settings))).toEqual(new Set([null]));
    });
});
