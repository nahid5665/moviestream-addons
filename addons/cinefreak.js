/*
 * CineFreak VOD addon for MovieStream / StreamBD (pure-JS, APK-safe)
 * Source: https://cinefreak.net/  (WordPress, custom cf/v1 REST + search-api.php)
 *
 * Contract (same as other StreamBD/MovieStream addons):
 *   module.exports = async function(type, tmdbId, season, episode)
 *   returns [{url, quality, provider, headers, cookie, format}]
 *
 * WHY THIS VERSION WORKS (the old one didn't):
 *  - The old addon drove a headed Chrome over CDP (require("child_process")) to
 *    solve Cloudflare Turnstile. The MovieStream APK has no Chrome/Node APIs, so
 *    TV always fell back to a no-token attempt and returned []. This version is
 *    pure JS: no require, no child_process, no Chrome. It uses the site's own
 *    "limited fallback" Turnstile bypass: POST the play API with tsfb=none (or
 *    tsfb=1) plus Origin/Referer headers. That intermittently returns
 *    {state:"ready", url:"https://vidzer.me/w/<token>"} without a token.
 *  - The old addon returned the vidzer /w/ HTML *player page* as the URL, which
 *    the app can't play. This version resolves all the way to the real stream:
 *    vidzer /w/ page -> extract qk + apiUrl -> fetch /q/ (needs Referer=/w/...)
 *    -> AES-256-GCM decrypt -> direct workers.dev MKV URL.
 *  - The workers.dev media URL 403s unless the request carries
 *    "Sec-Fetch-Dest: video" (the header a real browser <video> element sends).
 *    We attach it via the returned headers object; the APK sends them.
 *  - Decryption uses WebCrypto when present, else a built-in pure-JS AES-256-GCM.
 *
 * Chain (all verified live):
 *  1. GET  /search-api.php?q=<title>                 -> {results:[{t,l,...}]}  (l=post slug)
 *  2. GET  /<slug>/                                   -> HTML w/ PLAY_API key + dataset
 *  3. POST /wp-json/cf/v1/pl/<KEY>  op=play&ep=m|eS_E&tsfb=none  -> {state:"ready",url}
 *  4. GET  https://vidzer.me/w/<token>                -> HTML w/ var o={qk,apiUrl}
 *  5. GET  https://vidzer.me<apiUrl>  Referer:/w/...  -> "key.<iv_b64>.<ct_b64>" text
 *  6. AES-256-GCM decrypt(key=b64urldec(reverse(qk)), iv, ct) -> {videoUrl,resolutions[]}
 *  7. return videoUrl(s) with headers {Sec-Fetch-Dest:video, ...}
 */

