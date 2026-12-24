/**
 * E2E: SIMKL through the OFFICIAL SIMKL plugin.
 *
 * The Helper reads a user's token from the official plugin's configuration file, imports the user's SIMKL history
 * when Discovery asks for it, and hides everything the user has already seen there. mock-simkl accepts only the
 * seeded token and records every request, so the specs can tell which calls were made and in which order. Its
 * history contains titles that mock-seerr and mock-trakt also suggest.
 *
 * An import happens once per user, so every spec uses accounts of its own. Only runs when the external plugins
 * (which include the official SIMKL plugin) are staged.
 */
import { test, expect, request as pwRequest, type APIRequestContext } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { apiContext, authHeader, loadAuth, p, runCleanupTask } from '../setup/api-client.ts';
import {
  ensureDiscoveryConfigured,
  readOfficialSimklConfig,
  seedOfficialTraktPlugin,
  withSimklUser,
  writeOfficialSimklConfig,
} from '../setup/discovery-config.ts';
import { removeFixtureRecommendationPlaylists } from '../setup/playlist-fixture.ts';

const MOCK_SIMKL_PUBLIC = process.env.MOCK_SIMKL_PUBLIC_URL ?? 'http://localhost:9200';

const FULL_IMPORT = [
  '/users/settings',
  '/sync/activities',
  '/sync/all-items/shows',
  '/sync/all-items/movies',
  '/sync/all-items/anime',
];

interface Card { TmdbId: number; MediaType: string }
interface SimklStatus { Linked: boolean; State: string; Revision: number }
interface SimklCall { request: string; withToken: boolean; userAgent: string | null; status: number | null }

const auth = loadAuth();
let admin: APIRequestContext;
let seededConfig: string;

