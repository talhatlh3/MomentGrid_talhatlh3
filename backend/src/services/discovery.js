const DAY = 86400000;
export const DISCOVERY_LIMIT = 30;
export const RETENTION_DAYS = 7;
const fail = (status, message) => Object.assign(new Error(message), { status });

export function discoveryDay(now = new Date()) {
  // YouTube's daily quota resets at midnight Pacific time.
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles',
    year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export function discoveryPlatform(input) {
  const platform = input?.platform ?? 'youtube';
  if (!['youtube', 'instagram', 'tiktok'].includes(platform)) throw fail(400, 'Unknown discovery platform.');
  if (platform !== 'youtube') throw fail(409, 'This platform is disabled: authorized, reliable free public video statistics have not been validated.');
  return platform;
}

export async function getDiscoverySettings(db, env = process.env) {
  const saved = db.discoverySettings?.findUnique
    ? await db.discoverySettings.findUnique({ where: { id: 'owner' } })
    : null;
  return {
    apifyEnabled: saved?.apifyEnabled ?? Boolean(env.APIFY_API_TOKEN?.trim()),
    unofficialEnabled: saved?.unofficialEnabled ?? false,
    researchApiEnabled: saved?.researchApiEnabled ?? false,
    instagramSessionReady: saved?.instagramSessionReady ?? Boolean(env.INSTAGRAM_SESSION_FILE?.trim()),
    apifyConfigured: Boolean(env.APIFY_API_TOKEN?.trim()),
    researchApiConfigured: Boolean(env.TIKTOK_RESEARCH_ACCESS_TOKEN?.trim()),
    instagramConfigured: Boolean(env.INSTAGRAM_USERNAME?.trim() && env.INSTAGRAM_SESSION_FILE?.trim())
  };
}

export async function updateDiscoverySettings(db, input, env = process.env) {
  const body = input || {};
  for (const key of ['apifyEnabled', 'unofficialEnabled', 'researchApiEnabled']) {
    if (body[key] !== undefined && typeof body[key] !== 'boolean') throw fail(400, 'Discovery settings must be boolean values.');
  }
  const current = await getDiscoverySettings(db, env);
  const next = {
    apifyEnabled: body.apifyEnabled ?? current.apifyEnabled,
    unofficialEnabled: body.unofficialEnabled ?? current.unofficialEnabled,
    researchApiEnabled: body.researchApiEnabled ?? current.researchApiEnabled,
    instagramSessionReady: current.instagramConfigured
  };
  if (next.apifyEnabled && !current.apifyConfigured) throw fail(409, 'Set APIFY_API_TOKEN on the backend before enabling Apify.');
  if (next.researchApiEnabled && !current.researchApiConfigured) throw fail(409, 'TikTok Research API is not configured or approved.');
  if (!next.unofficialEnabled) next.researchApiEnabled = false;
  const saved = await db.discoverySettings.upsert({ where: { id: 'owner' }, create: { id: 'owner', ...next }, update: next });
  return { ...saved, apifyConfigured: current.apifyConfigured, researchApiConfigured: current.researchApiConfigured, instagramConfigured: current.instagramConfigured };
}

export function discoveryFilters(input) {
  const minimumViews = input?.minimumViews ?? '0';
  const verifiedOnly = input?.verifiedOnly ?? false;
  if (typeof minimumViews !== 'string' || !/^\d{1,19}$/.test(minimumViews) || typeof verifiedOnly !== 'boolean') {
    throw fail(400, 'Enter valid minimum views and verification filters.');
  }
  return { minimumViews, verifiedOnly };
}

export function verifyVideo(video, checkedAt) {
  const published = Date.parse(video.publishedAt);
  const verified = typeof video.views === 'string' && /^\d+$/.test(video.views) && Number.isFinite(published) && published <= Date.parse(checkedAt);
  return { ...video, platform: 'youtube', provider: 'YouTube Data API', checkedAt,
    verification: verified ? 'official' : 'incomplete' };
}

export function filterVideos(videos, filters, days, order, checkedAt) {
  const now = Date.parse(checkedAt);
  const seen = new Set();
  const result = videos.filter(video => {
    if (seen.has(video.id)) return false;
    seen.add(video.id);
    if (filters.verifiedOnly && video.verification !== 'official') return false;
    if (BigInt(filters.minimumViews) > 0n && (video.views === null || BigInt(video.views) < BigInt(filters.minimumViews))) return false;
    const date = Date.parse(video.publishedAt);
    if (filters.verifiedOnly && days && date < now - days * DAY) return false;
    return true;
  });
  // Keep the platform's relevance/date order; sort by actual returned counts
  // only within the current page when the user requests views.
  if (order === 'viewCount') result.sort((a, b) => {
    if (a.views === null) return b.views === null ? 0 : 1;
    if (b.views === null) return -1;
    if (BigInt(a.views) === BigInt(b.views)) return 0;
    return BigInt(a.views) > BigInt(b.views) ? -1 : 1;
  });
  return result;
}

export async function reserveDiscovery(db, now = new Date()) {
  const day = discoveryDay(now);
  await db.discoveryQuota.createMany({ data: [{ day }], skipDuplicates: true });
  const claimed = await db.discoveryQuota.updateMany({
    where: { day, requests: { lt: DISCOVERY_LIMIT } },
    data: { requests: { increment: 1 } }
  });
  if (!claimed.count) throw fail(429, 'Daily MomentGrid discovery limit reached. Try after midnight Pacific time.');
  return day;
}

export async function recordDiscoveryStatus(db, day, status) {
  await db.discoveryQuota.update({ where: { day }, data: { lastStatus: status, checkedAt: new Date() } });
}

export async function saveDiscoverySnapshots(db, owner, videos) {
  const data = videos.filter(video => video.verification === 'official').map(video => ({
    owner, videoId: video.id, views: video.views, likes: video.likes,
    comments: video.comments, checkedAt: new Date(video.checkedAt)
  }));
  if (data.length) await db.discoverySnapshot.createMany({ data, skipDuplicates: true });
}

export async function discoveryHistory(db, owner, videoId, now = new Date()) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) throw fail(400, 'Invalid YouTube video ID.');
  return db.discoverySnapshot.findMany({
    where: { owner, videoId, checkedAt: { gt: new Date(now.getTime() - RETENTION_DAYS * DAY) } },
    orderBy: { checkedAt: 'desc' }, take: 50,
    select: { views: true, likes: true, comments: true, checkedAt: true }
  });
}

