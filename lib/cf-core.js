// CineFreak ticket relay.
//
// CineFreak's play endpoint normally requires a Cloudflare Turnstile token.
// Its own site also has an "unsupported browser" fallback (tsfb) that gives a
// short-lived visitor session (HttpOnly cookie) and a vidzer player ticket.
// That fallback is limited per egress IP. A home connection often has no
// quota left, while Vercel's serverless egress gets its own allocation.
//
// This relay asks CineFreak for the ticket, keeps the visitor cookie in a
// warm-instance jar (the caller may also echo it back as `jar`), and returns
// only { state, url } to the addon. It never proxies video bytes.

const crypto = require("crypto");

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const ALLOWED_BASES = /^https:\/\/(?:cinefreak\.(?:net|ca|co|ch)|(?:www\.)?cinefreak\.(?:net|ca|co|ch)|new\d+\.cinefreak\.link|cinecloud\.(?:top|site))$/i;

const jars = (globalThis.__CF_TICKET_JARS = globalThis.__CF_TICKET_JARS || new Map());

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function setCookiesOf(res) {
  try {
    if (res.headers && typeof res.headers.getSetCookie === "function") {
      const arr = res.headers.getSetCookie();
      if (arr && arr.length) return arr;
    }
  } catch (e) {}
  const raw = (res.headers && res.headers.get("set-cookie")) || "";
  return raw ? raw.split(/,(?=\s*[^;,=\s]+=)/) : [];
}

// Merge Set-Cookie lines into a "name=value; name2=value2" request cookie.
// An empty value or Max-Age=0 deletes that name.
function mergeCookies(existing, setCookies) {
  const map = new Map();
  String(existing || "").split(";").forEach(function (part) {
    const i = part.indexOf("=");
    if (i > 0) map.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  });
  for (const sc of setCookies || []) {
    const first = String(sc || "").split(";")[0];
    const i = first.indexOf("=");
    if (i <= 0) continue;
    const name = first.slice(0, i).trim();
    const value = first.slice(i + 1).trim();
    const expired = /max-age\s*=\s*0\b/i.test(sc) || /expires\s*=\s*thu,\s*01\s*jan\s*1970/i.test(sc);
    if (!value || expired) map.delete(name);
    else map.set(name, value);
  }
  return Array.from(map.entries()).map(function (kv) { return kv[0] + "=" + kv[1]; }).join("; ");
}

async function callPlay(base, key, ep, ref, opts) {
  const url = base + "/wp-json/cf/v1/pl/" + encodeURIComponent(key);
  const body = new URLSearchParams();
  body.set("op", opts.op || "play");
  if (opts.ep || ep) body.set("ep", opts.ep || ep);
  if (opts.ts) body.set("ts", opts.ts);
  if (opts.tsfb) body.set("tsfb", opts.tsfb);
  if (opts.q) body.set("q", opts.q);

  // Keep this request shape identical to the site's own fallback path. In
  // particular the fallback is expected to come from the site origin, not
  // from the post URL: weird Referer values can make it answer 404
  // "unavailable" even though the title is streamable.
  const headers = {
    "User-Agent": UA,
    "Content-Type": "application/x-www-form-urlencoded",
    "Accept": "application/json",
    "Origin": base,
    "Referer": opts.referer || (base + "/")
  };
  if (opts.cookie) headers["Cookie"] = opts.cookie;

  try {
    const res = await fetch(url, { method: "POST", headers: headers, body: body.toString() });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) {}
    const setCookies = setCookiesOf(res);
    return {
      status: res.status,
      json: json,
      text: text.slice(0, 300),
      setCookies: setCookies,
      cookie: mergeCookies(opts.cookie || "", setCookies)
    };
  } catch (e) {
    return { status: 0, json: null, text: String((e && e.message) || e).slice(0, 160), setCookies: [], cookie: opts.cookie || "" };
  }
}

function b64urlToBuffer(s) {
  s = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return Buffer.from(s.replace(/[^A-Za-z0-9+/=]/g, ""), "base64");
}

function qualityRank(q) {
  const t = String(q || "").toLowerCase();
  if (/2160|4k|uhd/.test(t)) return 4;
  if (/1080/.test(t)) return 3;
  if (/720/.test(t)) return 2;
  if (/480/.test(t)) return 1;
  return 0;
}

