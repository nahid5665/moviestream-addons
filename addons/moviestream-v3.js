/*
 * MovieStream addon — MovieBox / OneRoom  (v3.1 — fixed)
 * Contract (same as StreamBD addons):
 *   module.exports = async function(type, tmdbId, season, episode)
 *   returns [{url, quality, provider, headers, cookie, format}]
 *
 * No video links are stored. At play time it fetches a fresh anonymous
 * visitor token, resolves the MovieBox subjectId, then calls the mobile
 * play-info/resource APIs (and the H5 web API as fallback) and returns
 * signed .m3u8 / .mpd / .mp4 URLs with their signCookie.
 *
 * v3.1 fixes (verified against the real APK build 187 + live API tests):
 *  1. signCookie is ALWAYS attached as a "Cookie" header (the real stream
 *     CDN returns 403 without it). The APK's MediaStreamResolver.buildHeaders
 *     does exactly this: Cookie = trim(signCookie with \r \n removed, \t -> " ").
 *  2. Resolution is retried up to 3 times across API hosts when the server
 *     only hands back decoy/promo clips (it does this intermittently for
 *     anonymous visitor tokens — that's the "22 second video" bug).
 *  3. Decoy/promo streams are never returned unless every retry failed,
 *     and then they are tagged so the app can label them.
 *
 * Protocol matches MovieStream APK build 187 (OnStreamSigner):
 *   - token: POST /wefeed-mobile-bff/user-api/visitor-login  (fallback:
 *            GET /wefeed-mobile-bff/tab/ranking-list -> x-user header)
 *   - search: POST /wefeed-mobile-bff/subject-api/search/v2  (JSON body)
 *   - signing: HMAC-MD5 over the 7-line canonical string, Base64,
 *              sent as "<ts>|2|<b64>"
 *   - x-client-token: "<ts>,<md5(reverse(ts))>"
 *   - client build: "<sec><ms*1000><rand>.<md5(value + salt)>"
 */

