# moviestream-addons

`.js` addons for MovieStream / StreamBD-style players.

## CineFreak (movies + TV)

**Addon link (paste in the player's Addons setting):**

```
https://cdn.jsdelivr.net/gh/nahid5665/moviestream-addons@main/addons/cinefreak.js
```

Mirror (same file, no CDN cache):

```
https://moviestream-addons.vercel.app/addons/cinefreak.js
```

The addon takes the usual `(type, tmdbId, season, episode)` arguments and
returns direct `.mkv` URLs at 1080p / 720p / 480p when CineFreak has them.

How it works:

1. TMDB gives the title, year and season year.
2. CineFreak's `search-api.php` finds the matching post. TV results are matched
   on the requested season and the post's `dataset` must actually contain that
   season/episode.
3. The post's `PLAY_API` key and episode source (`m` or `e0_0`) are sent to the
   Vercel relay (`/api/cf*`).
4. The relay obtains the short-lived `vidzer.me/w/...` player ticket, resolves
   and decrypts its source list, and returns the direct media URLs. The
   visitor cookie is kept for up to 3 hours and echoed between the addon and
   the relay so only the first request needs the limited fallback quota.
5. The addon returns the URLs with the headers the media worker requires.

The relay functions do **not** proxy video. Video bytes go directly from the
media worker to the player.

Notes:

- CineFreak's no-Turnstile fallback is limited per egress IP. The relay has
  regional entry points (`cf`, `cf-usw`, `cf-eu`, `cf-sg`, `cf-au`, `cf-in`,
  `cf-jp`, `cf-br`) and the addon tries them until one returns a session.
- Posts that still use the older download/`cinecloud.top` template (no
  `PLAY_API` player) are not supported by this addon and return no source.
- A TV entry marked by CineFreak as a pack such as `Episodes 01-07` is a single
  stream from the site, so selecting any episode in that pack plays the same
  pack file, exactly like the site's own player.

Relay code: `lib/cf-core.js`; endpoints: `api/cf*.js`; addon:
`addons/cinefreak.js`.

## MovieStream (MovieBox / OneRoom)

```
https://moviestream-addons.vercel.app/addons/moviestream-v3.js
https://cdn.jsdelivr.net/gh/nahid5665/moviestream-addons@main/addons/moviestream-v3.js
```

`config.json` and `check-hosts.js` are for that addon. `api/play.js` is its
MovieBox H5 fallback.
