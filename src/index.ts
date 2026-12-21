import Bun from 'bun';
import { chunk, groupBy, sortBy } from 'remeda';
import { discord, igdb } from '@/api';
import blacklists from '@/blacklists.json' with { type: 'json' };

const exact = new Set(blacklists.exact);
const prefix = new RegExp(`^(${blacklists.prefix.join('|')})`);
const pattern = new RegExp(blacklists.pattern.join('|'));

interface GameRecord {
    name: string;
    steamAppId: number | null;
    steamAppIds: number[];
    executables: Set<string>;
    igdbId: number | null;
    discordId: string;
    iconHash: string | null;
}

interface IgdbGame {
    id: number;
    name: string;
    slug?: string;
    alternative_names?: { name: string; comment?: string }[];
    version_parent?: {
        id: number;
        name: string;
        alternative_names?: { name: string; comment?: string }[];
    };
    external_games?: { uid?: string; external_game_source?: number }[];
}

const normalize = (name: string): string =>
    name
        .normalize('NFKD')
        .replace(/\p{M}/gu, '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, '_')
        .replace(/^_+|_+$/g, '');

const slugify = (name: string): string =>
    name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');

const apps = await discord.get('applications/detectable').json<
    {
        id: string;
        name: string;
        icon_hash?: string | null;
        executables: { name: string; os: string; is_launcher: boolean }[];
        third_party_skus: { id: string; distributor: string }[];
    }[]
>();

const records: GameRecord[] = apps.flatMap((app) => {
    const executables = app.executables
        .filter((entry) => !entry.is_launcher && (entry.os === 'win32' || entry.os === 'linux'))
        .map((entry) => entry.name.replace(/^.*\//, '').replace(/^>+|\.exe$/g, ''))
        .filter(
            (executable) =>
                !executable.endsWith('.app') &&
                !exact.has(executable) &&
                !prefix.test(executable) &&
                !pattern.test(executable),
        );

    const steamAppIds = app.third_party_skus
        .filter((sku) => sku.distributor === 'steam')
        .map((sku) => Number(sku.id))
        .filter(Number.isInteger);

    return executables.length > 0
        ? [
              {
                  name: app.name,
                  steamAppId: steamAppIds.length > 0 ? Math.min(...steamAppIds) : null,
                  steamAppIds,
                  executables: new Set(executables),
                  igdbId: null,
                  discordId: app.id,
                  iconHash: app.icon_hash ?? null,
              },
          ]
        : [];
});

const bySteam = new Map<number, GameRecord>(
    records.flatMap((record) => record.steamAppIds.map((steamAppId) => [steamAppId, record] as const)),
);
for (const steamIds of chunk([...bySteam.keys()], 500)) {
    const external = await igdb
        .post('external_games', {
            body: `fields uid,game.id,game.name,game.alternative_names.name,game.alternative_names.comment,game.version_parent.id,game.version_parent.name,game.version_parent.alternative_names.name,game.version_parent.alternative_names.comment; where external_game_source = 1 & uid = (${steamIds.join(', ')}); limit 500;`,
        })
        .json<{ uid?: string; game?: IgdbGame }[]>();

    for (const { uid, game } of external) {
        if (!game) continue;

        const record = bySteam.get(Number(uid));
        if (!record || record.igdbId != null) continue;

        const target = game.version_parent ?? game;
        record.steamAppId = Number(uid);
        record.igdbId = target.id;
        record.name =
            target.alternative_names?.find((alternative) => alternative.comment === 'Stylized title')?.name ??
            target.name;
    }
}

const unmatched = records.filter((record) => record.igdbId == null);
const bySlug = groupBy(unmatched, (record) => slugify(record.name));
for (const slugs of chunk(Object.keys(bySlug).filter(Boolean), 50)) {
    const escaped = slugs.map((slug) => `"${slug}"`).join(', ');
    const games = await igdb
        .post('games', {
            body: `fields id,name,slug,alternative_names.name,alternative_names.comment,external_games.uid,external_games.external_game_source; where slug = (${escaped}) & platforms = (6, 3) & version_parent = null; limit 500;`,
        })
        .json<IgdbGame[]>();

    for (const game of games) {
        const slug = game.slug ?? slugify(game.name);
        if (!slug) continue;
        for (const record of bySlug[slug] ?? []) {
            if (record.igdbId != null) continue;
            record.igdbId = game.id;
            record.name =
                game.alternative_names?.find((alternative) => alternative.comment === 'Stylized title')?.name ??
                game.name;
            const steamId = Number(
                game.external_games?.find((externalGame) => externalGame.external_game_source === 1)?.uid,
            );
            if (Number.isInteger(steamId)) record.steamAppId = steamId;
        }
    }
}

const merge = (list: GameRecord[], keyOf: (record: GameRecord) => string | null): GameRecord[] => {
    const index = new Map<string, GameRecord>();
    const result: GameRecord[] = [];

    for (const record of list) {
        const key = keyOf(record);
        const existing = key != null ? index.get(key) : undefined;

        if (existing) {
            existing.executables = new Set([...existing.executables, ...record.executables]);
            if (existing.igdbId == null) existing.igdbId = record.igdbId;
            if (existing.steamAppId == null) existing.steamAppId = record.steamAppId;
            if (existing.iconHash == null) existing.iconHash = record.iconHash;
        } else {
            if (key != null) index.set(key, record);
            result.push(record);
        }
    }

    return result;
};

const deduped = merge(
    merge(
        merge(records, (record) => (record.igdbId != null ? `igdb:${record.igdbId}` : null)),
        (record) => (record.steamAppId != null ? `steam:${record.steamAppId}` : null),
    ),
    (record) => `name:${normalize(record.name)}`,
);

const byExecutable = groupBy(
    deduped.flatMap((record) => [...record.executables].map((executable) => ({ executable, record }))),
    ({ executable }) => executable,
);

for (const [executable, claims] of Object.entries(byExecutable)) {
    if (claims.length < 2) continue;

    const [preferred] = sortBy(
        claims,
        ({ record }) => record.steamAppId == null,
        ({ record }) => normalize(executable).replaceAll('_', '') !== normalize(record.name).replaceAll('_', ''),
        ({ record }) => record.name.toLowerCase(),
    );

    for (const { record } of claims) {
        if (record !== preferred?.record) record.executables.delete(executable);
    }
}

const rows = sortBy(
    deduped
        .filter((record) => record.executables.size > 0)
        .map((record) => ({
            i: record.igdbId,
            n: record.name,
            s: record.steamAppId,
            d: record.discordId,
            h: record.iconHash,
            e: [...record.executables].sort(),
        })),
    (row) => row.n.toLowerCase(),
);

await Bun.write(`${import.meta.dir}/../dist/games.json`, JSON.stringify(rows));

console.log(`${rows.length} games saved`);
