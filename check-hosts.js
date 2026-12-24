// Daily cron: probe all MovieBox hosts, write status.json (auto-committed by CI).
const cfg = require("./config.json");
(async () => {
  const out = [];
  for (const h of cfg.hosts) {
    try {
      const r = await fetch(h + "/wefeed-mobile-bff/subject-api/play-info?subjectId=1", {
        headers: { "User-Agent": cfg.userAgent }, signal: AbortSignal.timeout(8000)
      });
      out.push({ host: h, ok: r.status < 500, status: r.status });
    } catch (e) { out.push({ host: h, ok: false, status: 0 }); }
  }
  require("fs").writeFileSync("status.json", JSON.stringify({ checkedAt: new Date().toISOString(), hosts: out }, null, 2));
  console.log(out);
})();
