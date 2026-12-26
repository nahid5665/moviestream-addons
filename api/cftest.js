// Temporary diagnostic endpoint (delete after use).
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
module.exports = async function handler(req, res) {
  const out = {};
  try {
    const ipr = await fetch("https://api.ipify.org?format=json");
    out.ip = await ipr.text();
  } catch (e) { out.ipErr = String(e.message || e); }
  const cases = [
    ["net none", "https://cinefreak.net/wp-json/cf/v1/pl/_1JzbLlnwk1DGWMKdr5OivW67ZN8nUp2YNw5WJm3Q25lrQ", { op: "play", ep: "m", tsfb: "none" }],
    ["ca none", "https://cinefreak.ca/wp-json/cf/v1/pl/mydoq_OzDVefjXp2QHksTa5AXYlfh5eKkXSHVL9q24Ghig", { op: "play", ep: "m", tsfb: "none" }],
    ["ca 1", "https://cinefreak.ca/wp-json/cf/v1/pl/mydoq_OzDVefjXp2QHksTa5AXYlfh5eKkXSHVL9q24Ghig", { op: "play", ep: "m", tsfb: "1" }],
  ];
  out.results = [];
  for (const [name, url, fields] of cases) {
    try {
      const origin = new URL(url).origin;
      const r = await fetch(url, {
        method: "POST",
        headers: { "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json", "Origin": origin, "Referer": origin + "/" },
        body: new URLSearchParams(fields).toString(),
      });
      out.results.push([name, r.status, await r.text()]);
    } catch (e) { out.results.push([name, "ERR", String(e.message || e)]); }
  }
  res.setHeader("Cache-Control", "no-store");
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(out));
};
