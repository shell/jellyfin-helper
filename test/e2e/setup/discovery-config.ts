/**
 * Shared Discovery configuration for the e2e suite.
 *
 * global-setup applies this once at startup, but the `api` project (which runs
 * before `ui`) PUTs /Configuration in many specs and leaves DiscoveryUserAccessEnabled
 * false + SeerrUrl empty by the time the `ui` project runs. The ui-setup project
 * re-applies this so discovery-sidebar.js gets a 200 from /Discovery/My instead of
 * a benign-but-noisy 403, and the built-in Discovery tab actually registers.
 */
import type { APIRequestContext } from '@playwright/test';
import { containerWriteFile, readContainerFile } from './fs-assert.ts';

export const OFFICIAL_TRAKT_GUID = '4fe3201e-d6ae-4f2e-8917-e12bda571281';

// The token the official-plugin spec expects the Helper to read from Trakt.xml and forward to mock-trakt. Resolves
// from the SAME env var + default as mock-trakt's TRAKT_EXPECTED_BEARER (test/e2e/mocks/trakt-server.js), so an
// override stays in sync on both sides instead of the mock 401ing a seed it never agreed on.
export const SEEDED_OFFICIAL_TRAKT_TOKEN = process.env.TRAKT_EXPECTED_BEARER ?? 'seeded-official-token';

export const OFFICIAL_SIMKL_GUID = '07caef58-a94b-4211-a62c-f9774e04ebdb';

// The token mock-simkl accepts (test/e2e/mocks/simkl-server.js), from the same env var + default on both sides.
export const SEEDED_OFFICIAL_SIMKL_TOKEN = process.env.SIMKL_EXPECTED_TOKEN ?? 'simkl_at_seeded';

// Where Jellyfin keeps the official SIMKL plugin's configuration: <AssemblyName>.xml, the file the Helper reads.
const OFFICIAL_SIMKL_CONFIG = '/config/plugins/configurations/Jellyfin.Plugin.Simkl.xml';

// Internal compose address of the mock Seerr; the toggle only sticks with
// Recommendations active + Seerr configured.
const INTERNAL_MOCK_SEERR_URL = 'http://mock-seerr:5055'; // NOSONAR - internal test mock, no TLS

/**
 * Enable the Discovery user-access toggle so the plugin registers its built-in
 * Home tab and sidebar entry. Runs unconditionally: the tab is part of the
 * plugin now, so no external tab plugin has to be staged first. Throws on a
 * non-ok response so a broken setup is visible rather than surfacing later as a
 * confusing 403. SIMKL is switched off unless asked for, as on a new installation: a spec that needs it
 * enables it and calls this again when it is done.
 */
export async function ensureDiscoveryConfigured(
  admin: APIRequestContext,
  log: (msg: string) => void = () => {},
  { simkl = false }: { simkl?: boolean } = {},
): Promise<void> {
  await putDiscoveryConfig(admin, log, true, simkl);
}

/**
 * Turn the user-access toggle OFF while keeping the rest of the Discovery config intact.
 *
 * PUT /Configuration binds the whole request and resets every omitted non-nullable field to its default, so a
 * partial body would wipe the Seerr/Arr/cleanup settings later specs rely on. Reading GET /Configuration first is
 * not an option either: it returns masked API keys, and writing the mask back would destroy the real key. So this
 * sends the same known-good payload as `ensureDiscoveryConfigured`, only with the toggle off.
 */
export async function disableDiscoveryUserAccess(
  admin: APIRequestContext,
  log: (msg: string) => void = () => {},
): Promise<void> {
  await putDiscoveryConfig(admin, log, false, false);
}

async function putDiscoveryConfig(
  admin: APIRequestContext,
  log: (msg: string) => void,
  userAccessEnabled: boolean,
  simklEnabled: boolean,
): Promise<void> {
  const res = await admin.put('/JellyfinHelper/Configuration', {
    headers: { 'Content-Type': 'application/json' },
    data: {
      RecommendationsTaskMode: 'Activate',
      SeerrUrl: INTERNAL_MOCK_SEERR_URL,
      SeerrApiKey: 'seerr-key',
      DiscoveryUserAccessEnabled: userAccessEnabled,
      TraktSourcingEnabled: true,
      SimklSourcingEnabled: simklEnabled,
      ExcludedLibraries: '',
    },
  });
  log(`set discovery access=${userAccessEnabled} simkl=${simklEnabled} -> ${res.status()}`);
  if (!res.ok()) {
    throw new Error(`Discovery access setup failed: ${res.status()} ${(await res.text()).slice(0, 300)}`);
  }
}

/**
 * Seed the OFFICIAL Trakt plugin's configuration with a linked user holding a known, unexpired access token, so
 * the Helper's "source Trakt through the official plugin" mode has something real to read. POSTing to the
 * official plugin's /Configuration endpoint makes Jellyfin persist it to configurations/Trakt.xml - exactly the
 * file OfficialTraktPluginReader reads in-process. No-op unless the official Trakt plugin was staged. Throws on a
 * non-ok response so a broken seed is visible immediately.
 */
