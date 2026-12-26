// Vercel serverless proxy + decryptor for streambox.one's encrypted HLS.
//
// The real streambox player does NOT play the public "<gw>/stream/<id>" or
// "<gw>/hls/<id>/master.m3u8" playlists (those are decoys with scrambled TS).
// It runs a session handshake with the media gateway:
//   POST <gw>/c                -> {c, b}                (challenge)
//   p = wasm_solve(c + "|" + m + "|" + s, b)
//   POST <gw>/t {m,c,p,s}      -> {u, i, k, e} + cookie jx=...
//   GET  <u> (cookie + Origin) -> base64 master playlist
// and decrypts every "/i/<token>" resource with a WebAssembly stream cipher
// keyed by k (32 bytes) + the resource basename (no extension).
//
// This function performs that handshake, decrypts playlists (master, variant,
// audio) and fMP4 segments, and rewrites playlist URLs back through itself so
// that mpv/ffmpeg can play the stream natively. Entry:
//   /api/sb/p.m3u8?gw=<gateway>&m=<source id>
// Resource URLs handed to the player (extension-ed paths so ffmpeg's HLS
// demuxer accepts them; vercel.json rewrites /api/sb/* -> /api/sb):
//   /api/sb/p.m3u8?u=<worker /i/ playlist url>&k=<key b64url>&c=<cookie>
//   /api/sb/s.mp4?u=<worker /i/ segment/map url>&k=<key b64url>&c=<cookie>
//
// The WebAssembly module below is the cipher/PoW routine from the public
// streambox player (exports: buf, seedOf, open, solve, memory).

const WASM_B64 = "AGFzbQEAAAABGQRgAX8Bf2ACf38Bf2ADf39/AGADf39/AX8DBQQAAQIDBQMBAAAGGgV/AUEAC38BQQALfwFBAAt/AUEAC38BQQALBygFA2J1ZgAABnNlZWRPZgABBG9wZW4AAgVzb2x2ZQADBm1lbW9yeQIACvoIBCMBAX8gAEH/hwRqQRB2IgA/ACIBSgRAIAAgAWtAABoLQYAIC14BAn9BxbvyiHghAgNAIAEgA0oEQCACIAAgA2otAABzQZODgAhsIQIgA0EBaiEDDAELCyACQZXTx94FcyIAIABBD3ZzQe347OACbCIAIABBDHZzIgBBufPd8XkgABsL3wQBBX8gAkEddiEGIAFBAnYhBSACJAADQCADIAVJBEAgBkEDRiAGQQFGcgRAIwBBjczlAGxB3+a74wNqJAAFIAZBBkYEQCMAQbWc6QpsQQFqJAAFIAZBBEYEQCMAIwBBBXRzJAAjACMAQRF2cyQAIwAjAEENdHMkAAUgBkEHRgRAIwAjAEEGdHMkACMAIwBBFXZzJAAjACMAQQd0cyQABSMAIwBBDXRzJAAjACMAQRF2cyQAIwAjAEEFdHMkAAsLCwsgACADQQJ0aiICAn8gAigCACEHIwAhAgJAAkACQAJAAkACQAJAAkAgBg4HAAECAwQFBgcLIAIgB3MMBwsgByACawwGCyACIAcgAkEbdiICQQEgAht4cwwFCyACIAdzIgJBgP6DeHFBCHcgAkH/gfwHcUEIeHIMBAsgByACQbHz3fF5bHMMAwsgByADQeuUr694bGsgAnMMAgsgAiAHc0F/cwwBCyACIAdzQQd4CzYCACADQQFqIQMMAQsLIAFBA3EEQCAGQQNGIAZBAUZyBEAjAEGNzOUAbEHf5rvjA2okAAUgBkEGRgRAIwBBtZzpCmxBAWokAAUgBkEERgRAIwAjAEEFdHMkACMAIwBBEXZzJAAjACMAQQ10cyQABSAGQQdGBEAjACMAQQZ0cyQAIwAjAEEVdnMkACMAIwBBB3RzJAAFIwAjAEENdHMkACMAIwBBEXZzJAAjACMAQQV0cyQACwsLCyMAIQIDQCAEIAFBA3FJBEAgACAFQQJ0IARqaiIDIAMtAAAgAiAEQQN0dnM6AAAgBEEBaiEEDAELCwsLkwMBA38DQEGWpY7PeyQBQeuUr694JAJBhJOTp30kA0Gv1tO+AiQEQQAhAwNAIAEgA0oEQCAAIANqLQAAIgUjAXNBk4OACGwkASMCIAVqQeuUr694bCMBQQ12cyQCIAVBr9bTvgJsIwMjAnNBBXdqJAMjASMEIwNzQbHP2bIBbGokBCADQQFqIQMMAQsLQQAhAwNAIANBBEkEQCAEIANBA3R2Qf8BcSIFIwFzQZODgAhsJAEjAiAFakHrlK+veGwjAUENdnMkAiAFQa/W074CbCMDIwJzQQV3aiQDIwEjBCMDc0Gxz9myAWxqJAQgA0EBaiEDDAELC0EAIQMDQCADQQRJBEAjASMEQQt3cyQBIwEjAUEQdnNB65Svr3hsJAEjASMDIwJBB3ZzcyQBIwEgA3NBk4OACGwkASMCIANqQeuUr694bCMBQQ12cyQCIANBr9bTvgJsIwMjAnNBBXdqJAMjASMEIwNzQbHP2bIBbGokBCADQQFqIQMMAQsLIwFBICACa3YEQCAEQQFqIQQMAQsLIAQL";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SB_ORIGIN = "https://streambox.one";
const SB_REFERER = "https://streambox.one/";
const WORKER_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.workers\.dev$/i;