test.describe.serial('SIMKL via official plugin', () => {
  test.skip(process.env.JFH_E2E_EXTERNAL_PLUGINS !== '1', 'external plugins (incl. official SIMKL) not staged');

  test.beforeAll(async () => {
    admin = await apiContext(auth);
    seededConfig = readOfficialSimklConfig();
  });

  test.beforeEach(async () => {
    await ensureDiscoveryConfigured(admin, undefined, { simkl: true });
    await callHook('POST', '/reset');
  });

  test.afterAll(async () => {
    try {
      await ensureDiscoveryConfigured(admin);
    } finally {
      await admin.dispose();
    }
  });

  async function callHook<T>(method: 'GET' | 'POST', path: string): Promise<T> {
    const ctx = await pwRequest.newContext();
    try {
      const res = await ctx.fetch(`${MOCK_SIMKL_PUBLIC}${path}`, { method });
      expect(res.ok(), `mock hook ${path}: ${res.status()}`).toBeTruthy();
      return (await res.json()) as T;
    } finally {
      await ctx.dispose();
    }
  }

  async function recordedCalls(): Promise<SimklCall[]> {
    return (await callHook<{ calls: SimklCall[] }>('GET', '/calls')).calls;
  }

  /** The calls made on behalf of a user, in order. */
  async function accountCalls(): Promise<string[]> {
    return (await recordedCalls()).filter((call) => call.withToken).map((call) => call.request);
  }

  /** Runs with a new account that is signed in to SIMKL, and removes both afterwards. */
  async function withSimklAccount(run: (user: APIRequestContext, userId: string) => Promise<void>): Promise<void> {
    const name = `jfh-simkl-${randomUUID().slice(0, 8)}`;
    const password = `Jfh-${randomUUID()}`;
    const created = await admin.post('/Users/New', { data: { Name: name, Password: password } });
    expect(created.ok(), `new SIMKL account: ${created.status()}`).toBeTruthy();
    const { Id: userId } = (await created.json()) as { Id: string };
    const config = readOfficialSimklConfig();
    const anonymous = await pwRequest.newContext({ baseURL: auth.baseUrl });
    let user: APIRequestContext | undefined;
    try {
      const login = await anonymous.post('/Users/AuthenticateByName', {
        headers: { Authorization: authHeader() },
        data: { Username: name, Pw: password },
      });
      expect(login.ok(), `SIMKL account login: ${login.status()}`).toBeTruthy();
      const session = (await login.json()) as { AccessToken: string };
      user = await pwRequest.newContext({
        baseURL: auth.baseUrl,
        extraHTTPHeaders: { Authorization: authHeader(session.AccessToken), Accept: 'application/json' },
      });
      writeOfficialSimklConfig(withSimklUser(config, userId));
      await run(user, userId);
    } finally {
      writeOfficialSimklConfig(config);
      await user?.dispose();
      await anonymous.dispose();
      await removeFixtureRecommendationPlaylists(admin, userId, name);
      expect((await admin.delete(`/Users/${userId}`)).ok(), 'SIMKL account cleanup failed').toBeTruthy();
    }
  }

  /**
   * Makes sure that Jellyfin knows no watched titles for a new account. Jellyfin caches watch data by an internal
   * user number and gives the number of a deleted user to the next new one, so an account can start with what a user
   * of an earlier spec has watched. Saving every title as unwatched replaces those entries.
   */
  async function clearWatchState(user: APIRequestContext, userId: string): Promise<void> {
    const items = await user.get(`/Items?IncludeItemTypes=Movie,Series,Episode,Video&Recursive=true&userId=${userId}`);
    expect(items.ok(), `GET /Items: ${items.status()}`).toBeTruthy();
    for (const { Id } of ((await items.json()) as { Items: Array<{ Id: string }> }).Items) {
      for (const list of ['UserPlayedItems', 'UserFavoriteItems']) {
        const res = await user.delete(`/${list}/${Id}?userId=${userId}`);
        expect(res.ok(), `DELETE /${list}/${Id}: ${res.status()}`).toBeTruthy();
      }
    }

    const profile = await admin.get(p(`Recommendations/WatchProfile/${userId}`));
    expect(profile.ok(), `GET Recommendations/WatchProfile: ${profile.status()}`).toBeTruthy();
    expect(((await profile.json()) as { WatchedItems: unknown[] }).WatchedItems, 'watched titles of a new account').toEqual([]);
  }

  async function requestSync(user: APIRequestContext): Promise<SimklStatus> {
    const res = await user.post(p('Discovery/My/Simkl/Sync'));
    expect(res.status(), 'POST Discovery/My/Simkl/Sync').toBe(202);
    return (await res.json()) as SimklStatus;
  }

  async function readStatus(user: APIRequestContext): Promise<SimklStatus> {
    const res = await user.get(p('Discovery/My/Simkl?statusOnly=true'));
    expect(res.ok(), `GET Discovery/My/Simkl: ${res.status()}`).toBeTruthy();
    return (await res.json()) as SimklStatus;
  }

  /** Asks for the import, as Discovery does when it is opened, and waits until it is finished. */
  async function importHistory(user: APIRequestContext): Promise<SimklStatus> {
    expect(await requestSync(user)).toMatchObject({ Linked: true, State: 'importing' });
    await expect.poll(async () => (await readStatus(user)).State, { timeout: 60_000 }).toBe('ready');
    return readStatus(user);
  }

  /** The titles of a Discovery list as sorted "type:tmdbId" keys. */
  async function titles(user: APIRequestContext, path: string): Promise<string[]> {
    const res = await user.get(p(path));
    expect(res.ok(), `GET ${path}: ${res.status()}`).toBeTruthy();
    const text = await res.text();
    const body = (text ? JSON.parse(text) : null) as { Result?: { Recommendations?: Card[] } | null; Recommendations?: Card[] } | null;
    const cards = (body?.Result ?? body)?.Recommendations ?? [];
    return cards.map((card) => `${card.MediaType}:${card.TmdbId}`).sort();
  }

  /** Lists are built in the background, so an early answer can be empty. */
  async function expectTitles(user: APIRequestContext, path: string, expected: string[]): Promise<void> {
    await expect.poll(() => titles(user, path), { message: path, timeout: 60_000 }).toEqual([...expected].sort());
  }

  test('admin status endpoint reports the official plugin present', async () => {
    const res = await admin.get(p('Simkl/OfficialPluginStatus'));
    expect(res.ok(), `GET Simkl/OfficialPluginStatus: ${res.status()}`).toBeTruthy();
    expect(((await res.json()) as { Present?: boolean }).Present).toBe(true);
  });

  test('the first sync imports the whole history', async () => {
    await withSimklAccount(async (user) => {
      const status = await importHistory(user);
      expect(status.Linked).toBe(true);
      expect(status.Revision).toBeGreaterThan(0);

      expect(await accountCalls()).toEqual(FULL_IMPORT);
      const calls = await recordedCalls();
      expect(calls.filter((call) => call.status !== 200)).toEqual([]);
      expect(calls.filter((call) => !/^jellyfin-helper\/\d/.test(call.userAgent ?? ''))).toEqual([]);
    });
  });

  test('a second sync within 30 minutes makes no call', async () => {
    await withSimklAccount(async (first) => {
      await importHistory(first);
      await withSimklAccount(async (second) => {
        await callHook('POST', '/reset');
        await requestSync(first);

        // Syncs run in the background. Once the second user's complete import is over, a call for the first user,
        // who asked earlier, would have been recorded too.
        await importHistory(second);
        expect(await accountCalls()).toEqual(FULL_IMPORT);
      });
    });
  });

  test('a later sync asks for the activities first and then only for what changed', async () => {
    await withSimklAccount(async (user, userId) => {
      const { Revision } = await importHistory(user);
      await expectTitles(user, 'Discovery/My/Simkl', ['movie:96001', 'movie:96011', 'tv:96002', 'tv:96003']);

      // A renewed token is checked at once instead of after 30 minutes.
      await callHook('POST', '/reset');
      await callHook('POST', '/change');
      writeOfficialSimklConfig(withSimklUser(readOfficialSimklConfig(), userId, 'simkl_at_renewed'));
      await requestSync(user);
      await expect.poll(async () => (await readStatus(user)).Revision, { timeout: 60_000 }).toBeGreaterThan(Revision);

      expect(await accountCalls()).toEqual([
        '/users/settings',
        '/sync/activities',
        '/sync/all-items?date_from=2026-01-01T10:00:00Z',
      ]);
      await expectTitles(user, 'Discovery/My/Simkl', ['movie:96011', 'tv:96002', 'tv:96003']);
    });
  });

  test('watched titles disappear from the For you, Trakt and SIMKL lists', async () => {
    test.setTimeout(300_000);
    await withSimklAccount(async (user, userId) => {
      try {
        await clearWatchState(user, userId);
        await seedOfficialTraktPlugin(admin, userId);

        // With SIMKL off, all of them are suggested.
        await ensureDiscoveryConfigured(admin);
        expect((await runCleanupTask(admin)).LastExecutionResult?.Status).toBe('Completed');
        await expectTitles(user, 'Discovery/My', ['movie:97501', 'tv:97502']);
        await expectTitles(user, 'Discovery/My/Trakt', ['movie:11', 'tv:22']);
        await expectTitles(user, 'Discovery/My/Trakt/Trending', ['movie:33', 'tv:44']);

        await ensureDiscoveryConfigured(admin, undefined, { simkl: true });
        await importHistory(user);
        // One title has to stay in each list: an empty answer could also mean that the list is missing.
        await expectTitles(user, 'Discovery/My', ['tv:97502']);
        await expectTitles(user, 'Discovery/My/Trakt', ['tv:22']);
        await expectTitles(user, 'Discovery/My/Trakt/Trending', ['tv:44']);

        // Not in the lists: a dropped title (96012), a watched one that SIMKL's history has without a TMDb id
        // (96022), and titles that have none at all. A planned title (96011) stays.
        await expectTitles(user, 'Discovery/My/Simkl', ['movie:96001', 'movie:96011', 'tv:96002', 'tv:96003']);
        await expectTitles(user, 'Discovery/My/Simkl/Trending', ['movie:96021', 'tv:96023', 'tv:96024']);

        // The watched title also stays hidden after another run of the task. This does not show that the task itself
        // leaves it out, because every read filters the list again.
        expect((await runCleanupTask(admin)).LastExecutionResult?.Status).toBe('Completed');
        await expectTitles(user, 'Discovery/My', ['tv:97502']);

        // The task has also refreshed the public trending files, which must never see a token.
        const trending = (await recordedCalls()).filter((call) => call.request.startsWith('/discover/'));
        expect(trending.length).toBeGreaterThan(0);
        expect(trending.filter((call) => call.withToken)).toEqual([]);
      } finally {
        await seedOfficialTraktPlugin(admin, auth.normalUser?.userId ?? userId);
      }
    });
  });

  test('Trakt still works with SIMKL off', async () => {
    await withSimklAccount(async (user, userId) => {
      try {
        await seedOfficialTraktPlugin(admin, userId);
        await ensureDiscoveryConfigured(admin);

        expect((await user.get(p('Discovery/My/Simkl'))).status()).toBe(403);
        expect((await user.get(p('Discovery/My/Simkl/Trending'))).status()).toBe(403);
        expect((await user.post(p('Discovery/My/Simkl/Sync'))).status()).toBe(403);
        await expectTitles(user, 'Discovery/My/Trakt', ['movie:11', 'tv:22']);
        await expectTitles(user, 'Discovery/My/Trakt/Trending', ['movie:33', 'tv:44']);
        expect(await recordedCalls()).toEqual([]);
      } finally {
        await seedOfficialTraktPlugin(admin, auth.normalUser?.userId ?? userId);
      }
    });
  });

  test('the seeded configuration is left as it was', () => {
    expect(readOfficialSimklConfig()).toBe(seededConfig);
  });
});
