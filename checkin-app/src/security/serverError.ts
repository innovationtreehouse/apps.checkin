/**
 * The opaque 500 both wrappers answer with when something unexpected fails.
 *
 * IMPORTANT: This file is CODEOWNERS-gated.
 */
import type { NextRequest, NextResponse } from 'next/server';
import { apiError } from '@/lib/api-response';
import { logBackendError } from '@/lib/logger';

/**
 * Writes the ErrorLog row withAuth writes, keyed by method and path without the query
 * string, and answers the opaque 500. A failed write never changes the response.
 * `label` names the failing step on the console only.
 */
export async function recordedServerError(label: string, err: unknown, req: NextRequest): Promise<NextResponse> {
    console.error(`${label}:`, err);
    try {
        await logBackendError(err, `${req.method} ${new URL(req.url).pathname}`);
    } catch (loggingError) {
        console.error('[security] Failed to record error:', loggingError);
    }
    return apiError('Internal Server Error', 500);
}