let wasmExports = null;
function getWasm() {
  if (!wasmExports) {
    const mod = new WebAssembly.Module(Buffer.from(WASM_B64, "base64"));
    wasmExports = new WebAssembly.Instance(mod, {}).exports;
  }
  return wasmExports;
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function b64ToBytes(s) {
  s = String(s == null ? "" : s).replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return Buffer.from(s, "base64");
}

function resourceName(url) {
  let p = String(url || "");
  const qi = p.search(/[?#]/);
  if (qi >= 0) p = p.slice(0, qi);
  return p.slice(p.lastIndexOf("/") + 1).replace(/\.\w+$/, "");
}

// In-place decryption, mirroring the player's _0x4ef110:
// memory[ptr..] = key || name; seed = seedOf(ptr, key.length+name.length);
// memory[ptr+512..] = data; open(ptr+512, len, seed); result at ptr+512.
function wasmDecrypt(key, name, data) {
  if (!data || !data.length) return Buffer.alloc(0);
  const w = getWasm();
  const nameBuf = Buffer.from(name, "utf8");
  const ptr = w.buf(512 + data.length) >>> 0;
  let mem = new Uint8Array(w.memory.buffer);
  mem.set(key, ptr);
  mem.set(nameBuf, ptr + key.length);
  const seed = w.seedOf(ptr, key.length + nameBuf.length) >>> 0;
  mem = new Uint8Array(w.memory.buffer);
  mem.set(data, ptr + 512);
  w.open(ptr + 512, data.length, seed);
  return Buffer.from(new Uint8Array(w.memory.buffer, ptr + 512, data.length));
}

function decryptTextResource(key, url, raw) {
  const b64 = raw.toString("latin1").trim();
  return wasmDecrypt(key, resourceName(url), b64ToBytes(b64)).toString("utf8");
}

// Binary resources (segments, init maps) carry a small header: either a JPEG
// (FF D8 ... FF D9) or a "*/\n" marker before the encrypted payload.
function decryptBinaryResource(key, url, raw) {
  const len = raw.length;
  let off = 0;
  if (len >= 2 && raw[0] === 0xff && raw[1] === 0xd8) {
    for (off = 2; off < len - 1; off++) {
      if (raw[off] === 0xff && raw[off + 1] === 0xd9) break;
    }
    off += 2;
  } else {
    for (off = 0; off < len - 2; off++) {
      if (raw[off] === 0x2a && raw[off + 1] === 0x2f && raw[off + 2] === 0x0a) break;
    }
    off += 3;
  }
  if (off > len) off = len;
  return wasmDecrypt(key, resourceName(url), raw.subarray(off));
}

function isProbablyTextResource(raw, contentType) {
  const ct = String(contentType || "").toLowerCase();
  if (ct.indexOf("text/plain") >= 0 || ct.indexOf("mpegurl") >= 0) return true;
  if (ct.indexOf("image/") >= 0 || ct.indexOf("video/") >= 0 || ct.indexOf("octet-stream") >= 0) return false;
  if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xd8) return false;
  const n = Math.min(raw.length, 64);
  if (!n) return false;
  let ok = 0;
  for (let i = 0; i < n; i++) {
    const c = raw[i];
    if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) ||
        c === 43 || c === 47 || c === 61 || c === 45 || c === 95 || c === 10 || c === 13) ok++;
  }
  return ok / n > 0.95;
}

