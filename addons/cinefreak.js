/*
 * CineFreak addon for MovieStream / StreamBD
 * Source: https://cinefreak.net/
 *
 * Contract:
 *   module.exports = async function(type, tmdbId, season, episode)
 *   -> [{ url, quality, provider, format, headers, cookie }]
 *
 * What happens at play time:
 *   1. TMDB -> title, year (and season air year for TV).
 *   2. CineFreak search-api.php -> best matching post.
 *   3. Post page -> PLAY_API key, dataset, episode source key (m / e0_0).
 *   4. Vercel relay (/api/cf*) gets a vidzer player ticket, resolves its
 *      encrypted source list, and returns direct MKV URLs for every quality.
 *      The relay only performs the small API/decrypt handshake (no video
 *      proxying). Several Vercel regions are tried because CineFreak's
 *      no-Turnstile fallback quota is per egress IP.
 *   5. Addon returns the direct URLs with the headers the media worker needs.
 *
 * The media worker rejects a request when "Sec-Fetch-Site: cross-site" is
 * paired with "Sec-Fetch-Dest: video" (that combination is what broke the
 * old addon: HTTP 403 "This video link only works in the player..."). It also
 * rejects requests with no fetch-destination header. The headers below are
 * the minimal set verified live with ffprobe/ffmpeg on 480p, 720p and 1080p.
 */

var JAR = ""; // short-lived (3 h) CineFreak visitor cookie echoed by the relay
var RELAY_BASE = "https://moviestream-addons.vercel.app";
var RELAYS = ["cf-in", "cf-sg", "cf-jp", "cf-eu", "cf-usw", "cf-au", "cf-br", "cf"];
var BASES = ["https://cinefreak.net", "https://cinefreak.ca", "https://cinefreak.co", "https://cinefreak.ch"];
var VIDZER = "https://vidzer.me";
var TMDB_KEY = "b911e74a3d17f8b87b908346ee2881ab";
var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
var PROVIDER = "CineFreak";

var MEDIA_HEADERS = {
  "User-Agent": UA,
  "Accept": "*/*",
  "Origin": VIDZER,
  "Referer": VIDZER + "/",
  "Sec-Fetch-Dest": "video",
  "Sec-Fetch-Mode": "no-cors"
};

var DBG = !!(typeof globalThis !== "undefined" && globalThis.__CF_DEBUG);
function dbg() {
  if (!DBG) return;
  try { console.error.apply(console, ["[cinefreak]"].concat(Array.prototype.slice.call(arguments))); } catch (e) {}
}

function makeSignal(ms) {
  if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) {
    try { return AbortSignal.timeout(ms); } catch (e) {}
  }
  return undefined;
}

async function httpGet(url, headers, timeoutMs) {
  var h = { "User-Agent": UA };
  if (headers) for (var k in headers) h[k] = headers[k];
  var opts = { headers: h };
  var s = makeSignal(timeoutMs || 15000);
  if (s) opts.signal = s;
  return await fetch(url, opts);
}

async function getText(url, headers, timeoutMs) {
  var r = await httpGet(url, headers, timeoutMs);
  if (!r || !r.ok) throw new Error("HTTP " + (r ? r.status : "?"));
  return await r.text();
}

async function getJson(url, headers, timeoutMs) {
  return JSON.parse(await getText(url, headers, timeoutMs));
}

