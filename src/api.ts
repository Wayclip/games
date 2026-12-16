import Bun from 'bun';
import ky from 'ky';

const { access_token } = await ky
    .post('https://id.twitch.tv/oauth2/token', {
        body: new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: Bun.env.TWITCH_CLIENT_ID as string,
            client_secret: Bun.env.TWITCH_CLIENT_SECRET as string,
        }),
    })
    .json<{ access_token?: string }>();

export const igdb = ky.create({
    baseUrl: 'https://api.igdb.com/v4/',
    headers: {
        'User-Agent': 'wayclip-games (+https://github.com/Wayclip/games; ops@wayclip.com)',
        'Client-ID': Bun.env.TWITCH_CLIENT_ID,
        Authorization: `Bearer ${access_token}`,
    },
    hooks: { beforeRequest: [() => Bun.sleep(250)] },
});

export const discord = ky.create({
    baseUrl: 'https://discord.com/api/v10/',
    headers: {
        'User-Agent': 'wayclip-games (+https://github.com/Wayclip/games; ops@wayclip.com)',
    },
});
