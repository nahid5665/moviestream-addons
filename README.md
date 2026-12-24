# moviestream-addons

`.js` addon for the MovieStream APK (MovieBox / OneRoom source).

**Final link (paste in APK Settings → Addons):**

```
https://cdn.jsdelivr.net/gh/nahid5665/moviestream-addons@main/addons/moviestream.js
```

Vercel mirror: `https://moviestream-addons.vercel.app/addons/moviestream.js`

No video links are stored here. The addon fetches fresh signed
`.m3u8` / `.mpd` / `.mp4` URLs (with `signCookie`) at play time.
New videos appear automatically — only API/secret changes need a push.