// Resolve a vidzer.me/w/<ticket> page to its decrypted direct MKV URLs.
//   /w/ page -> o.qk + o.apiUrl
//   GET /q/<token>?k=..&f=2 (Referer = /w/ URL) -> "key.<iv>.<ciphertext+tag>"
//   key = b64url(reverse(qk)), AES-256-GCM(iv = first 12 bytes)
//   JSON -> resolutions[] { quality, url }
async function resolveVidzer(ticketUrl, siteBase) {
  let wUrl = String(ticketUrl || "");
  if (!/^https:\/\/(?:vidzer\.me|www\.vidzer\.me)\/w\/[A-Za-z0-9_-]+/i.test(wUrl)) {
    throw new Error("unsupported ticket host");
  }
  const hdr = { "User-Agent": UA, "Accept": "text/html,application/xhtml+xml", "Referer": (siteBase || "https://cinefreak.net") + "/" };
  const wr = await fetch(wUrl, { headers: hdr, redirect: "follow" });
  if (!wr.ok) throw new Error("/w/ HTTP " + wr.status);
  const html = await wr.text();
  const qkM = html.match(/qk:\s*"([^"]+)"/);
  const apiM = html.match(/apiUrl:\s*"([^"]+)"/);
  if (!qkM || !apiM) throw new Error("/w/ config missing");
  const qk = qkM[1];
  const apiUrl = apiM[1];
  const fullApi = /^https?:\/\//i.test(apiUrl) ? apiUrl : ("https://vidzer.me" + (apiUrl.charAt(0) === "/" ? "" : "/") + apiUrl);
  if (!/^https:\/\/vidzer\.me\//i.test(fullApi)) throw new Error("unexpected apiUrl");

  const qr = await fetch(fullApi, {
    headers: { "User-Agent": UA, "Accept": "application/json", "Referer": wr.url || wUrl }
  });
  const text = (await qr.text()).trim();
  if (!qr.ok) throw new Error("/q/ HTTP " + qr.status);
  const parts = text.split(".");
  if (parts.length < 2) throw new Error("/q/ bad payload");
  const payload = parts[parts.length - 1];
  const pb = b64urlToBuffer(payload);
  if (pb.length < 12 + 16 + 1) throw new Error("/q/ payload too short");
  const iv = pb.subarray(0, 12);
  const tag = pb.subarray(pb.length - 16);
  const ct = pb.subarray(12, pb.length - 16);
  const key = b64urlToBuffer(qk.split("").reverse().join(""));
  if (key.length !== 32) throw new Error("bad decryption key");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
  const data = JSON.parse(pt.toString("utf8"));

  const out = [];
  const seen = new Set();
  function add(url, quality) {
    if (!url || typeof url !== "string" || !/^https:\/\//i.test(url) || seen.has(url)) return;
    seen.add(url);
    out.push({ url: url, quality: String(quality || "HD"), format: /\.m3u8(?:\?|$)/i.test(url) ? "HLS" : "MKV" });
  }
  if (Array.isArray(data.resolutions)) {
    for (const r of data.resolutions) if (r && r.url) add(r.url, r.quality || "HD");
  }
  if (!out.length && data.videoUrl) add(data.videoUrl, "HD");
  if (data.videoUrl) {
    // Some payloads only carry videoUrl; add it as a fallback if it is a new URL.
    if (!seen.has(data.videoUrl)) add(data.videoUrl, "Auto");
  }
  out.sort(function (a, b) { return qualityRank(b.quality) - qualityRank(a.quality); });
  if (!out.length) throw new Error("no playable URLs in payload");
  return out;
}

function json(res, status, obj) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.end(JSON.stringify(obj));
}