function norm(s) {
  return String(s || "").toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function qualityRank(q) {
  var t = String(q || "").toLowerCase();
  if (/2160|4k|uhd/.test(t)) return 4;
  if (/1080/.test(t)) return 3;
  if (/720/.test(t)) return 2;
  if (/480/.test(t)) return 1;
  return 0;
}

// Extract a JSON object assigned to `const dataset = {...}` / `const DIRECT = {...}`.
// String-aware brace matching (the objects contain braces/escapes inside strings).
function extractJsonObject(html, name) {
  if (!html) return null;
  var re = new RegExp("(?:const|let|var)\\s+" + name + "\\s*=\\s*");
  var m = re.exec(html);
  var from = 0;
  if (m) from = m.index + m[0].length;
  else {
    var i = html.indexOf(name + " =");
    if (i < 0) return null;
    from = i + name.length + 2;
  }
  var start = html.indexOf("{", from);
  if (start < 0 || start - from > 20) return null;
  var depth = 0, inStr = false, quote = "", esc = false;
  for (var j = start; j < html.length; j++) {
    var ch = html.charAt(j);
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === quote) inStr = false;
      continue;
    }
    if (ch === '"' || ch === "'") { inStr = true; quote = ch; }
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(html.slice(start, j + 1)); } catch (e) { return null; }
      }
    }
  }
  return null;
}

