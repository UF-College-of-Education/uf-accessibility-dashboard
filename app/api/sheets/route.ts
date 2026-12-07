// app/api/sheets/route.ts
// Server-side proxy for ALL Google Sheets requests (both GET and POST).
// This eliminates CORS/redirect issues and removes the need for
// NEXT_PUBLIC_GOOGLE_SCRIPT_URL on the client side.

import { NextRequest, NextResponse } from 'next/server';

const GOOGLE_SCRIPT_URL = process.env.NEXT_PUBLIC_GOOGLE_SCRIPT_URL || '';
// Optional. When set here (server-only, not NEXT_PUBLIC) and as the Apps Script
// property SHARED_SECRET, the script rejects requests that don't come through
// this proxy. Unset = the script stays open, as before.
const SHEETS_SHARED_SECRET = process.env.SHEETS_SHARED_SECRET || '';

// Only the actions the client actually uses (see GoogleSheetsService.ts).
const ALLOWED_GET_ACTIONS = new Set(['getAllData']);
const ALLOWED_POST_ACTIONS = new Set([
  'updateStatus',
  'addTeamMember',
  'removeTeamMember',
  'updateSitePriority',
  'syncPages',
]);
// syncPages is only allowed as an insert-only batch: it adds missing rows and
// can never overwrite existing ones from here.
const MAX_SYNC_PAGES = 200;

// Disable all caching for this route
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/**
 * Parse an Apps Script response body as a JSON object.
 * Apps Script returns an HTML page (not JSON) for errors, quota limits and
 * auth problems, so anything that isn't a JSON object counts as a failure.
 */
async function readJsonObject(response: Response): Promise<Record<string, unknown> | null> {
  const text = await response.text();
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through
  }
  console.error('Google Apps Script returned a non-JSON response:', text.slice(0, 300));
  return null;
}

export async function GET(request: NextRequest) {
  if (!GOOGLE_SCRIPT_URL) {
    return NextResponse.json({ success: false, error: 'Google Script URL not configured' }, { status: 500 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const action = searchParams.get('action') || 'getAllData';

    if (!ALLOWED_GET_ACTIONS.has(action)) {
      return NextResponse.json({ success: false, error: `Unsupported action: ${action}` }, { status: 400 });
    }

    const secretParam = SHEETS_SHARED_SECRET ? `&secret=${encodeURIComponent(SHEETS_SHARED_SECRET)}` : '';
    const url = `${GOOGLE_SCRIPT_URL}?action=${encodeURIComponent(action)}${secretParam}&t=${Date.now()}`;
    const response = await fetch(url, {
      method: 'GET',
      headers: { 'Accept': 'application/json' },
      redirect: 'follow',
      cache: 'no-store',
    });

    if (!response.ok) {
      console.error('Sheets proxy GET: Apps Script returned HTTP', response.status);
      return NextResponse.json(
        { success: false, error: `Google Script returned HTTP ${response.status}` },
        { status: 502 }
      );
    }

    const data = await readJsonObject(response);
    if (!data) {
      return NextResponse.json(
        { success: false, error: 'Google Script returned a non-JSON response' },
        { status: 502 }
      );
    }

    // Return with no-cache headers so browsers always get fresh data
    return NextResponse.json(data, {
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'Pragma': 'no-cache',
      },
    });
  } catch (error) {
    console.error('Sheets proxy GET error:', error);
    return NextResponse.json({ success: false, error: String(error) }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  if (!GOOGLE_SCRIPT_URL) {
    return NextResponse.json({ success: false, error: 'Google Script URL not configured' }, { status: 500 });
  }

  try {
    const body: unknown = await request.json();
    const action =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>).action
        : undefined;
    if (typeof action !== 'string' || !ALLOWED_POST_ACTIONS.has(action)) {
      return NextResponse.json(
        { success: false, error: `Unsupported action: ${String(action)}` },
        { status: 400 }
      );
    }

    const payload: Record<string, unknown> = { ...(body as Record<string, unknown>) };
    delete payload.secret;
    if (action === 'syncPages') {
      const pages = payload.pages;
      if (!Array.isArray(pages) || pages.length === 0 || pages.length > MAX_SYNC_PAGES) {
        return NextResponse.json(
          { success: false, error: `syncPages needs 1-${MAX_SYNC_PAGES} pages` },
          { status: 400 }
        );
      }
      payload.insertOnly = true;
    }
    if (SHEETS_SHARED_SECRET) payload.secret = SHEETS_SHARED_SECRET;

    // POST to Google Apps Script from server side (no CORS, follows redirects properly)
    const response = await fetch(GOOGLE_SCRIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'follow',
      cache: 'no-store',
    });

    // A non-2xx status means the write did not go through.
    if (!response.ok) {
      console.error('Sheets proxy POST: Apps Script returned HTTP', response.status);
      return NextResponse.json(
        { success: false, error: `Google Script returned HTTP ${response.status}` },
        { status: 502 }
      );
    }

    // An HTML body (error / quota / login page) is not a successful write.
    const data = await readJsonObject(response);
    if (!data) {
      return NextResponse.json(
        { success: false, error: 'Google Script returned a non-JSON response; the change was not confirmed' },
        { status: 502 }
      );
    }

    // Propagate the inner success/failure from Google Apps Script
    if (data.success === false) {
      console.error('Google Apps Script error:', data.error);
      return NextResponse.json({ success: false, error: data.error || 'Apps Script returned failure' });
    }

    return NextResponse.json({ success: true, data });
  } catch (error) {
    console.error('Sheets proxy POST error:', error);
    return NextResponse.json({ success: false, error: String(error) }, { status: 500 });
  }
}
