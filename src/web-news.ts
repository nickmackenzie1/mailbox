import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { createHash } from "node:crypto";

export async function publicHtml(url: URL): Promise<string> {
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) throw new Error("Public HTTPS only");
  const { address } = await lookup(url.hostname, { family: 4 });
  const [a,b,c] = address.split(".").map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19 || b === 51)) || (a === 203 && b === 0 && c === 113)) throw new Error("Non-public address");
  return new Promise((resolve,reject) => {
    const req = request(url, { family: 4, autoSelectFamily: false, lookup: (_host, _opts, cb) => cb(null,address,4), headers: { "User-Agent": "Mailbox/1.0", Accept: "text/html" } }, res => {
      if (res.statusCode !== 200 || !String(res.headers["content-type"]).includes("text/html")) { res.resume(); reject(new Error("Expected HTML HTTP 200")); return; }
      const chunks: Buffer[] = []; let size = 0;
      res.on("data", (chunk: Buffer) => { size += chunk.length; if (size > 4_000_000) req.destroy(new Error("Page too large")); else chunks.push(chunk); });
      res.on("error", reject);
      res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });
    const timer = setTimeout(() => req.destroy(new Error("Page timeout")), 20000);
    req.on("close", () => clearTimeout(timer)); req.on("error", reject); req.end();
  });
}

export function plain(html: string): string {
  return html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi,"")
    .replace(/<\/(?:td|th)>/gi," | ").replace(/<\/(?:tr|p|div|li|h[1-6])>|<br\b[^>]*>/gi,"\n")
    .replace(/<[^>]+>/g,"").replace(/&(?:nbsp|amp|lt|gt|quot|apos|#39);/g, m => ({"&nbsp;":" ","&amp;":"&","&lt;":"<","&gt;":">","&quot;":'"',"&apos;":"'","&#39;":"'"}[m] ?? m))
    .replace(/[ \t]+/g," ").replace(/\n\s*\n/g,"\n\n").trim();
}
export function newsLinks(html: string, base: URL): URL[] {
  const urls = new Map<string,URL>();
  for (const m of html.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
    try { const u = new URL(m[1],base); u.hash=""; u.search=""; if(u.origin===base.origin && /^\/news\/[^/]+\/?$/.test(u.pathname)) urls.set(u.href,u); } catch {}
  }
  return [...urls.values()];
}
export function article(html: string) {
  const title = plain(html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? "");
  const body = html.match(/<div\b[^>]*class=["'][^"']*\barticle-content\b[^"']*["'][^>]*>([\s\S]*?)(?=<div\b[^>]*class=["'][^"']*\brecent-wrapper\b|<\/main>)/i)?.[1];
  if (!title || !body) throw new Error("Unrecognized news article");
  const date = body.match(/class=["']format-date["'][^>]*>([^<]+)/i)?.[1]?.trim();
  const text = plain(body);
  const images = [...body.matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["']/gi)].map(m=>m[1]);
  return { title, text, date, images, hash: createHash("sha256").update(JSON.stringify([title,text,images])).digest("hex") };
}
