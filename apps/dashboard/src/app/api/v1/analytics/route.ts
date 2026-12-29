import { getClickHouseSink } from '@/lib/clickhouse';
import { NextRequest, NextResponse } from 'next/server';
import { dbStore } from '@/lib/db';
import { authorize, audit, canSeeSite, denied } from '@/lib/access';
import { logger } from '@/lib/logger';

/** Never return key material (even hashes) to the browser. */
function publicSite<T extends { keyHash?: string; apiKey?: string }>(site: T | null): Omit<T, 'keyHash'> | null {
  if (!site) return null;
  const { keyHash: _k, ...rest } = site;
  return rest;
}

const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+(xn--[a-z0-9-]{2,59}|[a-z]{2,63})$|^localhost$/;
const SITE_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const requestedSiteId = searchParams.get('siteId') || undefined;
  // Without a siteId a site-scoped caller gets its own first site, so the site is checked here.
  const auth = await authorize(req, 'analytics:read', { siteId: requestedSiteId });
  if (!auth.ok) return denied(auth);
  const principal = auth.principal;

  try {
    const type = searchParams.get('type') || 'all';

    const allSites = await dbStore.listSites(true);
    const sites = principal.siteIds === null ? allSites : allSites.filter((s) => canSeeSite(principal, s.id));

    // Determine target site.
    let targetSite = null;
    if (requestedSiteId) {
      targetSite = sites.find((s) => s.id === requestedSiteId) || (principal.siteIds === null ? await dbStore.getSiteById(requestedSiteId) : null);
      if (!targetSite && principal.siteIds === null) {
        return NextResponse.json({ error: 'Not Found', message: 'Unknown site' }, { status: 404 });
      }
    } else if (sites.length > 0) {
      // Prefer a real site if available, otherwise use the first site.
      targetSite = sites.find((s) => !s.isDemo) || sites[0];
    }

    // An undefined siteId reads every site, so a site-scoped caller must have a site here.
    if (!targetSite && principal.siteIds !== null) {
      return NextResponse.json({ error: 'Forbidden', message: 'No accessible site' }, { status: 403 });
    }
    const siteId = targetSite?.id;
    const isDemo = targetSite?.isDemo ?? false;

    if (type === 'overview') {
      const overview = await dbStore.getOverview(siteId, isDemo);
      return NextResponse.json(overview);
    }

    if (type === 'timeseries') {
      const timeseries = await dbStore.getTimeseries(siteId, isDemo);
      return NextResponse.json(timeseries);
    }

    if (type === 'actors') {
      const topActors = await dbStore.getTopActors(siteId, 8, isDemo);
      return NextResponse.json(topActors);
    }

    if (type === 'endpoints') {
      const topEndpoints = await dbStore.getTopEndpoints(siteId, 8, isDemo);
      return NextResponse.json(topEndpoints);
    }

    if (type === 'tiers') {
      return NextResponse.json(await dbStore.getIntegrationTiers(siteId, isDemo));
    }

    if (type === 'live') {
      const liveEvents = await dbStore.getLiveEvents(siteId, 30, isDemo);
      return NextResponse.json(liveEvents);
    }

    // Default: aggregate all sections for the dashboard.
    const [overview, timeseries, topActors, topEndpoints, liveEvents, integrationTiers] = await Promise.all([
      dbStore.getOverview(siteId, isDemo),
      dbStore.getTimeseries(siteId, isDemo),
      dbStore.getTopActors(siteId, 8, isDemo),
      dbStore.getTopEndpoints(siteId, 8, isDemo),
      dbStore.getLiveEvents(siteId, 30, isDemo),
      dbStore.getIntegrationTiers(siteId, isDemo),
    ]);

    return NextResponse.json({
      sites: sites.map((x) => publicSite(x)),
      selectedSite: publicSite(targetSite),
      isDemo,
      overview,
      timeseries,
      topActors,
      topEndpoints,
      liveEvents,
      integrationTiers,
    });
  } catch (err: unknown) {
    logger.error('Analytics query error', { error: err instanceof Error ? err.message : String(err) });
    return NextResponse.json(
      { error: 'Internal Server Error', message: 'Failed to retrieve analytics' },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  const auth = await authorize(req, 'sites:write');
  if (!auth.ok) return denied(auth);

  try {
    const body = await req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body) || !body.domain) {
      return NextResponse.json(
        { error: 'Missing required field: domain' },
        { status: 400 }
      );
    }

    const domain = typeof body.domain === 'string' ? body.domain.trim().toLowerCase() : '';
    if (!DOMAIN_RE.test(domain)) {
      return NextResponse.json({ error: 'Invalid domain (use a bare hostname such as example.com)' }, { status: 400 });
    }
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 120) : undefined;

    const isDemo = body.isDemo === true;
    const { site, created } = await dbStore.getOrCreateSiteWithStatus(domain, name, isDemo);
    await audit(auth.principal, created ? 'site.create' : 'site.lookup', site.id, { domain, isDemo });

    // apiKey is present only on first creation (shown once). keyHash is never returned.
    return NextResponse.json(
      { success: true, created, site: publicSite(site) },
      { status: created ? 201 : 200, headers: created ? { 'Cache-Control': 'no-store' } : undefined }
    );
  } catch (err: unknown) {
    logger.error('Site creation error', { error: err instanceof Error ? err.message : String(err) });
    return NextResponse.json(
      { error: 'Internal Server Error', message: 'Failed to register site' },
      { status: 500 }
    );
  }
}

export async function DELETE(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const siteId = searchParams.get('siteId');
  const auth = await authorize(req, 'data:delete', { siteId });
  if (!auth.ok) return denied(auth);

  try {
    if (!siteId || !SITE_ID_RE.test(siteId)) {
      return NextResponse.json({ error: 'Missing or invalid siteId parameter' }, { status: 400 });
    }

    const res = await dbStore.deleteSiteEvents(siteId);
    await audit(auth.principal, 'data.delete', siteId, { deletedEvents: res.count });
    // The optional ClickHouse copy must go too, or the deletion would be incomplete.
    let analyticsCopyDeleted: boolean | undefined;
    const sink = getClickHouseSink();
    if (sink) {
      try {
        await sink.deleteSite(siteId);
        analyticsCopyDeleted = true;
      } catch (err) {
        analyticsCopyDeleted = false;
        logger.error('ClickHouse deletion error', { error: err instanceof Error ? err.message : String(err) });
      }
    }
    return NextResponse.json({ success: analyticsCopyDeleted !== false, deletedEvents: res.count, analyticsCopyDeleted }, { status: analyticsCopyDeleted === false ? 502 : 200 });
  } catch (err: unknown) {
    logger.error('Data deletion error', { error: err instanceof Error ? err.message : String(err) });
    return NextResponse.json(
      { error: 'Internal Server Error', message: 'Failed to delete site events' },
      { status: 500 }
    );
  }
}