function isAllowedWorkerBase(gw) {
  try {
    const u = new URL(gw);
    return u.protocol === "https:" && WORKER_HOST_RE.test(u.hostname) && (u.pathname === "/" || u.pathname === "");
  } catch (e) { return false; }
}

function isAllowedWorkerResource(u) {
  try {
    const x = new URL(u);
    return x.protocol === "https:" && WORKER_HOST_RE.test(x.hostname) && x.pathname.indexOf("/i/") === 0;
  } catch (e) { return false; }
}

function sbHeaders(extra) {
  const h = {
    "User-Agent": UA,
    "Origin": SB_ORIGIN,
    "Referer": SB_REFERER,
    "Accept": "*/*"
  };
  if (extra) for (const k in extra) h[k] = extra[k];
  return h;
}

async function fetchWithTimeout(url, opts, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, ms || 20000);
  try {
    return await fetch(url, Object.assign({}, opts, { signal: ctrl.signal, redirect: "follow" }));
  } finally {
    clearTimeout(timer);
  }
}

function readSetCookies(headers) {
  if (headers && typeof headers.getSetCookie === "function") {
    try {
      const arr = headers.getSetCookie();
      if (arr && arr.length) return arr;
    } catch (e) {}
  }
  const raw = (headers && headers.get("set-cookie")) || "";
  return raw ? raw.split(/,(?=\s*[^;,=\s]+=)/) : [];
}

// /c -> wasm PoW solve -> /t. Returns {u, k, cookie, e}.
async function createStreamboxSession(gw, m) {
  const base = String(gw).replace(/\/+$/, "");
  let lastErr = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const cRes = await fetchWithTimeout(base + "/c", {
        method: "POST",
        headers: sbHeaders()
      }, 12000);
      if (!cRes.ok) throw new Error("/c HTTP " + cRes.status);
      const cj = await cRes.json();
      if (!cj || !cj.c) throw new Error("/c bad json");

      const w = getWasm();
      const input = Buffer.from(cj.c + "|" + m + "|ok", "utf8");
      const ptr = w.buf(input.length) >>> 0;
      new Uint8Array(w.memory.buffer).set(input, ptr);
      const p = String(w.solve(ptr, input.length, cj.b) >>> 0);

      const body = new URLSearchParams({ m: m, c: cj.c, p: p, s: "ok" }).toString();
      const tRes = await fetchWithTimeout(base + "/t", {
        method: "POST",
        headers: sbHeaders({ "Content-Type": "application/x-www-form-urlencoded" }),
        body: body
      }, 12000);
      if (!tRes.ok) throw new Error("/t HTTP " + tRes.status);
      const cookie = readSetCookies(tRes.headers)
        .map(function (c) { return String(c).split(";")[0]; })
        .filter(Boolean)
        .join("; ");
      const tj = await tRes.json();
      if (!tj || !tj.u || !tj.k) throw new Error("/t bad json");
      return { u: String(tj.u), k: String(tj.k), cookie: cookie, e: tj.e };
    } catch (e) {
      lastErr = String((e && e.message) || e);
      if (attempt < 2) await sleep(350 + attempt * 350);
    }
  }
  throw new Error("session failed: " + lastErr);
}

function proxyPathFor(absUrl) {
  let path = "";
  try { path = new URL(absUrl).pathname.toLowerCase(); } catch (e) {}
  if (/\.txt$/.test(path)) return "/api/sb/p.m3u8";
  if (/\.ts$/.test(path)) return "/api/sb/s.ts";
  return "/api/sb/s.mp4";
}

