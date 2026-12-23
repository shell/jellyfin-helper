/**
 * Mock SIMKL server for E2E tests. Implements the subset the plugin uses: the account API (Bearer required),
 * title details, and the public trending files, which the real service keeps on a separate CDN host. Every title
 * and id is made up. The unauthenticated hooks /calls, /change and /reset are for the specs. Loopback-only, like
 * the other mocks.
 *
 * SIMKL asks every client to identify itself, so a request without client_id, app-name, app-version or a
 * User-Agent is a 400 on every real path: a missing one fails the suite instead of passing silently.
 */
import http from 'node:http';

const PORT = Number(process.env.PORT ?? 9200);

// Keep in sync with the seeded token (test/e2e/setup/discovery-config.ts). The second token stands for the same
// account after the official plugin has renewed its login.
const VALID_TOKENS = new Set([process.env.SIMKL_EXPECTED_TOKEN ?? 'simkl_at_seeded', 'simkl_at_renewed']);

const IDENTITY_PARAMETERS = ['client_id', 'app-name', 'app-version'];
const IMPORTED_AT = '2026-01-01T10:00:00Z';
const CHANGED_AT = '2026-02-01T10:00:00Z';

function title(simkl, name, tmdb, extra = {}) {
  const slug = name.toLowerCase().replaceAll(' ', '-');
  return { title: name, year: 2024, ids: { simkl, slug, ...(tmdb ? { tmdb: String(tmdb) } : {}), ...extra } };
}

function row(status, rating, media, extra = {}) {
  return { status, user_rating: rating, last_watched_at: IMPORTED_AT, changedAt: IMPORTED_AT, media, ...extra };
}

// Some titles are also in the lists of mock-seerr (97501) and mock-trakt (11, 33), so the specs can see them
// disappear. Low ratings keep a title from being a source of suggestions.
function seedLibrary() {
  return {
    movies: [
      row('completed', 9, title(5101, 'Mock Liked Movie', 95001)),
      row('completed', 5, title(5102, 'Cold Start Movie', 97501)),
      row('completed', 4, title(5103, 'Rec Movie A', 11)),
      row('completed', 4, title(5104, 'Trend Movie A', 33)),
      row('dropped', null, title(5105, 'Mock Dropped Movie', 96012)),
      row('plantowatch', null, title(5106, 'Mock Planned Movie', 96011)),
      // No TMDb id: the plugin has to look it up.
      row('completed', 4, title(5107, 'Mock Unmatched Movie', null)),
    ],
    shows: [
      row('watching', 8, title(5201, 'Mock Liked Show', 95002)),
    ],
    anime: [
      row('completed', 8, title(5301, 'Mock Liked Anime', 95003), { anime_type: 'tv' }),
    ],
  };
}

const details = {
  '/movies/5101': {
    ...title(5101, 'Mock Liked Movie', 95001),
    users_recommendations: [
      { ...title(6001, 'Mock Suggested Movie', 96001), type: 'movie' },
      { ...title(5105, 'Mock Dropped Movie', 96012), type: 'movie' },
      { ...title(5106, 'Mock Planned Movie', 96011), type: 'movie' },
    ],
  },
  '/movies/5107': { ...title(5107, 'Mock Unmatched Movie', 96022), users_recommendations: [] },
  '/tv/5201': {
    ...title(5201, 'Mock Liked Show', 95002),
    users_recommendations: [{ ...title(6002, 'Mock Suggested Show', 96002), type: 'tv' }],
  },
  '/anime/5301': {
    ...title(5301, 'Mock Liked Anime', 95003),
    anime_type: 'tv',
    users_recommendations: [
      { ...title(6003, 'Mock Suggested Anime', 96003), type: 'anime', anime_type: 'tv' },
      { ...title(6004, 'Mock Anime NoTmdb', null), type: 'anime', anime_type: 'tv' },
    ],
  },
};

function trendingRow(simkl, name, tmdb, extra = {}) {
  const { ids } = title(simkl, name, tmdb);
  const { simkl: simklId, ...otherIds } = ids;
  return {
    title: name, ids: { simkl_id: simklId, ...otherIds }, release_date: '01/15/2026', overview: 'Made up.',
    genres: ['Drama'], ratings: { simkl: { rating: 7.9 } }, ...extra,
  };
}

const trending = {
  movies: [
    trendingRow(5102, 'Cold Start Movie', 97501),
    trendingRow(5107, 'Mock Unmatched Movie', 96022),
    trendingRow(6101, 'Mock Trending Movie', 96021),
    trendingRow(6102, 'Mock Trending NoTmdb', null),
  ],
  tv: [trendingRow(6103, 'Mock Trending Show', 96023)],
  anime: [trendingRow(6104, 'Mock Trending Anime', 96024, { anime_type: 'tv' })],
};

let library;
let updatedAt;
let calls;

function reset() {
  library = seedLibrary();
  updatedAt = IMPORTED_AT;
  calls = [];
}

/** The user finishes one of the suggested movies. */
function change() {
  library.movies.push({ ...row('completed', 4, title(6001, 'Mock Suggested Movie', 96001)), changedAt: CHANGED_AT });
  updatedAt = CHANGED_AT;
}

