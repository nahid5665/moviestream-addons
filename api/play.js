// Vercel serverless proxy for the MovieBox H5 play API.
// The H5 API requires a browser Referer plus the exact "x-fetc-url: h5sec\u00a0"
// (NBSP) header; doing it server-side keeps the addon working inside runtimes
// where Referer/Origin are forbidden fetch headers.
const crypto = require("crypto");

const UA = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Mobile Safari/537.36";
const H5_HOST = "https://movieboxhd.net";
const H5_FALLBACK_HOSTS = ["https://h5-api.aoneroom.com"];

function md5(s) {
  return crypto.createHash("md5").update(s).digest("hex");
}

function webClientToken() {
  const e = Math.floor(Date.now() / 1000);
  return e + "," + md5(String(e).split("").reverse().join(""));
}

function newAid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
    const r = Math.random() * 16 | 0;
    return (c === "x" ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

function h5Headers(token, referer, isPlay, aid) {
  const h = {
    "User-Agent": UA,
    "Accept": "application/json",
    "X-Client-Info": JSON.stringify({ timezone: "Asia/Calcutta" }),
    "X-Request-Lang": "en",
    "X-No-High-Risk-Restrict": "0",
    "X-Vip-Restrict": "1",
    "x-u-aid": aid,
    "x-fetc-url": "h5sec\u00a0",
    "Accept-Language": "en-US,en;q=0.9"
  };
  if (!isPlay) h["content-type"] = "application/json";
  if (referer) {
    h["Referer"] = referer;
    h["Origin"] = H5_HOST;
    h["Sec-Fetch-Mode"] = "cors";
    h["Sec-Fetch-Site"] = "same-origin";
    h["Sec-Fetch-Dest"] = "empty";
  }
  if (token) h["Authorization"] = "Bearer " + token;
  else h["X-Client-Token"] = webClientToken();
  return h;
}

async function h5Fetch(url, headers) {
  const ctrl = new AbortController();
  const timer = setTimeout(function () { ctrl.abort(); }, 15000);
  try {
    const r = await fetch(url, { method: "GET", headers: headers, signal: ctrl.signal });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) {}
    const hdrs = {};
    try { r.headers.forEach(function (v, k) { hdrs[String(k).toLowerCase()] = v; }); } catch (e) {}
    return { status: r.status, text: text, json: json, headers: hdrs };
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function resolveOnHost(host, subjectId, isTv, se, ep, aid) {
  const detailUrl = host + "/wefeed-h5api-bff/detail?subjectId=" + encodeURIComponent(subjectId);
  const d = await h5Fetch(detailUrl, h5Headers(null, H5_HOST + "/", false, aid));
  if (!d || d.status !== 200 || !d.json) return null;
  const dd = d.json.data || {};
  const subject = dd.subject || {};
  const detailPath = subject.detailPath || dd.detailPath || "";
  if (!detailPath) return null;

  let h5Token = "";
  try {
    if (d.headers["x-user"]) h5Token = JSON.parse(d.headers["x-user"]).token || "";
  } catch (e) {}

  const attempts = [{ sid: subjectId, dp: detailPath }];
  const dubs = subject.dubs || [];
  for (let i = 0; i < dubs.length; i++) {
    const dub = dubs[i];
    if (dub && dub.original === true && dub.subjectId && String(dub.subjectId) !== String(subjectId)) {
      attempts.push({ sid: String(dub.subjectId), dp: dub.detailPath || detailPath });
    }
  }

  const pageType = isTv ? "/tv/detail" : "/movie/detail";
  for (let a = 0; a < attempts.length; a++) {
    const att = attempts[a];
    const pageUrl = H5_HOST + "/play/" + att.dp + "?id=" + encodeURIComponent(att.sid) + "&page_from=home&type=" + pageType;
    const playUrl = host + "/wefeed-h5api-bff/subject/play?subjectId=" + encodeURIComponent(att.sid) +
      "&se=" + se + "&ep=" + ep +
      "&detailPath=" + encodeURIComponent(att.dp) +
      "&streamSignType=1";
    const p = await h5Fetch(playUrl, h5Headers(h5Token, pageUrl, true, aid));
    if (!p || p.status !== 200 || !p.json || !p.json.data) continue;
    const data = p.json.data;
    const has = (data.streams && data.streams.length) || (data.dash && data.dash.length) || (data.hls && data.hls.length);
    if (has) {
      return {
        subjectId: att.sid,
        detailPath: att.dp,
        pageUrl: pageUrl,
        data: data
      };
    }
  }
  return null;
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") { res.statusCode = 204; res.end(); return; }

  let q = req.query || {};
  if (!q.subjectId) {
    try {
      const u = new URL(req.url, "https://moviestream-addons.vercel.app");
      q = {};
      u.searchParams.forEach(function (v, k) { q[k] = v; });
    } catch (e) {}
  }

  const subjectId = String(q.subjectId || "").trim();
  if (!subjectId) {
    res.statusCode = 400;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ ok: false, error: "subjectId required" }));
    return;
  }

  const isTv = String(q.tv || q.isTv || "0") === "1" || String(q.type || "") === "tv";
  let se = parseInt(q.se, 10);
  let ep = parseInt(q.ep, 10);
  if (!(se >= 0)) se = isTv ? 1 : 0;
  if (!(ep >= 0)) ep = isTv ? 1 : 0;
  if (!isTv) { se = 0; ep = 0; }

  const aid = newAid();
  const hosts = [H5_HOST].concat(H5_FALLBACK_HOSTS);
  let result = null;
  for (let i = 0; i < hosts.length && !result; i++) {
    try {
      result = await resolveOnHost(hosts[i], subjectId, isTv, se, ep, aid);
    } catch (e) {}
  }

  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json");
  if (!result) {
    res.end(JSON.stringify({ ok: false, error: "no streams" }));
    return;
  }
  res.end(JSON.stringify({
    ok: true,
    subjectId: result.subjectId,
    detailPath: result.detailPath,
    pageUrl: result.pageUrl,
    data: result.data
  }));
};