function proxifyUrl(rawUri, baseUrl, keyStr, cookie, origin) {
  let abs;
  try { abs = new URL(rawUri, baseUrl).toString(); } catch (e) { return rawUri; }
  if (!isAllowedWorkerResource(abs)) return abs;
  return origin + proxyPathFor(abs) + "?u=" + encodeURIComponent(abs) +
    "&k=" + encodeURIComponent(keyStr) +
    "&c=" + encodeURIComponent(cookie);
}

// Reduce the master playlist to one program: highest-bandwidth video variant
// plus its default audio rendition. ffmpeg's HLS demuxer probes every program
// in a master, which wastes requests and emits spurious probe warnings.
function selectBestProgram(masterText) {
  const lines = String(masterText).replace(/^\uFEFF/, "").split(/\r?\n/);
  const head = [];
  const audioByGroup = {};
  const streams = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    if (t.indexOf("#EXT-X-MEDIA:") === 0) {
      if (/TYPE=AUDIO/.test(t)) {
        const gm = t.match(/GROUP-ID="([^"]*)"/);
        const group = gm ? gm[1] : "";
        if (!audioByGroup[group]) audioByGroup[group] = [];
        audioByGroup[group].push(t);
      }
      continue;
    }
    if (t.indexOf("#EXT-X-STREAM-INF:") === 0) {
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      if (j < lines.length && !lines[j].trim().startsWith("#")) {
        const bwM = t.match(/BANDWIDTH=(\d+)/);
        const audM = t.match(/AUDIO="([^"]*)"/);
        streams.push({
          inf: t,
          uri: lines[j].trim(),
          bw: bwM ? parseInt(bwM[1], 10) : 0,
          audio: audM ? audM[1] : ""
        });
        i = j;
      }
      continue;
    }
    if (t === "#EXTM3U" || t.indexOf("#EXT-X-VERSION") === 0 || t.indexOf("#EXT-X-INDEPENDENT-SEGMENTS") === 0) {
      head.push(t);
    }
  }
  if (!streams.length) return masterText;
  streams.sort(function (a, b) { return b.bw - a.bw; });
  const best = streams[0];
  const out = ["#EXTM3U"];
  for (let h = 0; h < head.length; h++) if (head[h] !== "#EXTM3U") out.push(head[h]);
  const cands = audioByGroup[best.audio] || [];
  if (cands.length) {
    let pick = cands[0];
    for (let c = 0; c < cands.length; c++) {
      if (/DEFAULT=YES/.test(cands[c])) { pick = cands[c]; break; }
    }
    out.push(pick);
  }
  out.push(best.inf, best.uri);
  return out.join("\n") + "\n";
}

function rewritePlaylist(text, baseUrl, keyStr, cookie, origin) {
  const lines = String(text).replace(/^\uFEFF/, "").split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();
    if (!t) { out.push(line); continue; }
    if (t.charAt(0) === "#") {
      out.push(line.replace(/URI="([^"]+)"/g, function (m, uri) {
        return 'URI="' + proxifyUrl(uri, baseUrl, keyStr, cookie, origin) + '"';
      }));
    } else {
      out.push(proxifyUrl(t, baseUrl, keyStr, cookie, origin));
    }
  }
  return out.join("\n");
}

function parseQuery(req) {
  const out = {};
  try {
    const u = new URL(req.url || "/", "http://local");
    u.searchParams.forEach(function (v, k) { out[k] = v; });
  } catch (e) {}
  if (req.query && typeof req.query === "object") {
    for (const k in req.query) {
      const v = req.query[k];
      out[k] = Array.isArray(v) ? v[0] : v;
    }
  }
  return out;
}

function baseOrigin(req) {
  const h = req.headers || {};
  let host = h["x-forwarded-host"] || h.host || "moviestream-addons.vercel.app";
  let proto = h["x-forwarded-proto"] || "";
  host = String(Array.isArray(host) ? host[0] : host).split(",")[0].trim();
  proto = String(Array.isArray(proto) ? proto[0] : proto).split(",")[0].trim().toLowerCase();
  if (proto !== "http" && proto !== "https") {
    proto = /^(localhost|127\.|\[::1\]|192\.168\.|10\.)/.test(host) ? "http" : "https";
  }
  return proto + "://" + host;
}

function sendText(res, status, msg) {
  res.statusCode = status;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(String(msg));
}