function activities() {
  const at = { all: IMPORTED_AT, rated_at: IMPORTED_AT, plantowatch: IMPORTED_AT, completed: IMPORTED_AT, dropped: IMPORTED_AT, removed_from_list: null };
  return {
    all: updatedAt,
    settings: { all: IMPORTED_AT },
    tv_shows: { ...at, playback: null, watching: IMPORTED_AT, hold: null },
    anime: { ...at, playback: null, watching: null, hold: null },
    movies: { ...at, all: updatedAt, completed: updatedAt },
    custom_lists: { lists: { all: null } },
  };
}

/** The library in SIMKL's shape. A type without titles is left out, as SIMKL does. */
function libraryOf(types, keep, toRow = fullRow) {
  const entries = types.map((type) => [type, library[type].filter(keep).map((item) => toRow(type, item))]);
  return Object.fromEntries(entries.filter(([, rows]) => rows.length > 0));
}

function fullRow(type, { media, changedAt: _changedAt, ...item }) {
  return { ...item, [type === 'movies' ? 'movie' : 'show']: media };
}

function idsRow(type, { media }) {
  return { [type === 'movies' ? 'movie' : 'show']: { ids: { simkl: media.ids.simkl, slug: media.ids.slug } } };
}

function sendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers });
  res.end(payload);
}

const ALL_TYPES = ['movies', 'shows', 'anime'];
const changedSince = (from) => (item) => Date.parse(item.changedAt) > Date.parse(from);

// Account paths (Bearer required).
const accountRoutes = [
  [/^\/users\/settings$/, () => ({ user: { name: 'mock-user' }, account: { id: 4242, type: 'free' } })],
  [/^\/sync\/activities$/, activities],
  [/^\/sync\/all-items\/(movies|shows|anime)(?:\/([a-z]+))?$/, ([, type, status]) =>
    libraryOf([type], (item) => !status || item.status === status)],
  // SIMKL forbids reading the whole library without a filter, so that is a 400 here.
  [/^\/sync\/all-items$/, (_match, query) => {
    if (query.get('date_from')) return libraryOf(ALL_TYPES, changedSince(query.get('date_from')));
    return query.get('extended') === 'simkl_ids_only' ? libraryOf(ALL_TYPES, () => true, idsRow) : null;
  }],
  [/^\/sync\/ratings$/, (_match, query) => (query.get('date_from')
    ? libraryOf(ALL_TYPES, (item) => item.user_rating !== null && changedSince(query.get('date_from'))(item))
    : null)],
];

function answerAccount(req, res, url) {
  for (const [pattern, handler] of accountRoutes) {
    const match = pattern.exec(url.pathname);
    if (!match) continue;
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer ') || !VALID_TOKENS.has(auth.slice('Bearer '.length))) {
      sendJson(res, 401, { error: 'user_token_failed' });
      return true;
    }
    const body = handler(match, url.searchParams);
    if (body) sendJson(res, 200, body);
    else sendJson(res, 400, { error: 'date_from_required' });
    return true;
  }
  return false;
}

function answerTrending(req, res, url) {
  const match = /^\/discover\/trending\/(movies|tv|anime)\/week_100\.json$/.exec(url.pathname);
  if (!match) return false;
  const etag = `"${match[1]}-1"`;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag });
    res.end();
  } else {
    sendJson(res, 200, trending[match[1]], { ETag: etag });
  }
  return true;
}

function missingIdentity(req, url) {
  const missing = IDENTITY_PARAMETERS.filter((name) => !url.searchParams.get(name)?.trim());
  if (!req.headers['user-agent']?.trim()) missing.push('user-agent');
  return missing;
}

const hooks = {
  'GET /health': () => ({ ok: true }),
  // Every request on a real path since the last reset, oldest first. Tokens are never recorded.
  'GET /calls': () => ({ calls }),
  'POST /change': () => {
    change();
    return { ok: true };
  },
  'POST /reset': () => {
    reset();
    return { ok: true };
  },
};

function record(req, res, url) {
  const query = new URLSearchParams(url.searchParams);
  for (const name of IDENTITY_PARAMETERS) query.delete(name);
  const call = {
    request: url.pathname + (query.size > 0 ? `?${decodeURIComponent(query)}` : ''),
    withToken: req.headers.authorization !== undefined,
    userAgent: req.headers['user-agent'] ?? null,
    status: null,
  };
  calls.push(call);
  res.on('finish', () => { call.status = res.statusCode; });
}

reset();

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  req.resume();

  const hook = hooks[`${req.method} ${url.pathname}`];
  if (hook) {
    sendJson(res, 200, hook());
    return;
  }

  record(req, res, url);
  const missing = missingIdentity(req, url);
  if (missing.length > 0) {
    sendJson(res, 400, { error: 'client_id_failed', missing });
    return;
  }

  // The plugin only ever reads.
  if (req.method === 'GET') {
    if (answerAccount(req, res, url) || answerTrending(req, res, url)) return;
    const detail = details[url.pathname];
    if (detail) {
      sendJson(res, 200, detail);
      return;
    }
  }

  sendJson(res, 404, { error: 'not_found', path: url.pathname });
});

server.listen(PORT, () => {
  process.stdout.write(`mock-simkl listening on ${PORT}\n`);
});