module.exports = async function (type, tmdbId, season, episode) {
  try {
    var TMDB_KEY = "b911e74a3d17f8b87b908346ee2881ab";
    var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    var PROVIDER = "CineFreak";
    // cinefreak.net first; mirrors as fallbacks if the primary is down/blocked.
    var BASES = [
      "https://cinefreak.net",
      "https://cinefreak.ca",
      "https://cinefreak.co",
      "https://cinefreak.ch",
      "https://new1.cinefreak.link",
      "https://new3.cinefreak.link",
      "https://cinecloud.top",
      "https://cinecloud.site"
    ];
    var VIDZER = "https://vidzer.me";

    // ------------------------------------------------------------------
    // HTTP helpers (fetch + AbortSignal only; no Node APIs)
    // ------------------------------------------------------------------
    function makeSignal(ms) {
      if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) {
        try { return AbortSignal.timeout(ms); } catch (e) {}
      }
      return undefined;
    }
    function fetchOpts(extra) {
      var o = { headers: extra && extra.headers || {} };
      var s = makeSignal(extra && extra.timeout || 20000);
      if (s) o.signal = s;
      return o;
    }
    async function httpGetText(url, headers) {
      var h = { "User-Agent": UA };
      if (headers) for (var k in headers) h[k] = headers[k];
      var r = await fetch(url, fetchOpts({ headers: h }));
      if (!r || !r.ok) throw new Error("HTTP " + (r && r.status ? r.status : "?"));
      return await r.text();
    }
    async function httpGetJson(url, headers) {
      var t = await httpGetText(url, headers);
      return JSON.parse(t);
    }
    async function httpPostForm(url, fields, headers) {
      var h = {
        "User-Agent": UA,
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json"
      };
      if (headers) for (var k in headers) h[k] = headers[k];
      var body = [];
      for (var k in fields) body.push(encodeURIComponent(k) + "=" + encodeURIComponent(fields[k]));
      var r = await fetch(url, {
        method: "POST",
        headers: h,
        body: body.join("&"),
        signal: makeSignal(20000)
      });
      var text = "";
      try { text = await r.text(); } catch (e) {}
      var json = null;
      try { json = JSON.parse(text); } catch (e) {}
      return { status: r ? r.status : 0, text: text, json: json };
    }
    function sleep(ms) { return new Promise(function (res) { setTimeout(res, ms); }); }
    var DBG = !!(globalThis && globalThis.__CF_DEBUG);
    function dbg() { if (!DBG) return; try { console.error.apply(console, ["[cf]"].concat(Array.prototype.slice.call(arguments))); } catch (e) {} }

    // ------------------------------------------------------------------
    // Pure-JS base64 / base64url / UTF-8 (no atob/Buffer dependency)
    // ------------------------------------------------------------------
    var B64C = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    function b64urlToBytes(s) {
      s = String(s == null ? "" : s).replace(/-/g, "+").replace(/_/g, "/");
      while (s.length % 4) s += "=";
      var clean = s.replace(/[^A-Za-z0-9+/=]/g, "");
      var bytes = [], buf = 0, bits = 0;
      for (var j = 0; j < clean.length; j++) {
        var c = clean.charAt(j);
        if (c === "=") break;
        var v = B64C.indexOf(c);
        if (v < 0) continue;
        buf = (buf << 6) | v; bits += 6;
        if (bits >= 8) { bits -= 8; bytes.push((buf >> bits) & 0xff); }
      }
      return Uint8Array.from(bytes);
    }
    function utf8Bytes(str) {
      var s = unescape(encodeURIComponent(String(str)));
      var out = [];
      for (var i = 0; i < s.length; i++) out.push(s.charCodeAt(i) & 0xff);
      return out;
    }
    function utf8DecodeBytes(bytes) {
      var s = "";
      for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i] & 0xff);
      try { return decodeURIComponent(escape(s)); } catch (e) { return s; }
    }

    // ------------------------------------------------------------------
    // Pure-JS AES-256 (encrypt direction) + GCM-CTR decrypt.
    // Verified: AES-256 ECB matches Node; GCM-CTR counter starts at 2
    // (iv||0x00000002, +1 per block, last 4 bytes big-endian) matches WebCrypto.
    // ------------------------------------------------------------------
    var AES_S = new Uint8Array([
      0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
      0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
      0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
      0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
      0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
      0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
      0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
      0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
      0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
      0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
      0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
      0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
      0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
      0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
      0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
      0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16
    ]);
    var AES_RCON = [0x00,0x01,0x02,0x04,0x08,0x10,0x20,0x40,0x80,0x1b,0x36];
    function xtime(a) { a <<= 1; if (a & 0x100) a ^= 0x11b; return a & 0xff; }
    function gmul(a, b) { var r = 0; for (var i = 0; i < 8; i++) { if (b & 1) r ^= a; a = xtime(a); b >>>= 1; } return r & 0xff; }
    function aes256ExpandKey(key) {
      var Nk = 8, Nr = 14, total = 4 * (Nr + 1);
      var w = new Uint32Array(total);
      for (var i = 0; i < Nk; i++) w[i] = ((key[4*i] << 24) | (key[4*i+1] << 16) | (key[4*i+2] << 8) | key[4*i+3]) >>> 0;
      for (var i = Nk; i < total; i++) {
        var t = w[i-1];
        if (i % Nk === 0) {
          t = ((t << 8) | (t >>> 24)) >>> 0;
          t = ((AES_S[(t>>>24)&0xff] << 24) | (AES_S[(t>>>16)&0xff] << 16) | (AES_S[(t>>>8)&0xff] << 8) | AES_S[t&0xff]) >>> 0;
          t = (t ^ (AES_RCON[(i/Nk)|0] << 24)) >>> 0;
        } else if (i % Nk === 4) {
          t = ((AES_S[(t>>>24)&0xff] << 24) | (AES_S[(t>>>16)&0xff] << 16) | (AES_S[(t>>>8)&0xff] << 8) | AES_S[t&0xff]) >>> 0;
        }
        w[i] = (w[i-Nk] ^ t) >>> 0;
      }
      return w;
    }
    function aesEncBlock(w, input) {
      var Nr = 14;
      var s = new Uint8Array(16);
      for (var i = 0; i < 16; i++) s[i] = input[i];
      for (var c = 0; c < 4; c++) { var k = w[c]; s[4*c]^=(k>>>24)&0xff; s[4*c+1]^=(k>>>16)&0xff; s[4*c+2]^=(k>>>8)&0xff; s[4*c+3]^=k&0xff; }
      for (var round = 1; round <= Nr; round++) {
        for (var i = 0; i < 16; i++) s[i] = AES_S[s[i]];
        var t = s.slice();
        for (var r = 0; r < 4; r++) for (var c = 0; c < 4; c++) s[4*c+r] = t[4*((c+r)%4)+r];
        if (round !== Nr) {
          for (var c = 0; c < 4; c++) {
            var a0=s[4*c],a1=s[4*c+1],a2=s[4*c+2],a3=s[4*c+3];
            s[4*c]   = gmul(a0,2)^gmul(a1,3)^a2^a3;
            s[4*c+1] = a0^gmul(a1,2)^gmul(a2,3)^a3;
            s[4*c+2] = a0^a1^gmul(a2,2)^gmul(a3,3);
            s[4*c+3] = gmul(a0,3)^a1^a2^gmul(a3,2);
          }
        }
        for (var c = 0; c < 4; c++) { var k2 = w[4*round+c]; s[4*c]^=(k2>>>24)&0xff; s[4*c+1]^=(k2>>>16)&0xff; s[4*c+2]^=(k2>>>8)&0xff; s[4*c+3]^=k2&0xff; }
      }
      return s;
    }
    // AES-256-GCM decrypt (CTR part). ctWithTag = ciphertext || 16-byte tag.
    // We trust the server, so we skip the GHASH tag check and rely on the
    // caller validating the decrypted JSON. Counter starts at 2 (verified).
    function aesGcmDecryptPure(keyBytes, iv, ctWithTag) {
      var w = aes256ExpandKey(keyBytes);
      var ct = ctWithTag.slice(0, ctWithTag.length - 16);
      var out = new Uint8Array(ct.length);
      var counter = new Uint8Array(16);
      counter.set(iv);
      counter[15] = 2; // first counter block = iv||0x00000002 (verified)
      for (var off = 0; off < ct.length; off += 16) {
        var ks = aesEncBlock(w, counter);
        for (var j = 0; j < 16 && off + j < ct.length; j++) out[off + j] = ct[off + j] ^ ks[j];
        var c32 = ((counter[12] << 24) | (counter[13] << 16) | (counter[14] << 8) | counter[15]) >>> 0;
        c32 = (c32 + 1) >>> 0;
        counter[12] = (c32>>>24)&0xff; counter[13] = (c32>>>16)&0xff; counter[14] = (c32>>>8)&0xff; counter[15] = c32&0xff;
      }
      return out;
    }
    // Unified decrypt: use WebCrypto if available, else pure JS.
    async function aesGcmDecrypt(keyBytes, iv, ctWithTag) {
      if (typeof crypto !== "undefined" && crypto.subtle && crypto.subtle.importKey) {
        try {
          var k = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, ["decrypt"]);
          var buf = await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv }, k, ctWithTag);
          return new Uint8Array(buf);
        } catch (e) { /* fall through to pure JS */ }
      }
      return aesGcmDecryptPure(keyBytes, iv, ctWithTag);
    }

    // ------------------------------------------------------------------
    // Title matching helpers
    // ------------------------------------------------------------------
    function norm(s) {
      return String(s || "").toLowerCase()
        .replace(/[\u2010-\u2015]/g, "-").replace(/[\u2018\u2019]/g, "'")
        .replace(/[^a-z0-9' ]+/g, " ").replace(/'/g, "").replace(/\s+/g, " ").trim();
    }
    function tokens(s) { return norm(s).split(" ").filter(Boolean); }
    function qualityRank(q) { return q === "4K" ? 4 : q === "2160p" ? 4 : q === "1080p" ? 3 : q === "720p" ? 2 : 1; }
    function qualityFromLabel(q) {
      var t = String(q || "").toLowerCase();
      if (/2160|4k|uhd/.test(t)) return "4K";
      if (/1080/.test(t)) return "1080p";
      if (/720/.test(t)) return "720p";
      if (/480/.test(t)) return "480p";
      if (/360/.test(t)) return "360p";
      return "HD";
    }

    // ------------------------------------------------------------------
    // Resolve a vidzer /w/ URL all the way to direct video URLs.
    // Returns an array of {url, quality} or [] on failure.
    // ------------------------------------------------------------------
    async function resolveVidzer(wUrl) {
      try {
        // 4. Fetch the /w/ page -> extract qk + apiUrl.
        //    The vidzer player page serves the qk config when the request carries
        //    the cinefreak embed Referer (matches the site's iframe embed).
        var refH = foundBase ? (foundBase + "/") : undefined;
        var html = await httpGetText(wUrl, { "Accept": "text/html", "Referer": refH });
        dbg("vidzer /w/ page len=" + (html ? html.length : 0));
        var qkM = html.match(/qk:\s*"([^"]+)"/);
        var apiM = html.match(/apiUrl:\s*"([^"]+)"/);
        if (!qkM || !apiM) { dbg("vidzer: qk=" + (qkM ? "yes" : "NO") + " apiUrl=" + (apiM ? "yes" : "NO") + " htmlHead=" + String(html).slice(0, 120)); return []; }
        var qk = qkM[1];
        var apiUrl = apiM[1];
        var fullApi = /^https?:\/\//.test(apiUrl) ? apiUrl : (VIDZER + apiUrl);
        dbg("vidzer qk=" + qk.slice(0, 12) + "... apiUrl=" + apiUrl.slice(0, 30) + "...");

        // 5. Fetch /q/ with Referer = the /w/ page URL (required, else 403)
        var text = await httpGetText(fullApi, {
          "Accept": "application/json",
          "Referer": wUrl
        });
        text = String(text || "").trim();
        if (!text) { dbg("empty /q/ response"); return []; }
        dbg("/q/ status OK, textLen=" + text.length + " prefix=" + text.slice(0, 10));

        // 6. Decrypt: payload = text after last "."; key = b64urldec(reverse(qk))
        var payload = text.slice(text.lastIndexOf(".") + 1);
        var pb = b64urlToBytes(payload);
        if (pb.length < 12 + 16 + 1) { dbg("payload too short: " + pb.length); return []; }
        var iv = pb.slice(0, 12);
        var ctWithTag = pb.slice(12);
        var keyBytes = b64urlToBytes(qk.split("").reverse().join(""));
        var ptBytes = await aesGcmDecrypt(keyBytes, iv, ctWithTag);
        var json = JSON.parse(utf8DecodeBytes(ptBytes));
        dbg("decrypt OK, keys=" + Object.keys(json).join(","));

        // 7. Collect direct URLs. Prefer the resolutions array (has qualities);
        //    fall back to the single videoUrl.
        var out = [];
        var seen = {};
        function addUrl(u, q) {
          if (!u || seen[u]) return;
          seen[u] = true;
          out.push({ url: u, quality: qualityFromLabel(q) });
        }
        if (json && Array.isArray(json.resolutions)) {
          for (var i = 0; i < json.resolutions.length; i++) {
            var rr = json.resolutions[i];
            if (rr && rr.url) addUrl(rr.url, rr.quality);
          }
        }
        if (!out.length && json && json.videoUrl) addUrl(json.videoUrl, "HD");
        // Also include videoUrl if it differs from any resolution URL.
        if (json && json.videoUrl) addUrl(json.videoUrl, "HD");
        dbg("resolveVidzer collected " + out.length + " url(s)");
        return out;
      } catch (e) {
        dbg("resolveVidzer ERR: " + String(e && e.message || e).slice(0, 120));
        return [];
      }
    }

    // Resolve a streambox.one player page to a playable HLS URL.
    // The page carries data-gw (the media gateway origin) and data-default
    // (the source id). The gateway's public <gw>/stream/<src> and
    // <gw>/hls/<id>/master.m3u8 playlists are decoys (scrambled TS that mpv
    // cannot decode). The real stream is an fMP4 HLS encrypted with a
    // per-session WASM cipher: <gw>/c -> PoW -> <gw>/t -> {u, k} + cookie, then
    // /i/* resources are decrypted client-side by the streambox player.
    // The Vercel function /api/sb performs that handshake + decryption and
    // rewrites the playlists through itself, so mpv gets plain HLS.
    async function resolveStreambox(pageUrl) {
      try {
        var html = await httpGetText(pageUrl, { "Accept": "text/html", "Referer": "https://streambox.one/" });
        var gwM = html.match(/data-gw\s*=\s*["']([^"']+)["']/);
        var srcM = html.match(/data-default\s*=\s*["']([^"']+)["']/);
        if (!gwM || !srcM) { dbg("streambox: gw=" + (gwM ? "yes" : "NO") + " src=" + (srcM ? "yes" : "NO") + " len=" + (html ? html.length : 0)); return ""; }
        var gw = gwM[1].replace(/\/+$/, "");
        var src = srcM[1];
        var m3u8 = "https://moviestream-addons.vercel.app/api/sb/p.m3u8?gw=" + encodeURIComponent(gw) + "&m=" + encodeURIComponent(src);
        dbg("streambox proxy=" + m3u8);
        return m3u8;
      } catch (e) {
        dbg("resolveStreambox ERR: " + String(e && e.message || e).slice(0, 120));
        return "";
      }
    }

    // ------------------------------------------------------------------
    // Play API: POST op=play with the Turnstile bypass (tsfb). Intermittent;
    // retry a few times with spacing. Returns the vidzer /w/ URL or "".
    // ------------------------------------------------------------------
    async function playApiUrl(playUrl, ep, referer) {
      // Origin must be the bare origin (scheme://host), not the full post URL.
      var originM = String(playUrl).match(/^(https?:\/\/[^\/]+)/);
      var headers = { "Origin": originM ? originM[1] : referer, "Referer": referer };
      var attempts = ["none", "1", "none", "1", "none"];
      for (var i = 0; i < attempts.length; i++) {
        try {
          var fields = { op: "play", ep: ep, tsfb: attempts[i] };
          var r = await httpPostForm(playUrl, fields, headers);
          dbg("tsfb attempt " + i + " (" + attempts[i] + ") status=" + r.status + " json=" + (r.json ? JSON.stringify(r.json).slice(0, 60) : "null"));
          if (r.status === 200 && r.json && r.json.state === "ready" && r.json.url) {
            return r.json.url;
          }
          // 401 {"need":"ts"} = quota/rate-limited; space out and retry.
          if (i < attempts.length - 1) await sleep(1500 + i * 1000);
        } catch (e) {
          dbg("tsfb attempt " + i + " ERR " + String(e).slice(0, 60));
          if (i < attempts.length - 1) await sleep(1500 + i * 1000);
        }
      }
      return "";
    }

    // ------------------------------------------------------------------
    // Main resolution
    // ------------------------------------------------------------------
    var t = String(type || "").toLowerCase();
    if (t === "series") t = "tv";
    if (t !== "movie" && t !== "tv") return [];
    var isTv = t === "tv";
    season = parseInt(season, 10); if (!(season > 0)) season = isTv ? 1 : 0;
    episode = parseInt(episode, 10); if (!(episode > 0)) episode = isTv ? 1 : 0;

    // TMDB metadata -> title + year
    var meta = null;
    try {
      var mres = await fetch("https://api.themoviedb.org/3/" + t + "/" + encodeURIComponent(tmdbId) +
        "?api_key=" + encodeURIComponent(TMDB_KEY) + "&language=en-US",
        { headers: { "User-Agent": UA }, signal: makeSignal(12000) });
      if (mres && mres.ok) meta = await mres.json();
    } catch (e) { meta = null; }
    if (!meta) { dbg("no TMDB meta"); return []; }
    var title = isTv ? (meta.name || meta.original_name) : (meta.title || meta.original_title);
    var origTitle = isTv ? meta.original_name : meta.original_title;
    var date = isTv ? meta.first_air_date : meta.release_date;
    var year = parseInt(String(date || "").slice(0, 4), 10) || 0;
    if (!title) { dbg("no title"); return []; }
    dbg("title=" + title + " year=" + year + " type=" + t);

    // Search CineFreak for the post slug (try title, original title, +year).
    var searchNames = [title];
    if (origTitle && origTitle !== title) searchNames.push(origTitle);
    var slug = null, foundBase = null;
    for (var bi = 0; bi < BASES.length && !slug; bi++) {
      var base = BASES[bi];
      for (var ni = 0; ni < searchNames.length && !slug; ni++) {
        var queries = [searchNames[ni]];
        if (year) queries.push(searchNames[ni] + " " + year);
        for (var qi = 0; qi < queries.length && !slug; qi++) {
          try {
            var data = await httpGetJson(base + "/search-api.php?q=" + encodeURIComponent(queries[qi]));
            var results = (data && data.results) || [];
            // Score results: prefer exact title match, correct type, year.
            var best = null, bestScore = -1;
            var tt = tokens(searchNames[ni]);
            for (var ri = 0; ri < results.length; ri++) {
              var cand = results[ri];
              var nt = norm(cand.t || "");
              var score = 0;
              var nTitle = norm(searchNames[ni]);
              if (nt === nTitle) score += 100;
              else if (nt.indexOf(nTitle) >= 0 || nTitle.indexOf(nt) >= 0) score += 40;
              var cat = String(cand.c || "").toLowerCase();
              if (isTv ? /series|tv/.test(cat) : /movie|film/.test(cat)) score += 20;
              if (year && nt.indexOf(String(year)) >= 0) score += 10;
              if (score > bestScore) { bestScore = score; best = cand; }
            }
            if (best && best.l && bestScore >= 40) { slug = best.l; foundBase = base; }
          } catch (e) { /* try next */ }
        }
      }
    }
    if (!slug || !foundBase) { dbg("search found no slug (tried " + BASES.length + " bases)"); return []; }
    dbg("slug=" + slug + " base=" + foundBase);
    var postUrl = foundBase + "/" + slug + "/";

    // Fetch the post page; extract PLAY_API key + dataset + DIRECT.
    var html = "";
    try { html = await httpGetText(postUrl, { "Accept": "text/html" }); } catch (e) { html = ""; }
    if (!html) { dbg("empty post page html"); return []; }
    var keyM = html.match(/wp-json\\?\/cf\\?\/v1\\?\/pl\\?\/([A-Za-z0-9_-]{20,120})/);
    dbg("keyM=" + (keyM ? keyM[1].slice(0, 20) + "..." : "NONE") + " htmlLen=" + html.length);
    var dataset = null;
    // Robust JSON-object extraction: try simple regexes first, then a string-aware
    // balanced-brace scan (handles nested objects AND braces/quotes inside strings).
    function extractJsonObj(src, varName) {
      var pats = [
        new RegExp("const\\s+" + varName + "\\s*=\\s*(\\{.*?\\})\\s*;?\\s*(?:\\n|const|var|let|<)", "s"),
        new RegExp(varName + "\\s*=\\s*(\\{.*?\\})\\s*;", "s"),
        new RegExp(varName + "\\s*=\\s*(\\{.*)", "s")
      ];
      for (var pi = 0; pi < pats.length; pi++) {
        var m = src.match(pats[pi]);
        if (!m) continue;
        var cand = m[1];
        // If the captured text parses as-is, use it.
        try { return JSON.parse(cand); } catch (e) {}
        // Otherwise, trim to a balanced-brace object (string-aware).
        var start = cand.indexOf("{");
        if (start < 0) continue;
        var depth = 0, inStr = false, esc = false, end = -1;
        for (var i = start; i < cand.length; i++) {
          var ch = cand.charAt(i);
          if (inStr) {
            if (esc) { esc = false; }
            else if (ch === "\\") { esc = true; }
            else if (ch === '"') { inStr = false; }
            continue;
          }
          if (ch === '"') { inStr = true; }
          else if (ch === "{") { depth++; }
          else if (ch === "}") { depth--; if (depth === 0) { end = i; break; } }
        }
        if (end > start) {
          try { return JSON.parse(cand.slice(start, end + 1)); } catch (e) {}
        }
      }
      return null;
    }
    dataset = extractJsonObj(html, "dataset");
    var direct = extractJsonObj(html, "DIRECT") || {};

    // Determine the "ep" source id for the play API.
    var epId = "m";
    if (isTv) {
      // The site passes the dataset episode's `sources` field as the play API's `ep`.
      // Prefer an EXACT individual-episode match (ep_num is a single number); fall back
      // to a pack (ep_num is a range) only when no individual episode exists.
      // Season selection: try the REQUESTED season first; only fall back to season
      // index 0 when the requested season is absent (avoids matching S1E1 for S2E1).
      var epSource = null;
      if (dataset && Array.isArray(dataset.seasons)) {
        var seasonOrder = [];
        for (var so = 0; so < dataset.seasons.length; so++) {
          var soNum = parseInt(String(dataset.seasons[so].season_name || dataset.seasons[so].name || "").replace(/[^0-9]/g, ""), 10);
          if (soNum === season) seasonOrder.push(so);
        }
        if (seasonOrder.indexOf(0) === -1) seasonOrder.push(0);
        // Pass 1: exact individual-episode match (within the ordered seasons).
        for (var ko = 0; ko < seasonOrder.length && !epSource; ko++) {
          var sObj = dataset.seasons[seasonOrder[ko]];
          var eps = sObj.episodes || sObj.eps || [];
          for (var ei = 0; ei < eps.length; ei++) {
            var eObj = eps[ei];
            var epNums = String(eObj.ep_num || eObj.num || "");
            if (/-/.test(epNums)) continue; // skip packs in pass 1
            var single = parseInt(epNums.replace(/^0+/, ""), 10);
            if (single === episode && eObj.sources) { epSource = eObj.sources; break; }
          }
        }
        // Pass 2: pack that covers the episode (only if no individual match).
        if (!epSource) {
          for (var ko2 = 0; ko2 < seasonOrder.length && !epSource; ko2++) {
            var sObj2 = dataset.seasons[seasonOrder[ko2]];
            var eps2 = sObj2.episodes || sObj2.eps || [];
            for (var ei2 = 0; ei2 < eps2.length; ei2++) {
              var eObj2 = eps2[ei2];
              var epNums2 = String(eObj2.ep_num || eObj2.num || "");
              var rangeM = epNums2.match(/(\d+)\s*-\s*(\d+)/);
              if (rangeM) {
                var lo = parseInt(rangeM[1], 10), hi = parseInt(rangeM[2], 10);
                if (episode >= lo && episode <= hi && eObj2.sources) { epSource = eObj2.sources; break; }
              }
            }
          }
        }
      }
      epId = epSource || ("e" + season + "_" + episode);
    }

    // Headers the workers.dev media worker (vidzer videoUrl) requires.
    var mediaHeaders = {
      "User-Agent": UA,
      "Sec-Fetch-Dest": "video",
      "Sec-Fetch-Mode": "no-cors",
      "Sec-Fetch-Site": "cross-site",
      "Accept": "*/*",
      "Origin": VIDZER,
      "Referer": VIDZER + "/"
    };
    // Headers for a streambox HLS playlist.
    var sbHeaders = {
      "User-Agent": UA,
      "Sec-Fetch-Dest": "video",
      "Referer": "https://streambox.one/"
    };

    // Resolve one candidate (player page or direct video) to direct video URLs.
    async function resolveCandidate(url) {
      if (!url) return [];
      var u = String(url).trim();
      if (!u) return [];
      // streambox player page -> HLS m3u8
      if (/streambox\.one/i.test(u)) {
        var m3u8 = await resolveStreambox(u);
        if (m3u8) return [{ url: m3u8, quality: "HD", format: "HLS", headers: sbHeaders }];
        return [];
      }
      // vidzer player page -> decrypt -> video urls
      if (/vidzer\.me/i.test(u)) {
        var vres = await resolveVidzer(u);
        return vres.map(function (v) { return { url: v.url, quality: v.quality, format: "MKV", headers: mediaHeaders }; });
      }
      // Already a direct video URL (mp4/mkv/m3u8/ts)
      var fmt = /\.m3u8(\?|$)/i.test(u) ? "HLS" : (/\.mp4(\?|$)/i.test(u) ? "MP4" : "MKV");
      return [{ url: u, quality: "HD", format: fmt, headers: mediaHeaders }];
    }

    // Resolve to direct video URLs.
    var results = [];
    // 1) DIRECT map (some posts embed the player address). If this resolves we do
    //    NOT need the Turnstile-gated play API at all — faster, and it works even
    //    when the tsfb quota is fully depleted.
    if (direct && direct[epId]) {
      var dres = await resolveCandidate(direct[epId]);
      dbg("DIRECT candidate resolved to " + dres.length + " url(s)");
      for (var ri0 = 0; ri0 < dres.length; ri0++) results.push(dres[ri0]);
    }
    // 2) PLAY_API -> /w/ or /e/ URL -> resolve. Only when DIRECT gave us nothing.
    if (!results.length && keyM && keyM[1]) {
      var playUrl = foundBase + "/wp-json/cf/v1/pl/" + keyM[1];
      var wUrl = await playApiUrl(playUrl, epId, postUrl);
      dbg("epId=" + epId + " wUrl=" + (wUrl ? wUrl.slice(0, 50) : "EMPTY"));
      if (wUrl) {
        var wres = await resolveCandidate(wUrl);
        dbg("play-API candidate resolved to " + wres.length + " url(s)");
        for (var ri1 = 0; ri1 < wres.length; ri1++) results.push(wres[ri1]);
      }
    }

    if (!results.length) return [];

    // Dedupe by URL.
    var out = [], seenUrl = {};
    for (var ri2 = 0; ri2 < results.length; ri2++) {
      var item = results[ri2];
      if (!item || !item.url || seenUrl[item.url]) continue;
      seenUrl[item.url] = true;
      out.push({
        url: item.url,
        quality: item.quality || "HD",
        provider: PROVIDER,
        format: item.format || "MKV",
        headers: item.headers || mediaHeaders,
        cookie: ""
      });
    }
    out.sort(function (a, b) { return qualityRank(b.quality) - qualityRank(a.quality); });
    dbg("RETURNING " + out.length + " result(s)");
    return out;
  } catch (err) {
    dbg("TOP-LEVEL ERR " + String(err && err.stack || err).slice(0, 300));
    return [];
  }
};