async function handle(req, res) {
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    return res.end();
  }

  const q = req.query || {};
  const base = String(q.base || "").replace(/\/+$/, "");
  const key = String(q.key || "");
  const ep = String(q.ep || "m");
  const ref = String(q.ref || (base + "/"));
  const debug = q.debug === "1";
  const clientJar = String(q.jar || "").slice(0, 3000);
  const ts = String(q.ts || "").slice(0, 4000);

  if (!ALLOWED_BASES.test(base)) return json(res, 400, { error: "base not allowed" });
  if (!/^[A-Za-z0-9_-]{20,160}$/.test(key)) return json(res, 400, { error: "bad key" });
  if (!/^[A-Za-z0-9_]{1,40}$/.test(ep)) return json(res, 400, { error: "bad ep" });
  let refOrigin = "";
  try { refOrigin = new URL(ref).origin; } catch (e) {}
  if (refOrigin !== base) return json(res, 400, { error: "bad ref" });

  const jarKey = base + "|" + key;
  let jar = clientJar || jars.get(jarKey) || "";
  const trace = [];

  async function attempt(label, opts) {
    let r = await callPlay(base, key, ep, ref, Object.assign({ cookie: jar, referer: ref }, opts));
    if (r.status === 404 && r.json && r.json.state === "unavailable") {
      // A stale fallback cookie / mismatched Referer can yield 404. Retry
      // once with the canonical site-origin Referer and the fresh cookie.
      if (debug) trace.push({ label: label + "-first", status: r.status, state: r.json && r.json.state, setCookie: r.setCookies.length });
      const r2 = await callPlay(base, key, ep, ref, Object.assign({ cookie: r.cookie || jar }, opts, { referer: base + "/" }));
      if (r2.cookie) { jar = r2.cookie; jars.set(jarKey, jar); }
      if (r2.status !== 404) r = r2;
      else if (debug) trace.push({ label: label + "-retry", status: r2.status, state: r2.json && r2.json.state, setCookie: r2.setCookies.length });
    }
    const ready = r.status === 200 && r.json && r.json.state === "ready" && r.json.url;
    if (r.cookie) { jar = r.cookie; jars.set(jarKey, jar); }
    trace.push({
      label: label,
      status: r.status,
      need: r.json && r.json.need,
      state: r.json && r.json.state,
      setCookie: r.setCookies.length,
      body: r.text.slice(0, 110)
    });
    return { ready: !!ready, url: ready ? String(r.json.url) : "", json: r.json, status: r.status };
  }

  let result = null;

  // 1) Existing visitor session: play without any fallback token.
  if (jar) {
    const a = await attempt("jar", {});
    if (a.ready) result = a;
    else if (a.status !== 401 && a.json && (a.json.state || a.json.need)) {
      // e.g. uploading / unavailable / limited: a real answer, don't burn quota.
      return json(res, 200, { state: a.json.state || "need", need: a.json.need, jar: jar || undefined, trace: debug ? trace : undefined });
    }
  }

  // 2) Optional Turnstile token supplied by the caller (e.g. from a solver).
  if (!result && ts) {
    const a = await attempt("ts", { ts: ts, referer: base + "/" });
    if (a.ready) result = a;
  }

  // 3) Site fallback (limited per IP; a successful call issues the visitor cookie).
  // Use the canonical site-origin Referer here, exactly like the site fallback.
  if (!result) {
    for (const fb of ["none", "1"]) {
      const a = await attempt("tsfb=" + fb, { tsfb: fb, referer: base + "/" });
      if (a.ready) { result = a; break; }
      // 401 {need:"ts"} means the fallback has no quota for this egress IP.
      // A state other than 401 is a real answer, so stop early.
      if (a.status !== 401) break;
      if (fb === "none") await sleep(350);
    }
  }

  if (result && result.ready) {
    const payload = { state: "ready", jar: jar, trace: debug ? trace : undefined };
    if (q.resolve === "0") {
      payload.url = result.url;
      return json(res, 200, payload);
    }
    try {
      payload.streams = await resolveVidzer(result.url, base);
      return json(res, 200, payload);
    } catch (e) {
      payload.state = "resolve_failed";
      payload.error = String((e && e.message) || e).slice(0, 160);
      if (debug) payload.url = result.url;
      return json(res, 200, payload);
    }
  }

  const last = trace[trace.length - 1] || {};
  return json(res, 200, {
    state: (last.need === "ts") ? "limited" : (last.state || "error"),
    need: last.need || undefined,
    jar: jar || undefined,
    trace: debug ? trace : undefined
  });
}

module.exports = { handle: handle, _mergeCookies: mergeCookies, _resolveVidzer: resolveVidzer };