function playKeyFromHtml(html) {
  if (!html) return "";
  var m = html.match(/wp-json\\?\/cf\\?\/v1\\?\/pl\\?\/([A-Za-z0-9_-]{20,160})/);
  if (!m) m = html.match(/PLAY_API\s*=\s*["']([^"']+)["']/);
  if (!m) return "";
  var raw = String(m[1]).replace(/\\\//g, "/");
  return raw.split("/").pop();
}

function yearOf(s) {
  var m = String(s || "").match(/\b(19\d\d|20\d\d)\b/);
  return m ? parseInt(m[1], 10) : 0;
}

function seasonNumbersIn(text) {
  var s = " " + norm(text) + " ";
  var out = [];
  var re = /\b(?:season|series)\s*0?(\d{1,2})\b/g, m;
  while ((m = re.exec(s))) out.push(parseInt(m[1], 10));
  return out;
}

function allYearsIn(text) {
  var s = String(text || ""), out = [], m;
  var re = /\b(19\d\d|20\d\d)\b/g;
  while ((m = re.exec(s))) out.push(parseInt(m[1], 10));
  return out;
}

// Score a search-api result against the requested title/type/year/season.
function candidateScore(cand, ctx) {
  var ct = norm(cand.t || "");
  var nt = ctx.normTitle;
  var cat = String(cand.c || "").toLowerCase();
  var score = 0;

  if (ct === nt) score += 90;
  else if (ct.indexOf(nt + " ") === 0) score += 80;
  else if (ct.indexOf(nt) >= 0) score += 50;
  else {
    // partial token coverage (helps when the site adds/removes a subtitle word)
    var toks = nt.split(" ").filter(function (x) { return x.length > 1; });
    var hit = 0;
    for (var i = 0; i < toks.length; i++) if (ct.indexOf(toks[i]) >= 0) hit++;
    var cov = toks.length ? hit / toks.length : 0;
    if (cov >= 0.7) score += Math.round(35 * cov);
    else return -100;
  }

  var years = allYearsIn(ct);
  var seriesLike = /series|season\s*\d|episode|episodes/.test(ct) || /web.?series/.test(cat);
  if (ctx.isTv) {
    if (seriesLike) score += 15;
    if (/movies?\b|films?\b/.test(cat) && !/series/.test(cat + " " + ct)) score -= 35;
    var sn = seasonNumbersIn(ct);
    if (sn.length) {
      if (sn.indexOf(ctx.season) >= 0) score += 55;
      else score -= 55;
    } else if (ctx.season === 1) score += 5;
    if (ctx.seasonYear && years.indexOf(ctx.seasonYear) >= 0) score += 25;
    else if (ctx.year && years.indexOf(ctx.year) >= 0) score += (ctx.season === 1 ? 18 : 6);
  } else {
    if (seriesLike) score -= 55;
    else if (/movie|film|bluray|web.?dl|hdrip|dvdrip|hd.?cam/.test(ct + " " + cat)) score += 15;
    if (ctx.year && years.indexOf(ctx.year) >= 0) score += 30;
    else if (ctx.year && years.length) score -= 22;
  }
  return score;
}

// Pick the ep source key for a TV season/episode from the post's dataset.
// Returns { ep, pack } or null when the post does not contain that season/episode.
function pickEpisodeSource(dataset, season, episode) {
  if (!dataset || !Array.isArray(dataset.seasons)) return null;
  var map = [];
  for (var i = 0; i < dataset.seasons.length; i++) {
    var so = dataset.seasons[i] || {};
    var name = String(so.season_name || so.name || so.title || "");
    var nm = name.match(/(\d{1,2})/);
    var num = nm ? parseInt(nm[1], 10) : (i + 1);
    map.push({ num: num, obj: so });
  }
  var exact = [];
  for (var j = 0; j < map.length; j++) if (map[j].num === season) exact.push(map[j].obj);
  if (!exact.length) return null;

  var rangeMatch = null;
  for (var s = 0; s < exact.length; s++) {
    var so2 = exact[s];
    var eps = so2.episodes || so2.eps || [];
    // pass 1: an entry for exactly this episode
    for (var e = 0; e < eps.length; e++) {
      var ep = eps[e] || {};
      var epnum = String(ep.ep_num || ep.num || ep.episode || "");
      if (!ep.sources) continue;
      var single = null;
      if (/^\s*0*\d+\s*$/.test(epnum)) single = parseInt(epnum.replace(/^0+/, ""), 10);
      else {
        var mm = epnum.match(/^\s*(?:e|ep)?\s*0*(\d+)\s*$/i);
        if (mm) single = parseInt(mm[1], 10);
      }
      if (single === episode) return { ep: String(ep.sources), pack: epnum || String(episode) };
    }
    // pass 2: a pack range that covers this episode (e.g. "01-07")
    for (var e2 = 0; e2 < eps.length; e2++) {
      var ep2 = eps[e2] || {};
      if (!ep2.sources) continue;
      var epnum2 = String(ep2.ep_num || ep2.num || ep2.episode || "");
      var rm = epnum2.match(/(\d+)\s*[-–]\s*(\d+)/);
      if (rm) {
        var lo = parseInt(rm[1], 10), hi = parseInt(rm[2], 10);
        if (episode >= lo && episode <= hi) { rangeMatch = { ep: String(ep2.sources), pack: epnum2 }; break; }
      }
    }
    if (rangeMatch) return rangeMatch;
  }
  return null;
}

async function callRelay(endpoint, params) {
  var q = [];
  for (var k in params) if (params[k] !== undefined && params[k] !== null && params[k] !== "") q.push(encodeURIComponent(k) + "=" + encodeURIComponent(params[k]));
  var r = await httpGet(RELAY_BASE + "/api/" + endpoint + "?" + q.join("&"), null, 28000);
  if (!r || !r.ok) throw new Error("relay HTTP " + (r ? r.status : "?"));
  return await r.json();
}

async function resolveStreams(base, key, ep, ref) {
  var last = null;
  for (var i = 0; i < RELAYS.length; i++) {
    var name = RELAYS[i];
    try {
      var params = { base: base, key: key, ep: ep, ref: ref };
      if (JAR) params.jar = JAR;
      var j = await callRelay(name, params);
      if (j && j.jar) JAR = j.jar;
      dbg("relay " + name + " ->", j && j.state, "streams", j && j.streams ? j.streams.length : 0, j && j.error ? j.error : "");
      if (j && j.state === "ready" && Array.isArray(j.streams) && j.streams.length) return j.streams;
      last = j && (j.state || j.error);
      if (j && (j.state === "limited" || j.need === "ts" || j.state === "resolve_failed")) continue;
      if (j && (j.state === "unavailable" || j.state === "error")) break;
    } catch (e) {
      dbg("relay " + name + " ERR", String(e && e.message || e).slice(0, 100));
      last = "relay_error";
    }
  }
  dbg("relay exhausted, last:", last);
  return [];
}

async function searchCandidates(base, queries) {
  var out = [], seen = {};
  for (var i = 0; i < queries.length; i++) {
    var q = queries[i];
    if (!q) continue;
    try {
      var data = await getJson(base + "/search-api.php?q=" + encodeURIComponent(q), null, 12000);
      var arr = (data && data.results) || [];
      for (var j = 0; j < arr.length; j++) {
        var it = arr[j];
        if (!it || !it.l || !it.t) continue;
        var l = String(it.l).replace(/^\/+|\/+$/g, "");
        if (!l || seen[l]) continue;
        seen[l] = true;
        out.push({ t: String(it.t), l: l, c: String(it.c || ""), q: String(it.q || "") });
      }
    } catch (e) { /* try the next query */ }
  }
  return out;
}

module.exports = async function (type, tmdbId, season, episode) {
  try {
    var t = String(type || "").toLowerCase();
    if (t === "series") t = "tv";
    if (t !== "movie" && t !== "tv") return [];
    var isTv = t === "tv";
    var tmdb = String(tmdbId == null ? "" : tmdbId).replace(/^tmdb:/i, "").replace(/[^0-9]/g, "");
    if (!tmdb) return [];
    season = parseInt(season, 10); if (!(season > 0)) season = isTv ? 1 : 0;
    episode = parseInt(episode, 10); if (!(episode > 0)) episode = isTv ? 1 : 0;

    // 1. TMDB metadata
    var meta = null;
    try {
      meta = await getJson("https://api.themoviedb.org/3/" + t + "/" + tmdb +
        "?api_key=" + encodeURIComponent(TMDB_KEY) + "&language=en-US", null, 12000);
    } catch (e) { meta = null; }
    if (!meta) { dbg("no TMDB metadata"); return []; }
    var title = isTv ? (meta.name || meta.original_name) : (meta.title || meta.original_title);
    var origTitle = isTv ? meta.original_name : meta.original_title;
    var date = isTv ? meta.first_air_date : meta.release_date;
    var year = parseInt(String(date || "").slice(0, 4), 10) || 0;
    if (!title) return [];

    // Optional: season air year (e.g. Wednesday S2 = 2025, while the show began 2022)
    var seasonYear = 0;
    if (isTv) {
      try {
        var sm = await getJson("https://api.themoviedb.org/3/tv/" + tmdb + "/season/" + season +
          "?api_key=" + encodeURIComponent(TMDB_KEY) + "&language=en-US", null, 10000);
        seasonYear = parseInt(String((sm && sm.air_date) || "").slice(0, 4), 10) || 0;
      } catch (e) { seasonYear = 0; }
    }
    dbg("meta", title, year, isTv ? ("S" + season + " year=" + seasonYear) : "");

    // 2. Search queries
    var queries = [], seenQ = {};
    function addQ(q) {
      q = String(q || "").replace(/\s+/g, " ").trim();
      var k = q.toLowerCase();
      if (q && !seenQ[k]) { seenQ[k] = true; queries.push(q); }
    }
    if (isTv) {
      addQ(title + " Season " + season);
      if (seasonYear) addQ(title + " " + seasonYear);
      if (origTitle && origTitle !== title) addQ(origTitle + " Season " + season);
      addQ(title + " " + year);
      addQ(title);
    } else {
      if (year) addQ(title + " " + year);
      addQ(title);
      if (origTitle && origTitle !== title) {
        if (year) addQ(origTitle + " " + year);
        addQ(origTitle);
      }
    }
    // Keep initial request count modest: the first query is usually decisive.
    queries = queries.slice(0, 4);

    var ctx = {
      isTv: isTv, season: season, year: year, seasonYear: seasonYear,
      normTitle: norm(title), origNorm: norm(origTitle || "")
    };

    // 3. Try mirrors; on each, rank results, then inspect candidate posts.
    for (var bi = 0; bi < BASES.length; bi++) {
      var base = BASES[bi];
      var cands = [];
      try { cands = await searchCandidates(base, queries); } catch (e) { cands = []; }
      if (!cands.length) { dbg("no search results on", base); continue; }

      var scored = [];
      for (var ci = 0; ci < cands.length; ci++) {
        var c = cands[ci];
        var sc = candidateScore(c, ctx);
        // Also score against the original title; keep the better of the two.
        if (origTitle && origTitle !== title) {
          var altCtx = { isTv: isTv, season: season, year: year, seasonYear: seasonYear, normTitle: norm(origTitle) };
          sc = Math.max(sc, candidateScore(c, altCtx));
        }
        if (sc >= 35) scored.push({ c: c, score: sc });
      }
      scored.sort(function (a, b) { return b.score - a.score; });
      dbg("search", base, "queries", queries.length, "unique", cands.length, "shortlist", scored.slice(0, 4).map(function (x) { return x.score + ":" + x.c.l.slice(0, 40); }).join(" | "));
      if (!scored.length) continue;

      var best = null;
      var tried = 0;
      for (var si = 0; si < scored.length && tried < 6; si++) {
        var item = scored[si];
        // Do not chase a result that is much weaker than the top one.
        if (best && item.score + 25 < best.total) break;
        tried++;
        var postUrl = base + "/" + item.c.l.replace(/^\/+/, "") + "/";
        var html = "";
        try { html = await getText(postUrl, { "Accept": "text/html" }, 16000); } catch (e) { continue; }
        var key = playKeyFromHtml(html);
        if (!key) { dbg("skip (no player key)", item.c.l.slice(0, 50)); continue; } // legacy / download-only post
        var dataset = extractJsonObject(html, "dataset") || {};
        var epInfo = null;
        if (isTv) {
          epInfo = pickEpisodeSource(dataset, season, episode);
          if (!epInfo) { dbg("skip (season/episode not in dataset)", item.c.l.slice(0, 50), "S" + season + "E" + episode); continue; }
        } else {
          if (String(dataset.type || "").toLowerCase() === "series") { dbg("skip (series post for movie)", item.c.l.slice(0, 50)); continue; }
          epInfo = { ep: String(dataset.sources || "m"), pack: "" };
        }
        var total = item.score + (isTv ? 35 : 12) + (key ? 5 : 0);
        dbg("candidate", total, item.c.l.slice(0, 60), "ep=" + epInfo.ep, epInfo.pack ? "pack=" + epInfo.pack : "");
        if (!best || total > best.total) {
          best = { total: total, base: base, postUrl: postUrl, key: key, ep: epInfo.ep, slug: item.c.l, pack: epInfo.pack };
        }
        if (total >= 115) break; // strong, dataset-confirmed match
      }

      if (best) {
        dbg("selected", best.slug.slice(0, 70), "ep", best.ep, "score", best.total);
        var streams = await resolveStreams(best.base, best.key, best.ep, best.postUrl);
        if (!streams.length) return [];
        var out = [], seenUrl = {};
        for (var x = 0; x < streams.length; x++) {
          var s = streams[x];
          if (!s || !s.url || seenUrl[s.url]) continue;
          seenUrl[s.url] = true;
          out.push({
            url: s.url,
            quality: s.quality || "HD",
            provider: PROVIDER,
            format: s.format || "MKV",
            headers: MEDIA_HEADERS,
            cookie: ""
          });
        }
        out.sort(function (a, b) { return qualityRank(b.quality) - qualityRank(a.quality); });
        dbg("returning", out.length, "stream(s)", out.map(function (z) { return z.quality; }).join(","));
        return out;
      }
    }
    dbg("no playable match");
    return [];
  } catch (err) {
    dbg("fatal", String(err && err.message || err).slice(0, 200));
    return [];
  }
};