export async function purgeDiscovery(db, now = new Date()) {
  const cutoff = new Date(now.getTime() - RETENTION_DAYS * DAY);
  await db.discoverySnapshot.deleteMany({ where: { checkedAt: { lte: cutoff } } });
  await db.discoveryQuota.deleteMany({ where: { day: { lt: discoveryDay(cutoff) } } });
}

export async function discoveryDiagnostics(db, env = process.env, now = new Date()) {
  const connection = await db.youtubeConnection.findUnique({ where: { id: 'owner' }, select: { scopes: true } });
  const configured = Boolean(env.YOUTUBE_API_KEY?.trim() || connection?.scopes?.split(/\s+/).includes('https://www.googleapis.com/auth/youtube.readonly'));
  const quota = await db.discoveryQuota.findUnique({ where: { day: discoveryDay(now) } });
  const settings = await getDiscoverySettings(db, env);
  return {
    settings,
    providers: [
      { id: 'youtube', name: 'YouTube', enabled: true, configured, status: !configured ? 'not-configured' : quota?.lastStatus || 'not-tested',
        detail: 'Official Data API; raw public statistics only.', checkedAt: quota?.checkedAt ?? null },
      { id: 'instagram', name: 'Instagram', enabled: settings.unofficialEnabled && settings.instagramConfigured, status: settings.instagramConfigured ? 'ready-for-manual-review' : 'not-configured', detail: 'Authenticated session is optional and unofficial. Original-post statistics must be manually verified.' },
      { id: 'tiktok', name: 'TikTok', enabled: settings.apifyEnabled && settings.apifyConfigured, status: settings.apifyConfigured ? 'ready-for-search' : 'not-configured', detail: 'Apify is third-party. Results must be checked against the original post; no paid run is allowed.' }
    ],
    requests: quota?.requests ?? 0, limit: DISCOVERY_LIMIT, retentionDays: RETENTION_DAYS
  };
}

// Legacy daily-production records also contain public discovery metadata.
export function stripExpiredDailyDiscovery(result, now = new Date()) {
  if (!result || !Object.hasOwn(result, 'discovery')) return result;
  const checked = Date.parse(result.discoveredAt);
  if (Number.isFinite(checked) && checked > now.getTime() - RETENTION_DAYS * DAY && checked <= now.getTime()) return result;
  const { discovery, discoveredAt, ...rest } = result;
  return rest;
}

export async function purgeDailyDiscovery(db, now = new Date()) {
  const rows = await db.studioJob.findMany({ where: { kind: 'daily-production' },
    select: { id: true, result: true } });
  for (const row of rows) {
    const clean = stripExpiredDailyDiscovery(row.result, now);
    if (clean !== row.result) {
      await db.studioJob.updateMany({ where: { id: row.id, result: { equals: row.result } }, data: { result: clean } });
    }
  }
}
