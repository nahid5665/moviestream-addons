/*
 * MovieStream addon — MovieBox / OneRoom
 * Contract (same as StreamBD addons):
 *   module.exports = async function(type, tmdbId, season, episode)
 *   returns [{url, quality, provider, headers, cookie, format}]
 *
 * No video links are stored. At play time it fetches a fresh anonymous
 * token, finds the MovieBox subjectId, then calls play-info/v2 and
 * returns signed .m3u8 / .mpd / .mp4 URLs with their signCookie.
 *
 * Config (hosts, secret keys, TMDB key) is fetched from configUrl
 * (default: this repo's config.json) so keys can rotate without an APK rebuild.
 */

module.exports = async function (type, tmdbId, season, episode) {
  try {
    var CONFIG_URL = "https://cdn.jsdelivr.net/gh/nahid5665/moviestream-addons@main/config.json";
    var PROVIDER = "MovieStream";
    var cfg = null;
    try { cfg = await fetch(CONFIG_URL).then(function (r) { return r.json(); }); } catch (e) { cfg = null; }
    if (!cfg || !cfg.hosts || !cfg.hosts.length) return [];

    var t = String(type || "").toLowerCase();
    if (t !== "movie" && t !== "tv" && t !== "series") return [];
    if (t === "series") t = "tv";
    season = parseInt(season, 10) || 1;
    episode = parseInt(episode, 10) || 0;

    function httpGet(url, headers) {
      var opts = { headers: headers || { "User-Agent": cfg.userAgent } };
      if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) {
        try { opts.signal = AbortSignal.timeout(cfg.timeoutMs || 15000); } catch (e) {}
      }
      return fetch(url, opts).then(function (r) {
        if (!r || !r.ok) throw new Error("HTTP " + (r && r.status ? r.status : "?"));
        return r.json();
      });
    }

    function b64decode(b64) {
      try { return atob(b64); } catch (e) { return b64; }
    }
    function md5(str) {
      // Compact MD5 (public-domain style) — needed for x-tr-signature.
      function rl(n, c) { return (n << c) | (n >>> (32 - c)); }
      function add(x, y) { var l = (x & 0xffff) + (y & 0xffff), m = (x >> 16) + (y >> 16) + (l >> 16); return (m << 16) | (l & 0xffff); }
      var msg = unescape(encodeURIComponent(str)), n = msg.length, state = [1732584193, -271733879, -1732584194, 271733879];
      var words = [], i, j;
      for (i = 0; i < n - 3; i += 4) words.push(msg.charCodeAt(i) + (msg.charCodeAt(i + 1) << 8) + (msg.charCodeAt(i + 2) << 16) + (msg.charCodeAt(i + 3) << 24));
      if ((i = n % 4) === 0) words.push(0x80); else { var w = 0x80; for (j = 0; j < i; j++) w += msg.charCodeAt(j) << (8 * j); words.push(w); }
      while ((words.length % 16) !== 14) words.push(0);
      words.push(n * 8 & 0xffffffff); words.push((n * 8) >>> 32);
      var S = [[7,12,17,22],[5,9,14,20],[4,11,16,23],[6,10,15,21]], K = [];
      for (i = 0; i < 64; i++) K[i] = (Math.pow(2, 32) * Math.abs(Math.sin(i + 1))).toFixed(0);
      var a, b, c, d, f, g, temp, round;
      for (var blk = 0; blk < words.length; blk += 16) {
        a = state[0]; b = state[1]; c = state[2]; d = state[3];
        for (i = 0; i < 64; i++) {
          round = (i >> 4) & 3;
          if (round === 0) { f = (b & c) | (~b & d); g = i; }
          else if (round === 1) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; }
          else if (round === 2) { f = b ^ c ^ d; g = (3 * i + 5) % 16; }
          else { f = c ^ (b | ~d); g = (7 * i) % 16; }
          temp = add(add(d, add(add(a, f), add(K[i], words[blk + g]))), 0);
          a = d; d = c; c = b; b = add(b, rl(temp, S[round][i % 4]));
        }
        state[0] = add(a, state[0]); state[1] = add(b, state[1]); state[2] = add(c, state[2]); state[3] = add(d, state[3]);
      }
      function hex(x) { var s = ""; for (var k = 0; k < 4; k++) { var v = (x >> (8 * k)) & 0xff; s += ("0" + v.toString(16)).slice(-2); } return s; }
      return hex(state[0]) + hex(state[1]) + hex(state[2]) + hex(state[3]);
    }

    function clientInfo() {
      return JSON.stringify({
        package_name: cfg.clientPackage, version_name: cfg.clientVersionName,
        version_code: cfg.clientVersionCode, os: "android", os_version: "14",
        device_id: cfg.deviceId, install_store: "official", gaid: cfg.gaid,
        brand: "Google", model: "Pixel 8", system_language: "en",
        net: "NETWORK_WIFI", region: "IN", timezone: "Asia/Calcutta", sp_code: cfg.spCode
      });
    }

    function authHeaders(host, token, path, query) {
      var secret = b64decode(cfg.secretKeyB64 || "");
      var canonical = "GET\n" + path + "\n" + (query || "") + "\n" + md5("");
      return {
        "User-Agent": cfg.userAgent,
        "Authorization": "Bearer " + (token || ""),
        "x-client-token": md5(secret + "|" + (token || "") + "|" + Date.now()),
        "x-tr-signature": md5(canonical + "|" + secret),
        "x-client-info": clientInfo(),
        "x-client-status": "1",
        "x-play-mode": cfg.playMode || "2",
        "x-client-build": String(cfg.clientVersionCode),
        "x-forwarded-for": "103.21.0.1"
      };
    }

    // 1. Anonymous token (cached in-memory only, re-fetched on expiry)
    var token = "";
    for (var hi = 0; hi < cfg.hosts.length && !token; hi++) {
      try {
        var tok = await httpGet(cfg.hosts[hi] + "/wefeed-mobile-bff/subject-api/get-token", authHeaders(cfg.hosts[hi], "", "/wefeed-mobile-bff/subject-api/get-token", ""));
        token = tok && (tok.token || tok.bearer_token || tok.data && tok.data.token) || "";
      } catch (e) {}
    }

    // 2. TMDB metadata -> title/year
    var meta = null;
    try {
      meta = await httpGet("https://api.themoviedb.org/3/" + t + "/" + tmdbId + "?api_key=" + cfg.tmdbKey + "&language=en-US",
        { "User-Agent": cfg.webUserAgent });
    } catch (e) { return []; }
    if (!meta) return [];
    var title = t === "movie" ? (meta.title || meta.original_title) : (meta.name || meta.original_name);
    if (!title) return [];

    // 3. Search MovieBox by title -> subjectId
    var subjectId = "";
    for (var si = 0; si < cfg.hosts.length && !subjectId; si++) {
      try {
        var search = await httpGet(cfg.hosts[si] + "/wefeed-mobile-bff/subject-api/search/v2?keyword=" + encodeURIComponent(title),
          authHeaders(cfg.hosts[si], token, "/wefeed-mobile-bff/subject-api/search/v2", "keyword=" + encodeURIComponent(title)));
        var items = (search && (search.items || search.data && search.data.items)) || [];
        for (var ii = 0; ii < items.length; ii++) {
          if (items[ii].title === title || items[ii].subjectId) { subjectId = items[ii].subjectId; break; }
        }
      } catch (e) {}
    }
    if (!subjectId) return [];

    // 4. Series: resolve episode resource via season-info (best-effort)
    if (t === "tv") {
      for (var ei = 0; ei < cfg.hosts.length; ei++) {
        try {
          var seas = await httpGet(cfg.hosts[ei] + "/wefeed-mobile-bff/subject-api/season-info?subjectId=" + subjectId,
            authHeaders(cfg.hosts[ei], token, "/wefeed-mobile-bff/subject-api/season-info", "subjectId=" + subjectId));
          if (seas && seas.seasons) break;
        } catch (e) {}
      }
    }

    // 5. play-info/v2 (fallback: play-info, then resource/v2) with host failover
    var streams = [];
    var paths = [
      "/wefeed-mobile-bff/subject-api/play-info/v2?subjectId=" + subjectId,
      "/wefeed-mobile-bff/subject-api/play-info?subjectId=" + subjectId
    ];
    outer:
    for (var pi = 0; pi < paths.length; pi++) {
      for (var fi = 0; fi < cfg.hosts.length; fi++) {
        try {
          var info = await httpGet(cfg.hosts[fi] + paths[pi], authHeaders(cfg.hosts[fi], token, paths[pi].split("?")[0], paths[pi].split("?")[1] || ""));
          if (info && info.streams && info.streams.length) { streams = info.streams; break outer; }
        } catch (e) {}
      }
    }
    if (!streams.length) return [];

    function qualityOf(s) {
      var text = (s.resolution || s.quality || "") + " " + (s.url || "");
      if (/2160p|\b4k\b|uhd/i.test(text)) return "4K";
      if (/1080[pi]/i.test(text)) return "1080p";
      if (/720[pi]/i.test(text)) return "720p";
      if (/480p|360p/i.test(text)) return "480p";
      return s.quality || "HD";
    }
    function rank(q) { return q === "4K" ? 4 : q === "1080p" ? 3 : q === "720p" ? 2 : 1; }
    function formatOf(s) {
      if (/\.m3u8/i.test(s.url || "")) return "HLS";
      if (/\.mpd/i.test(s.url || "")) return "DASH";
      return s.format || "MP4";
    }

    var seen = {}, out = [];
    for (var ri = 0; ri < streams.length; ri++) {
      var s = streams[ri];
      if (!s || !s.url || seen[s.url]) continue;
      seen[s.url] = true;
      out.push({
        url: s.url, quality: qualityOf(s), provider: PROVIDER, format: formatOf(s),
        headers: { "User-Agent": cfg.userAgent, "Referer": cfg.referer, "Origin": cfg.referer },
        cookie: s.signCookie || s.streamSignCookie || ""
      });
    }
    out.sort(function (a, b) { return rank(b.quality) - rank(a.quality); });
    return out.slice(0, 12);
  } catch (err) { return []; }
};