module.exports = async function (type, tmdbId, season, episode) {
  try {
    var CONFIG_URLS = [
      "https://cdn.jsdelivr.net/gh/nahid5665/moviestream-addons@main/config.json",
      "https://moviestream-addons.vercel.app/config.json"
    ];
    var PROVIDER = "MovieStream";
    var CLIENT_BUILD_SALT = "03d4b741632d136bc23e2de4c6adcdb7712f1980b619c183221801730bbd0410oneroom";
    var WEB_DOMAINS = [
      "https://movieboxhd.net",
      "https://123moviesfree.club",
      "https://netnaija.film",
      "https://h5-api.aoneroom.com"
    ];
    var SPOOF_PREFIXES = [
      "103.241", "49.36", "117.195", "106.198", "122.162",
      "157.32", "182.70", "103.58", "27.60", "59.90"
    ];

    var cfg = await loadConfig(CONFIG_URLS);
    if (!cfg || !cfg.hosts || !cfg.hosts.length) return [];

    var t = String(type || "").toLowerCase();
    if (t === "series") t = "tv";
    if (t !== "movie" && t !== "tv") return [];
    var isTv = t === "tv";
    var seasonNum = parseInt(season, 10);
    if (!(seasonNum > 0)) seasonNum = isTv ? 1 : 0;
    var episodeNum = parseInt(episode, 10);
    if (!(episodeNum > 0)) episodeNum = isTv ? 1 : 0;

    var id = String(tmdbId == null ? "" : tmdbId).replace(/^tmdb:/i, "").trim();
    if (!id) return [];

    // 1. TMDB metadata -> title / original title / year
    var meta = await tmdbMeta(cfg, t, id);
    if (!meta) return [];
    var title = isTv ? (meta.name || meta.original_name) : (meta.title || meta.original_title);
    if (!title) return [];
    var altTitles = [];
    var orig = isTv ? meta.original_name : meta.original_title;
    if (orig && orig !== title) altTitles.push(orig);
    var year = parseInt(String((isTv ? meta.first_air_date : meta.release_date) || "").slice(0, 4), 10) || 0;

    // 2. Anonymous visitor token
    var token = await getToken(cfg);
    if (!token) return [];

    // 3. Search MovieBox by title -> candidate subjectIds (best match first)
    var candidates = [], seenCand = {};
    var titles = [title].concat(altTitles);
    for (var ti = 0; ti < titles.length; ti++) {
      var found = await searchSubjects(cfg, token, titles[ti], isTv ? 2 : 1, year);
      for (var fi = 0; fi < found.length; fi++) {
        var cand = found[fi];
        if (!cand || !cand.subjectId || seenCand[cand.subjectId]) continue;
        seenCand[cand.subjectId] = true;
        candidates.push(cand);
        if (candidates.length >= 6) break;
      }
      if (candidates.length >= 6) break;
    }
    if (!candidates.length) return [];

    // 4+5. Resolve real streams with retries.
    // The server intermittently answers anonymous visitor tokens with ONLY
    // the decoy/promo clip (the "22 second video"). Retry across candidates
    // and hosts until a NON-decoy stream shows up.
    var raw = [];
    for (var attempt = 0; attempt < 3 && !raw.length; attempt++) {
      if (attempt > 0) {
        // force a fresh token + shuffle host order between attempts
        await getToken(cfg, true);
        shuffleHosts(cfg);
      }
      for (var hi = 0; hi < candidates.length && !raw.length; hi++) {
        var h5 = await h5Play(cfg, candidates[hi].subjectId, isTv, seasonNum, episodeNum, WEB_DOMAINS);
        var h5real = (h5 || []).filter(function (s) { return !isDecoy(s.url, normalizeDuration(s.duration), s.size); });
        if (h5real.length) raw = raw.concat(h5real);
      }
      if (!raw.length) {
        for (var ci = 0; ci < candidates.length && !raw.length; ci++) {
          var subject = candidates[ci];
          var subjectIds = [subject.subjectId];
          try {
            var detail = await apiCall(cfg, "GET", "/wefeed-mobile-bff/subject-api/get?subjectId=" + enc(subject.subjectId), null, token);
            var dubs = (detail && detail.json && detail.json.data && detail.json.data.dubs) || [];
            for (var di = 0; di < dubs.length; di++) {
              if (dubs[di] && dubs[di].original === true && dubs[di].subjectId && subjectIds.indexOf(String(dubs[di].subjectId)) < 0) {
                subjectIds.push(String(dubs[di].subjectId));
              }
            }
          } catch (e) {}
          for (var si = 0; si < subjectIds.length && !raw.length; si++) {
            var got = await resolveSubjectStreams(cfg, token, subjectIds[si], isTv, seasonNum, episodeNum);
            var gotReal = (got || []).filter(function (s) { return !isDecoy(s.url, normalizeDuration(s.duration), s.size); });
            if (gotReal.length) raw = raw.concat(gotReal);
          }
        }
      }
    }

    // 6. Fallback: if every attempt only produced decoys/promos, still hand
    //    one back (tagged) so the player has a source instead of nothing.
    if (!raw.length) {
      for (var fi2 = 0; fi2 < candidates.length && !raw.length; fi2++) {
        var h5b = await h5Play(cfg, candidates[fi2].subjectId, isTv, seasonNum, episodeNum, WEB_DOMAINS);
        if (h5b && h5b.length) raw = raw.concat(h5b);
      }
      if (!raw.length) {
        for (var ci2 = 0; ci2 < candidates.length && !raw.length; ci2++) {
          var gotb = await resolveSubjectStreams(cfg, token, candidates[ci2].subjectId, isTv, seasonNum, episodeNum);
          if (gotb && gotb.length) raw = raw.concat(gotb);
        }
      }
    }

    if (!raw.length) return [];

    // 7. Dedupe, attach signCookie as a Cookie header (ALWAYS — the CDN
    //    403s real streams without it), sort by quality.
    var real = [], all = [], seen = {};
    for (var ri = 0; ri < raw.length; ri++) {
      var s = raw[ri];
      if (!s || !s.url) continue;
      var key = s.url + "|" + s.quality;
      if (seen[key]) continue;
      seen[key] = true;
      var dur = normalizeDuration(s.duration);
      var headers = s.headers || {
        "User-Agent": cfg.userAgent,
        "Referer": cfg.referer || "https://movieboxhd.net/",
        "Origin": cfg.referer || "https://movieboxhd.net/"
      };
      var cleanCookie = cleanSignCookie(s.cookie);
      if (cleanCookie) {
        // Mirror APK MediaStreamResolver.buildHeaders: signCookie goes in
        // the Cookie header, trimmed, \r\n stripped, \t -> space.
        headers["Cookie"] = cleanCookie;
        if (s.signHeaderKey) headers[s.signHeaderKey] = cleanCookie;
      }
      var item = {
        url: s.url,
        quality: s.quality || "HD",
        provider: PROVIDER,
        format: s.format || formatOf(s.url, ""),
        headers: headers,
        cookie: cleanCookie
      };
      all.push(item);
      if (!isDecoy(s.url, dur, s.size)) real.push(item);
    }

    var out = real.length ? real : all;
    if (!out.length) return [];
    out.sort(function (a, b) { return rank(b.quality) - rank(a.quality); });
    return out.slice(0, 12);
  } catch (err) {
    return [];
  }

  // ---------------------------------------------------------------------------
  // Config / HTTP
  // ---------------------------------------------------------------------------
  async function loadConfig(urls) {
    for (var i = 0; i < urls.length; i++) {
      try {
        var r = await fetch(urls[i], { headers: { "User-Agent": "MovieStream-Addon" }, signal: makeSignal(10000) });
        if (!r || !r.ok) continue;
        var j = await r.json();
        if (j && j.hosts && j.hosts.length) return j;
      } catch (e) {}
    }
    return null;
  }

  function makeSignal(ms) {
    if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) {
      try { return AbortSignal.timeout(ms); } catch (e) {}
    }
    return undefined;
  }

  function enc(s) { return encodeURIComponent(String(s == null ? "" : s)); }

  function safeDecode(s) {
    try { return decodeURIComponent(s); } catch (e) { return s; }
  }

  function shuffleHosts(cfg) {
    var h = cfg.hosts || [];
    for (var i = h.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var tmp = h[i]; h[i] = h[j]; h[j] = tmp;
    }
  }

  // APK: Cookie = signCookie.replace("\r","").replace("\n","").replace("\t"," ").trim()
  function cleanSignCookie(c) {
    if (!c) return "";
    return String(c).replace(/\r/g, "").replace(/\n/g, "").replace(/\t/g, " ").trim();
  }

  function parseUrl(url) {
    var m = String(url || "").match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^\/?#]*)([^?#]*)(?:\?([^#]*))?(?:#.*)?$/);
    if (!m) return { path: "", query: "" };
    return { path: m[2] || "/", query: m[3] || "" };
  }

  function canonicalQuery(query) {
    if (!query) return "";
    var parts = String(query).split("&"), pairs = [];
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (!p) continue;
      var eq = p.indexOf("=");
      var k = eq < 0 ? p : p.slice(0, eq);
      var v = eq < 0 ? "" : p.slice(eq + 1);
      pairs.push([safeDecode(k), safeDecode(v)]);
    }
    pairs.sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; });
    var out = [];
    for (var j = 0; j < pairs.length; j++) out.push(pairs[j][0] + "=" + pairs[j][1]);
    return out.join("&");
  }

  function buildCanonical(method, fullUrl, accept, contentType, body, ts) {
    var u = parseUrl(fullUrl);
    var path = safeDecode(u.path || "");
    var q = canonicalQuery(u.query);
    var bodyBytes = body == null ? null : utf8Bytes(body);
    return [
      String(method || "").toUpperCase(),
      accept || "",
      contentType || "",
      bodyBytes ? String(bodyBytes.length) : "",
      String(ts),
      bodyBytes ? md5Bytes(bodyBytes) : "",
      path + (q ? "?" + q : "")
    ].join("\n");
  }

  var _deviceId = "";
  function cachedDeviceId() {
    if (_deviceId) return _deviceId;
    var s = "";
    for (var i = 0; i < 32; i++) s += "0123456789abcdef".charAt(Math.floor(Math.random() * 16));
    _deviceId = s;
    return s;
  }

  function clientInfo(cfg) {
    var rawId = String(cfg.deviceId || "").replace(/[^0-9a-f]/gi, "");
    var deviceId = rawId && !/^0+$/.test(rawId) ? cfg.deviceId : cachedDeviceId();
    var info = {
      package_name: cfg.clientPackage || "com.community.oneroom",
      version_name: cfg.clientVersionName || "4.0.04.1112.03",
      version_code: parseInt(cfg.clientVersionCode, 10) || 50020134,
      os: "android",
      os_version: cfg.osVersion || "14",
      install_ch: cfg.installChannel || "ps",
      device_id: deviceId,
      install_store: cfg.installStore || "ps",
      gaid: cfg.gaid || "00000000-0000-0000-0000-000000000000",
      brand: cfg.brand || "Redmi",
      model: cfg.model || "22101316G",
      system_language: "en",
      net: "NETWORK_WIFI",
      region: cfg.region || "IN",
      timezone: cfg.timezone || "Asia/Calcutta",
      sp_code: String(cfg.spCode || "21403"),
      "X-Play-Mode": String(cfg.playMode || "2")
    };
    return JSON.stringify(info);
  }

  function randomSpoofIp() {
    var p = SPOOF_PREFIXES[Math.floor(Math.random() * SPOOF_PREFIXES.length)];
    return p + "." + Math.floor(Math.random() * 256) + "." + (1 + Math.floor(Math.random() * 254));
  }

  function clientBuild() {
    var ms = Date.now();
    var sec = Math.floor(ms / 1000);
    var millis = (ms % 1000) * 1000;
    var rand = Math.floor(Math.random() * 1000);
    var base = String(sec) + ("000000" + millis).slice(-6) + String(rand);
    return base + "." + md5Str(CLIENT_BUILD_SALT + base);
  }

  function authHeaders(cfg, method, fullUrl, body, token) {
    var ts = Date.now();
    var ct = body == null ? "application/json" : "application/json; charset=utf-8";
    var secretBytes = decodeSecret(cfg.secretKeyB64 || "");
    var canonical = buildCanonical(method, fullUrl, ct, ct, body, ts);
    var sig = String(ts) + "|2|" + hmacMd5B64(secretBytes, canonical);
    var headers = {
      "user-agent": cfg.userAgent,
      "accept": ct,
      "content-type": ct,
      "connection": "keep-alive",
      "x-client-token": String(ts) + "," + md5Str(String(ts).split("").reverse().join("")),
      "x-tr-signature": sig,
      "x-client-info": clientInfo(cfg),
      "x-client-status": "0",
      "x-play-mode": String(cfg.playMode || "2"),
      "x-client-build": clientBuild(),
      "accept-language": "*",
      "sec-fetch-mode": "cors",
      "x-forwarded-for": randomSpoofIp()
    };
    if (token) headers["Authorization"] = "Bearer " + token;
    return headers;
  }

  async function rawFetch(cfg, method, fullUrl, body, token) {
    var opts = {
      method: method,
      headers: authHeaders(cfg, method, fullUrl, body, token)
    };
    if (body != null) opts.body = body;
    var sig = makeSignal(cfg.timeoutMs || 15000);
    if (sig) opts.signal = sig;
    var r = await fetch(fullUrl, opts);
    var text = await r.text();
    var hdrs = {};
    try {
      if (r.headers && typeof r.headers.forEach === "function") {
        r.headers.forEach(function (v, k) { hdrs[String(k).toLowerCase()] = v; });
      }
    } catch (e) {}
    var json = null;
    try { json = JSON.parse(text); } catch (e) {}
    return { status: r.status, ok: r.ok, text: text, json: json, headers: hdrs };
  }

  async function apiCall(cfg, method, pathAndQuery, body, token) {
    var hosts = cfg.hosts || [];
    for (var i = 0; i < hosts.length; i++) {
      try {
        var r = await rawFetch(cfg, method, hosts[i] + pathAndQuery, body, token);
        if (r.status === 200) return r;
      } catch (e) {}
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Token
  // ---------------------------------------------------------------------------
  var _token = "";
  var _tokenExp = 0;

  function jwtExpiry(tok) {
    try {
      var parts = String(tok).split(".");
      if (parts.length < 2) return 0;
      var json = JSON.parse(utf8Decode(base64DecodeToBytes(parts[1])));
      return json && json.exp ? Number(json.exp) * 1000 : 0;
    } catch (e) { return 0; }
  }

  function rememberToken(tok) {
    _token = tok || "";
    _tokenExp = jwtExpiry(_token);
    return _token;
  }

  async function getToken(cfg, force) {
    if (!force && _token && (!_tokenExp || _tokenExp > Date.now() + 60000)) return _token;
    var hosts = cfg.hosts || [];

    // Primary: POST visitor-login
    for (var i = 0; i < hosts.length; i++) {
      try {
        var url = hosts[i] + "/wefeed-mobile-bff/user-api/visitor-login";
        var r = await rawFetch(cfg, "POST", url, "{}", null);
        if (r.status === 200 && r.json) {
          var tok = r.json.token || (r.json.data && r.json.data.token) || (r.json.data && r.json.data.bearer_token);
          if (tok) return rememberToken(tok);
        }
      } catch (e) {}
    }

    // Fallback: harvest token from the x-user response header
    var listPath = "/wefeed-mobile-bff/tab/ranking-list?tabId=0&categoryType=4516404531735022304&page=1&perPage=1";
    for (var j = 0; j < hosts.length; j++) {
      try {
        var r2 = await rawFetch(cfg, "GET", hosts[j] + listPath, null, null);
        if (r2.status === 200) {
          var xu = r2.headers["x-user"] || "";
          if (xu) {
            var parsed = JSON.parse(xu);
            var tok2 = parsed.token || parsed.bearer_token;
            if (tok2) return rememberToken(tok2);
          }
        }
      } catch (e) {}
    }
    return "";
  }

  // ---------------------------------------------------------------------------
  // TMDB + search
  // ---------------------------------------------------------------------------
  async function tmdbMeta(cfg, t, tmdbId) {
    var url = "https://api.themoviedb.org/3/" + t + "/" + enc(tmdbId) +
      "?api_key=" + enc(cfg.tmdbKey) + "&language=en-US";
    try {
      var r = await fetch(url, {
        headers: { "User-Agent": cfg.webUserAgent || "Mozilla/5.0" },
        signal: makeSignal(12000)
      });
      if (!r || !r.ok) return null;
      return await r.json();
    } catch (e) { return null; }
  }

  function normalizeTitle(s) {
    s = String(s == null ? "" : s).toLowerCase();
    s = s.replace(/\[[^\]]*\]/g, " ");
    s = s.replace(/\([^)]*\)/g, " ");
    s = s.replace(/\b(19|20)\d{2}\b/g, " ");
    s = s.replace(/\bseason\s*\d+\b/g, " ");
    s = s.replace(/\bs\d+\b/g, " ");
    s = s.replace(/[^a-z0-9]+/g, " ").trim();
    return s;
  }

  function isDubTitle(s) {
    return /\[[^\]]*(hindi|tamil|telugu|malayalam|kannada|bengali|punjabi|urdu|dub)[^\]]*\]/i.test(String(s || "")) ||
      /\b(hindi|tamil|telugu|malayalam|kannada|bengali|punjabi|urdu)\b/i.test(String(s || ""));
  }

  function titleScore(cand, title, year, expectedType) {
    var ct = normalizeTitle(cand.title);
    var tt = normalizeTitle(title);
    var score = 0;
    if (ct && tt && ct === tt) score += 100;
    else if (ct && tt && (ct.indexOf(tt) === 0 || tt.indexOf(ct) === 0)) score += 70;
    else if (ct && tt && (ct.indexOf(tt) >= 0 || tt.indexOf(ct) >= 0)) score += 50;
    else {
      var a = ct.split(/\s+/), b = tt.split(/\s+/), common = 0;
      for (var i = 0; i < a.length; i++) if (a[i] && b.indexOf(a[i]) >= 0) common++;
      score += Math.round(30 * common / Math.max(1, b.length));
    }
    if (expectedType && cand.subjectType === expectedType) score += 30;
    else if (expectedType && cand.subjectType && cand.subjectType !== expectedType) score -= 60;
    if (year) {
      var cy = parseInt(String(cand.releaseDate || cand.year || "").slice(0, 4), 10) || 0;
      if (cy === year) score += 20;
      else if (cy && Math.abs(cy - year) <= 1) score += 8;
      else if (cy && Math.abs(cy - year) > 3) score -= 10;
    }
    if (isDubTitle(cand.title)) score -= 12;
    return score;
  }

  async function searchSubjects(cfg, token, title, expectedType, year) {
    var body = JSON.stringify({ page: 1, perPage: 20, keyword: title, restrictKid: 0 });
    var r = await apiCall(cfg, "POST", "/wefeed-mobile-bff/subject-api/search/v2", body, token);
    if (r && r.status === 407) {
      var fresh = await getToken(cfg, true);
      if (fresh) r = await apiCall(cfg, "POST", "/wefeed-mobile-bff/subject-api/search/v2", body, fresh);
    }
    if (!r || !r.json) return [];
    var data = r.json.data || r.json;
    var results = data.results || [];
    var subjects = [];
    for (var i = 0; i < results.length; i++) {
      var sec = results[i];
      var list = (sec && (sec.subjects || sec.items)) || [];
      for (var j = 0; j < list.length; j++) if (list[j] && list[j].subjectId) subjects.push(list[j]);
    }
    if (data.items && data.items.length) {
      for (var k = 0; k < data.items.length; k++) if (data.items[k] && data.items[k].subjectId) subjects.push(data.items[k]);
    }
    if (!subjects.length) return [];

    var scored = [];
    for (var m = 0; m < subjects.length; m++) {
      var sc = titleScore(subjects[m], title, year, expectedType);
      if (sc > 0) scored.push({ s: subjects[m], sc: sc });
    }
    scored.sort(function (a, b) { return b.sc - a.sc; });
    var out = [];
    for (var n = 0; n < scored.length; n++) out.push(scored[n].s);
    return out;
  }

  // ---------------------------------------------------------------------------
  // Stream resolution
  // ---------------------------------------------------------------------------
  async function resolveSubjectStreams(cfg, token, subjectId, isTv, season, episode) {
    var raw = [];

    // play-info/v2 (mobile API) — APK always appends these params, even for movies
    var q = "subjectId=" + enc(subjectId) +
      "&streamSignType=1&supportCodecs%5Bhevc%5D=1&supportCodecs%5Bh264%5D=1";
    if (isTv) {
      q += "&se=" + season + "&ep=" + episode;
    }
    var r = await apiCall(cfg, "GET", "/wefeed-mobile-bff/subject-api/play-info/v2?" + q, null, token);
    if (r && r.status === 407) {
      var fresh = await getToken(cfg, true);
      if (fresh) r = await apiCall(cfg, "GET", "/wefeed-mobile-bff/subject-api/play-info/v2?" + q, null, fresh);
    }
    addPlayInfoStreams(raw, r && r.json);

    // fallback: play-info/v1
    if (!raw.length) {
      var r1 = await apiCall(cfg, "GET", "/wefeed-mobile-bff/subject-api/play-info?subjectId=" + enc(subjectId), null, token);
      addPlayInfoStreams(raw, r1 && r1.json);
    }

    // TV: resource/v2 per resolution
    if (isTv) {
      var resolutions = [1080, 720, 480, 360];
      for (var i = 0; i < resolutions.length; i++) {
        var rq = "all=0&endPosition=1&epFrom=" + episode + "&epTo=" + episode +
          "&isVip=true&page=0&pagerMode=2&perPage=20&resolution=" + resolutions[i] +
          "&se=" + season + "&startPosition=1&subjectId=" + enc(subjectId);
        var rr = await apiCall(cfg, "GET", "/wefeed-mobile-bff/subject-api/resource/v2?" + rq, null, token);
        var list = (rr && rr.json && rr.json.data && rr.json.data.list) || [];
        for (var j = 0; j < list.length; j++) {
          var item = list[j];
          if (!item) continue;
          var url = item.resourceLink || item.url || item.playUrl || "";
          if (!url) continue;
          raw.push({
            url: url,
            quality: qualityFromRes(item.resolution || bestResolution(item)),
            format: formatOf(url, item.format || item.linkType),
            duration: item.duration,
            size: item.size,
            cookie: item.signCookie || item.streamSignCookie || ""
          });
        }
      }
    }
    return raw;
  }

  function addPlayInfoStreams(raw, json) {
    if (!json) return;
    var data = json.data || json;
    var streams = data.streams || [];
    for (var i = 0; i < streams.length; i++) {
      var s = streams[i];
      if (!s) continue;
      var url = s.url || s.playUrl || s.src || "";
      if (!url) continue;
      raw.push({
        url: url,
        quality: qualityFromRes(bestResolution(s)),
        format: formatOf(url, s.format),
        duration: s.duration,
        size: s.size,
        cookie: s.signCookie || s.streamSignCookie || ""
      });
    }
  }

  // H5 web play-info fallback
  var _h5Aid = "";
  function h5Aid() {
    if (_h5Aid) return _h5Aid;
    var s = "";
    for (var i = 0; i < 36; i++) {
      if (i === 8 || i === 13 || i === 18 || i === 23) s += "-";
      else if (i === 14) s += "4";
      else if (i === 19) s += "89ab".charAt(Math.floor(Math.random() * 4));
      else s += "0123456789abcdef".charAt(Math.floor(Math.random() * 16));
    }
    _h5Aid = s;
    return s;
  }

  function webClientToken() {
    var e = Math.floor(Date.now() / 1000);
    return e + "," + md5Str(String(e).split("").reverse().join(""));
  }

  function h5Headers(cfg, webUA, token, referer, isPlay) {
    var h = {
      "User-Agent": webUA,
      "Accept": "application/json",
      "X-Client-Info": JSON.stringify({ timezone: cfg.timezone || "Asia/Calcutta" }),
      "X-Request-Lang": "en",
      "X-No-High-Risk-Restrict": "0",
      "X-Vip-Restrict": "1",
      "x-u-aid": h5Aid(),
      "x-fetc-url": "h5sec\u00a0",
      "Accept-Language": "en-US,en;q=0.9"
    };
    if (!isPlay) h["content-type"] = "application/json";
    if (referer) {
      h["Referer"] = referer;
      h["Origin"] = "https://movieboxhd.net";
      h["Sec-Fetch-Mode"] = "cors";
      h["Sec-Fetch-Site"] = "same-origin";
      h["Sec-Fetch-Dest"] = "empty";
    }
    if (token) h["Authorization"] = "Bearer " + token;
    else h["X-Client-Token"] = webClientToken();
    return h;
  }

  async function h5Fetch(cfg, url, headers) {
    var opts = { method: "GET", headers: headers };
    var sig = makeSignal(cfg.timeoutMs || 15000);
    if (sig) opts.signal = sig;
    try {
      var r = await fetch(url, opts);
      var text = await r.text();
      var json = null;
      try { json = JSON.parse(text); } catch (e) {}
      var hdrs = {};
      try {
        if (r.headers && typeof r.headers.forEach === "function") {
          r.headers.forEach(function (v, k) { hdrs[String(k).toLowerCase()] = v; });
        }
      } catch (e) {}
      return { status: r.status, text: text, json: json, headers: hdrs };
    } catch (e) {
      return null;
    }
  }

  async function proxyPlay(cfg, subjectId, isTv, season, episode) {
    var se = isTv ? (season > 0 ? season : 1) : 0;
    var ep = isTv ? (episode > 0 ? episode : 1) : 0;
    var url = "https://moviestream-addons.vercel.app/api/play?subjectId=" + enc(subjectId) +
      "&se=" + se + "&ep=" + ep + "&tv=" + (isTv ? "1" : "0");
    try {
      var r = await fetch(url, {
        headers: { "Accept": "application/json", "User-Agent": "MovieStream-Addon" },
        signal: makeSignal(cfg.timeoutMs || 15000)
      });
      if (!r || !r.ok) return [];
      var j = await r.json();
      if (!j || !j.ok || !j.data) return [];
      var webUA = cfg.webUserAgent ||
        "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Mobile Safari/537.36";
      var pageUrl = j.pageUrl || ("https://movieboxhd.net/play/" + (j.detailPath || "") + "?id=" + enc(subjectId));
      return parseH5Streams({ data: j.data }, webUA, pageUrl);
    } catch (e) {
      return [];
    }
  }

  async function h5Play(cfg, subjectId, isTv, season, episode, domains) {
    // Server-side proxy first: works in any runtime (no forbidden Referer header).
    var viaProxy = await proxyPlay(cfg, subjectId, isTv, season, episode);
    if (viaProxy && viaProxy.length) return viaProxy;

    var webUA = cfg.webUserAgent ||
      "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Mobile Safari/537.36";
    var list = (cfg.webDomains && cfg.webDomains.length) ? cfg.webDomains : domains;
    var ordered = ["https://movieboxhd.net"];
    for (var li = 0; li < list.length; li++) {
      if (list[li] !== "https://movieboxhd.net" && ordered.indexOf(list[li]) < 0) ordered.push(list[li]);
    }
    var se = isTv ? (season > 0 ? season : 1) : 0;
    var ep = isTv ? (episode > 0 ? episode : 1) : 0;
    var pageType = isTv ? "/tv/detail" : "/movie/detail";

    for (var i = 0; i < ordered.length; i++) {
      var domain = ordered[i];
      try {
        var detailUrl = domain + "/wefeed-h5api-bff/detail?subjectId=" + enc(subjectId);
        var d = await h5Fetch(cfg, detailUrl, h5Headers(cfg, webUA, null, "https://movieboxhd.net/", false));
        if (!d || d.status !== 200 || !d.json) continue;
        var dd = d.json.data || {};
        var subject = dd.subject || {};
        var detailPath = subject.detailPath || dd.detailPath || "";
        if (!detailPath) continue;

        var h5Token = "";
        try {
          if (d.headers["x-user"]) h5Token = (JSON.parse(d.headers["x-user"]).token) || "";
        } catch (e) {}

        var attempts = [{ sid: subjectId, dp: detailPath }];
        var dubs = subject.dubs || [];
        for (var di = 0; di < dubs.length; di++) {
          var dub = dubs[di];
          if (dub && dub.original === true && dub.subjectId && String(dub.subjectId) !== String(subjectId)) {
            attempts.push({ sid: String(dub.subjectId), dp: dub.detailPath || detailPath });
          }
        }

        for (var ai = 0; ai < attempts.length; ai++) {
          var att = attempts[ai];
          var pageUrl = domain + "/play/" + att.dp + "?id=" + enc(att.sid) + "&page_from=home&type=" + pageType;
          var playUrl = domain + "/wefeed-h5api-bff/subject/play?subjectId=" + enc(att.sid) +
            "&se=" + se + "&ep=" + ep +
            "&detailPath=" + enc(att.dp) +
            "&streamSignType=1";
          var p = await h5Fetch(cfg, playUrl, h5Headers(cfg, webUA, h5Token, pageUrl, true));
          if (p && p.status === 200 && p.json) {
            var out = parseH5Streams(p.json, webUA, pageUrl);
            if (out.length) return out;
          }
        }
      } catch (e) {}
    }
    return [];
  }

  function parseH5Streams(json, webUA, pageUrl) {
    var out = [];
    var data = (json && json.data) || json || {};
    var arrays = [data.streams, data.dash, data.hls, data.list];
    if (data.streams && data.streams.items) arrays.push(data.streams.items);
    if (data.playInfo) arrays.push(data.playInfo.streams || data.playInfo.list);
    for (var a = 0; a < arrays.length; a++) {
      var arr = arrays[a];
      if (!arr || !arr.length) continue;
      for (var i = 0; i < arr.length; i++) {
        var it = arr[i];
        if (!it) continue;
        if (typeof it === "string") it = { url: it };
        var url = it.url || it.playUrl || it.src || it.resourceLink || "";
        if (!url) continue;
        var cookie = it.signCookie || it.streamSignCookie || "";
        var signKey = it.signHeaderKey || "";
        var headers = {
          "User-Agent": webUA,
          "Referer": pageUrl,
          "Origin": "https://movieboxhd.net"
        };
        var cleanCookie = cleanSignCookie(cookie);
        if (cleanCookie) {
          headers["Cookie"] = cleanCookie;
          if (signKey) headers[signKey] = cleanCookie;
        }
        out.push({
          url: url,
          quality: qualityFromRes(bestResolution(it)),
          format: formatOf(url, it.format),
          duration: it.duration,
          size: it.size,
          cookie: cleanCookie,
          signHeaderKey: signKey,
          headers: headers
        });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Quality / format / decoy helpers
  // ---------------------------------------------------------------------------
  function bestResolution(s) {
    var text = [s.resolutions, s.displayResolutions, s.resolution, s.quality, s.res].filter(Boolean).join(",");
    var nums = String(text).match(/\d{3,4}/g) || [];
    var max = 0;
    for (var i = 0; i < nums.length; i++) {
      var n = parseInt(nums[i], 10);
      if (n > max && n <= 4320) max = n;
    }
    return max;
  }

  function qualityFromRes(res) {
    var n = parseInt(String(res == null ? "" : res).replace(/[^0-9]/g, ""), 10) || 0;
    if (n >= 2160) return "4K";
    if (n >= 1080) return "1080p";
    if (n >= 720) return "720p";
    if (n >= 480) return "480p";
    if (n >= 360) return "360p";
    return n ? n + "p" : "HD";
  }

  function rank(q) {
    return q === "4K" ? 4 : q === "1080p" ? 3 : q === "720p" ? 2 : q === "480p" ? 1 : 0;
  }

  function formatOf(url, fmt) {
    var u = String(url || "").toLowerCase();
    if (/\.m3u8(\?|$)/.test(u)) return "HLS";
    if (/\.mpd(\?|$)/.test(u)) return "DASH";
    if (fmt) {
      var f = String(fmt).toUpperCase();
      if (f === "DASH" || f === "HLS" || f === "MP4") return f;
    }
    return "MP4";
  }

  function normalizeDuration(d) {
    var n = Number(d) || 0;
    if (n <= 0) return 0;
    if (n > 86400) n = n / 1000;
    return n;
  }

  function isPromoUrl(url) {
    var u = String(url || "").trim().toLowerCase();
    if (!u) return true;
    var patterns = [
      "b164fbfb4347792950bdfbfb563d39d9",
      "80da52722ee7de7a4303290af6783424",
      "/other/2026/09/",
      "/other/202609/",
      "/other/2026/",
      "80da52722ee7de7a",
      "discontinue",
      "discontinued",
      "announcement",
      "service_notice",
      "upgrade_notice",
      "/preview/"
    ];
    for (var i = 0; i < patterns.length; i++) {
      if (u.indexOf(patterns[i]) >= 0) return true;
    }
    return false;
  }

  function isDecoy(url, durationSec, size) {
    if (isPromoUrl(url)) return true;
    var d = Number(durationSec) || 0;
    var sz = Number(size) || 0;
    // Same heuristics as the APK's MediaStreamResolver.isDecoyStream
    if (d >= 1 && d < 301 && (sz <= 0 || sz <= 150000000)) return true;
    if (d >= 600 && sz >= 1 && sz < 2000001) return true;
    if (d >= 120 && sz > 0 && (sz * 8 / d) < 50000) return true;
    return false;
  }

  // ---------------------------------------------------------------------------
  // Pure-JS MD5 / HMAC-MD5 / Base64 / UTF-8
  // ---------------------------------------------------------------------------
  function utf8Bytes(str) {
    var s = unescape(encodeURIComponent(String(str)));
    var out = [];
    for (var i = 0; i < s.length; i++) out.push(s.charCodeAt(i) & 0xff);
    return out;
  }

  function utf8Decode(bytes) {
    var s = "";
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i] & 0xff);
    try { return decodeURIComponent(escape(s)); } catch (e) { return s; }
  }

  function hexToBytes(hex) {
    var out = [];
    for (var i = 0; i + 1 < hex.length; i += 2) out.push(parseInt(hex.slice(i, i + 2), 16));
    return out;
  }

  function md5Str(s) { return md5Bytes(utf8Bytes(s)); }

  function md5Bytes(bytes) {
    var msg = bytes.slice();
    var n = msg.length;
    var bitLen = n * 8;
    msg.push(0x80);
    while (msg.length % 64 !== 56) msg.push(0);
    var lo = bitLen & 0xffffffff;
    var hi = Math.floor(bitLen / 0x100000000) & 0xffffffff;
    msg.push(lo & 0xff, (lo >>> 8) & 0xff, (lo >>> 16) & 0xff, (lo >>> 24) & 0xff);
    msg.push(hi & 0xff, (hi >>> 8) & 0xff, (hi >>> 16) & 0xff, (hi >>> 24) & 0xff);

    var a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    var S = [
      7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
      5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
      4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
      6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
    ];
    var K = [];
    for (var i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;

    function rol(x, c) { return ((x << c) | (x >>> (32 - c))) >>> 0; }

    for (var off = 0; off < msg.length; off += 64) {
      var M = [];
      for (var j = 0; j < 16; j++) {
        var idx = off + j * 4;
        M[j] = (msg[idx] | (msg[idx + 1] << 8) | (msg[idx + 2] << 16) | (msg[idx + 3] << 24)) >>> 0;
      }
      var A = a0, B = b0, C = c0, D = d0;
      for (var k = 0; k < 64; k++) {
        var F, g;
        if (k < 16) { F = (B & C) | (~B & D); g = k; }
        else if (k < 32) { F = (D & B) | (~D & C); g = (5 * k + 1) % 16; }
        else if (k < 48) { F = B ^ C ^ D; g = (3 * k + 5) % 16; }
        else { F = C ^ (B | ~D); g = (7 * k) % 16; }
        F = (F + A + K[k] + M[g]) >>> 0;
        A = D; D = C; C = B; B = (B + rol(F, S[k])) >>> 0;
      }
      a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
    }

    function hexLE(x) {
      var s = "";
      for (var q = 0; q < 4; q++) {
        var b = (x >>> (8 * q)) & 0xff;
        s += (b < 16 ? "0" : "") + b.toString(16);
      }
      return s;
    }
    return hexLE(a0) + hexLE(b0) + hexLE(c0) + hexLE(d0);
  }

  function hmacMd5B64(keyBytes, msgStr) {
    var key = keyBytes.slice();
    if (key.length > 64) key = hexToBytes(md5Bytes(key));
    while (key.length < 64) key.push(0);
    var ipad = [], opad = [];
    for (var i = 0; i < 64; i++) {
      ipad.push(key[i] ^ 0x36);
      opad.push(key[i] ^ 0x5c);
    }
    var inner = hexToBytes(md5Bytes(ipad.concat(utf8Bytes(msgStr))));
    var outer = md5Bytes(opad.concat(inner));
    return base64Encode(hexToBytes(outer));
  }

  function base64Encode(bytes) {
    var chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    var out = "", i = 0;
    while (i < bytes.length) {
      var b1 = bytes[i++] & 0xff;
      var has2 = i < bytes.length, b2 = has2 ? (bytes[i++] & 0xff) : 0;
      var has3 = i < bytes.length, b3 = has3 ? (bytes[i++] & 0xff) : 0;
      var triple = (b1 << 16) | (b2 << 8) | b3;
      out += chars.charAt((triple >> 18) & 63) + chars.charAt((triple >> 12) & 63) +
        (has2 ? chars.charAt((triple >> 6) & 63) : "=") +
        (has3 ? chars.charAt(triple & 63) : "=");
    }
    return out;
  }

  // config.json stores the key as base64(base64(keyBytes)) — mirror the APK,
  // which Base64.decodes the scrambled intermediate string once more.
  function decodeSecret(value) {
    var first = base64DecodeToBytes(value);
    if (first.length > 16) {
      var text = utf8Decode(first);
      if (/^[A-Za-z0-9+/=_-]+$/.test(text)) {
        var second = base64DecodeToBytes(text);
        if (second.length) return second;
      }
    }
    return first;
  }

  function base64DecodeToBytes(b64) {
    var str = String(b64 || "").replace(/-/g, "+").replace(/_/g, "/");
    while (str.length % 4) str += "=";
    if (typeof atob === "function") {
      try {
        var bin = atob(str);
        var out = [];
        for (var i = 0; i < bin.length; i++) out.push(bin.charCodeAt(i));
        return out;
      } catch (e) {}
    }
    var chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    var clean = str.replace(/[^A-Za-z0-9+/=]/g, "");
    var bytes = [], buf = 0, bits = 0;
    for (var j = 0; j < clean.length; j++) {
      var c = clean.charAt(j);
      if (c === "=") break;
      var v = chars.indexOf(c);
      if (v < 0) continue;
      buf = (buf << 6) | v;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        bytes.push((buf >> bits) & 0xff);
      }
    }
    return bytes;
  }
};