export async function seedOfficialTraktPlugin(
  admin: APIRequestContext,
  jellyfinUserId: string,
  log: (msg: string) => void = () => {},
): Promise<void> {
  if (process.env.JFH_E2E_EXTERNAL_PLUGINS !== '1') {
    return;
  }

  // Far-future expiry so the reader never treats it as expired regardless of the server's clock/timezone. Written
  // WITHOUT an offset on purpose: the real official plugin stores DateTime.Now (local, Unspecified kind), and the
  // reader interprets an offset-less value as local time to match - adding a 'Z' would misrepresent the format.
  const res = await admin.post(`/Plugins/${OFFICIAL_TRAKT_GUID}/Configuration`, {
    headers: { 'Content-Type': 'application/json' },
    data: {
      TraktUsers: [
        {
          LinkedMbUserId: jellyfinUserId,
          AccessToken: SEEDED_OFFICIAL_TRAKT_TOKEN,
          RefreshToken: 'seeded-official-refresh',
          AccessTokenExpiration: '2099-01-01T00:00:00',
        },
      ],
    },
  });
  log(`seed official Trakt plugin config -> ${res.status()}`);
  if (!res.ok()) {
    throw new Error(`Official Trakt plugin seed failed: ${res.status()} ${(await res.text()).slice(0, 300)}`);
  }
}

/**
 * Seed the OFFICIAL SIMKL plugin's configuration with a signed-in user. Unlike the Trakt plugin, this one ignores
 * tokens posted to its /Configuration endpoint: only its own sign-in may set them. So the user is posted first,
 * which makes Jellyfin write the file itself and proves its name and layout, and the token is then put into that
 * file. The running plugin keeps an empty token, so it never contacts the real SIMKL. No-op unless the external
 * plugins were staged. Throws when the file is not where, or not what, the Helper expects.
 */
export async function seedOfficialSimklPlugin(
  admin: APIRequestContext,
  jellyfinUserId: string,
  log: (msg: string) => void = () => {},
): Promise<void> {
  if (process.env.JFH_E2E_EXTERNAL_PLUGINS !== '1') {
    return;
  }

  const res = await admin.post(`/Plugins/${OFFICIAL_SIMKL_GUID}/Configuration`, {
    headers: { 'Content-Type': 'application/json' },
    data: {
      UserConfigs: [
        { Id: jellyfinUserId, ScrobbleMovies: false, ScrobbleShows: false, SyncWatchedMarks: false, AutoImport: false },
      ],
    },
  });
  log(`seed official SIMKL plugin config -> ${res.status()}`);
  if (!res.ok()) {
    throw new Error(`Official SIMKL plugin seed failed: ${res.status()} ${(await res.text()).slice(0, 300)}`);
  }

  writeOfficialSimklConfig(withSimklUser(readOfficialSimklConfig(), jellyfinUserId));
}

/** The official SIMKL plugin's configuration file, to be put back with `writeOfficialSimklConfig`. */
export function readOfficialSimklConfig(): string {
  return readContainerFile(OFFICIAL_SIMKL_CONFIG);
}

export function writeOfficialSimklConfig(xml: string): void {
  containerWriteFile(OFFICIAL_SIMKL_CONFIG, xml);
  if (readOfficialSimklConfig() !== xml) {
    throw new Error('The official SIMKL plugin configuration could not be written');
  }
}

/** Adds a signed-in user, or replaces the token of a user added before, on top of the seeded configuration. */
export function withSimklUser(xml: string, jellyfinUserId: string, token: string = SEEDED_OFFICIAL_SIMKL_TOKEN): string {
  const rows = simklUserRows(xml);
  const existing = rows.find((row) => row.includes(`<Id>${dashedId(jellyfinUserId)}</Id>`));
  return existing
    ? xml.replace(existing, () => signIn(existing, jellyfinUserId, token))
    : xml.replace('</UserConfigs>', () => `${signIn(rows[0], jellyfinUserId, token)}</UserConfigs>`);
}

function simklUserRows(xml: string): string[] {
  const rows = xml.match(/<UserConfig>[\s\S]*?<\/UserConfig>/g);
  if (!rows) {
    throw new Error('The official SIMKL plugin configuration has no user, or its layout has changed');
  }
  return rows;
}

function signIn(row: string, jellyfinUserId: string, token: string): string {
  const fields = { Id: dashedId(jellyfinUserId), UserToken: token, TokenExpiresAt: '2099-01-01T00:00:00Z' };
  return Object.entries(fields).reduce((xml, [name, value]) => {
    const element = new RegExp(`<${name}\\s*/>|<${name}>[^<]*</${name}>`);
    if (!element.test(xml)) {
      throw new Error(`The official SIMKL plugin configuration has no ${name} field`);
    }
    return xml.replace(element, () => `<${name}>${value}</${name}>`);
  }, row);
}

/** The API returns user ids without dashes; the XML serializer writes them with dashes. */
function dashedId(id: string): string {
  return id.replaceAll('-', '').toLowerCase().replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}
