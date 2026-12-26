// Temporary diagnostic endpoint (delete after use).
export const config = { runtime: "edge" };

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export default async function handler(request) {
  const out = { region: request.headers.get("x-vercel-id") || "" };
  try {
    const ipr = await fetch("https://api.ipify.org?format=json");
    out.ip = await ipr.text();
  } catch (e) { out.ipErr = String(e.message || e); }
  const key = new URL(request.url).searchParams.get("k") || "_1JzbLlnwk1DGWMKdr5OivW67ZN8nUp2YNw5WJm3Q25lrQ";
  const base = new URL(request.url).searchParams.get("b") || "https://cinefreak.net";
  const url = base + "/wp-json/cf/v1/pl/" + key;
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json", "Origin": base, "Referer": base + "/" },
      body: "op=play&ep=m&tsfb=none",
    });
    out.status = r.status;
    out.body = await r.text();
  } catch (e) { out.err = String(e.message || e); }
  return new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