// Stream larger bodies with multiple writes: Vercel's 4.5 MB function response
// limit does not apply to streamed responses.
function sendBuf(res, req, status, headers, buf) {
  res.statusCode = status;
  res.setHeader("Cache-Control", "no-store");
  for (const k in headers) res.setHeader(k, headers[k]);
  if (req.method === "HEAD") {
    res.setHeader("Content-Length", String(buf.length));
    res.end();
    return;
  }
  const CHUNK = 256 * 1024;
  if (buf.length <= CHUNK) {
    res.end(buf);
    return;
  }
  let off = 0;
  function pump() {
    while (off < buf.length) {
      const end = Math.min(off + CHUNK, buf.length);
      const chunk = buf.subarray(off, end);
      off = end;
      if (off >= buf.length) { res.end(chunk); return; }
      if (!res.write(chunk)) { res.once("drain", pump); return; }
    }
  }
  pump();
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") { res.statusCode = 204; res.end(); return; }

  const q = parseQuery(req);
  const origin = baseOrigin(req);

  try {
    // Resource path: decrypt one /i/ playlist or segment.
    if (q.u) {
      const keyStr = String(q.k || "").trim();
      const cookie = String(q.c || "").trim();
      const u = String(q.u || "").trim();
      const key = b64ToBytes(keyStr);
      if (key.length !== 32 || !isAllowedWorkerResource(u) || !/^[A-Za-z0-9_=.%\- ;]{0,300}$/.test(cookie)) {
        return sendText(res, 400, "bad request");
      }
      const r = await fetchWithTimeout(u, {
        headers: sbHeaders({ "Cookie": cookie, "Sec-Fetch-Dest": "video" })
      }, 25000);
      if (!r.ok) {
        let detail = "";
        try { detail = (await r.text()).slice(0, 80); } catch (e) {}
        return sendText(res, 502, "upstream " + r.status + " " + detail);
      }
      const raw = Buffer.from(await r.arrayBuffer());
      const ct = r.headers.get("content-type") || "";
      if (isProbablyTextResource(raw, ct)) {
        const text = decryptTextResource(key, u, raw);
        if (text.replace(/^\uFEFF/, "").trimStart().indexOf("#EXTM3U") === 0) {
          const rewritten = rewritePlaylist(text, u, keyStr, cookie, origin);
          return sendBuf(res, req, 200, { "Content-Type": "application/vnd.apple.mpegurl" }, Buffer.from(rewritten, "utf8"));
        }
        return sendBuf(res, req, 200, { "Content-Type": "text/plain; charset=utf-8" }, Buffer.from(text, "utf8"));
      }
      const plain = decryptBinaryResource(key, u, raw);
      const outCt = (plain.length >= 1 && plain[0] === 0x47) ? "video/mp2t" : "video/mp4";
      return sendBuf(res, req, 200, { "Content-Type": outCt }, plain);
    }

    // Entry path: create a session and return the decrypted master playlist.
    const gw = String(q.gw || "").trim();
    const m = String(q.m || "").trim();
    if (!isAllowedWorkerBase(gw) || !/^[A-Za-z0-9._-]{1,64}$/.test(m)) {
      return sendText(res, 400, "gw and m required");
    }
    const sess = await createStreamboxSession(gw, m);
    const key = b64ToBytes(sess.k);
    if (key.length !== 32) return sendText(res, 502, "bad key");

    const r = await fetchWithTimeout(sess.u, {
      headers: sbHeaders({ "Cookie": sess.cookie, "Sec-Fetch-Dest": "video" })
    }, 20000);
    if (!r.ok) {
      let detail = "";
      try { detail = (await r.text()).slice(0, 80); } catch (e) {}
      return sendText(res, 502, "upstream " + r.status + " " + detail);
    }
    const raw = Buffer.from(await r.arrayBuffer());
    const text = decryptTextResource(key, sess.u, raw);
    if (text.replace(/^\uFEFF/, "").trimStart().indexOf("#EXTM3U") !== 0) {
      return sendText(res, 502, "bad playlist");
    }
    const masterText = selectBestProgram(text);
    const rewritten = rewritePlaylist(masterText, sess.u, sess.k, sess.cookie, origin);
    return sendBuf(res, req, 200, { "Content-Type": "application/vnd.apple.mpegurl" }, Buffer.from(rewritten, "utf8"));
  } catch (e) {
    return sendText(res, 502, "sb proxy error: " + String((e && e.message) || e).slice(0, 160));
  }
};
