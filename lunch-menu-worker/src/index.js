/**
 * Lunch menu sync — Cloudflare Worker.
 *
 * GET  /  -> the stored menu as JSON: {dateISO: menuText, ...}
 * POST /  -> body is the same shape; adds to the stored menu, replacing days
 *            it already has. No auth: it's a school lunch menu.
 * Cron    -> checks the school's Menus page and adds any elementary menu that
 *            hasn't been read yet. If a menu can't be read, the stored one is
 *            left alone and the next run tries again.
 */
import { listMenus, readMenu } from "./school-menu.js";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};
const KEEP_DAYS = 60;

const json = (body, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), {
  status,
  headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
});

/** Drops days older than KEEP_DAYS and sorts the rest. */
export function tidy(menu, now = new Date()) {
  const cutoff = new Date(now - KEEP_DAYS * 864e5).toISOString().slice(0, 10);
  return Object.fromEntries(Object.entries(menu).filter(([d]) => d >= cutoff).sort(([a], [b]) => (a < b ? -1 : 1)));
}

export async function checkForMenus(env, now = new Date(), { list = listMenus, read = readMenu } = {}) {
  const done = (await env.LUNCH_KV.get("imported", "json")) || {}; // {"YYYY-MM": id of the PDF read}
  const thisMonth = now.toISOString().slice(0, 7);
  const listed = await list(now);
  if (!listed.length) throw new Error("No elementary menu found on the school page");
  const fresh = listed.filter((m) => m.month >= thisMonth && done[m.month] !== m.id);
  console.log(JSON.stringify({ event: "checked", listed: listed.map((m) => m.title), fresh: fresh.map((m) => m.month) }));

  let failed = null;
  for (const item of fresh) {
    try {
      const days = await read(env.AI, item);
      const stored = (await env.LUNCH_KV.get("menu", "json")) || {};
      const others = Object.entries(stored).filter(([d]) => !d.startsWith(item.month));
      await env.LUNCH_KV.put("menu", JSON.stringify(tidy({ ...Object.fromEntries(others), ...days }, now)));
      done[item.month] = item.id;
      await env.LUNCH_KV.put("imported", JSON.stringify(done));
      console.log(JSON.stringify({ event: "imported", month: item.month, days: Object.keys(days).length }));
    } catch (e) {
      failed = e;
      console.error(JSON.stringify({ event: "import_failed", month: item.month, url: item.url, error: e.message }));
    }
  }
  if (failed) throw failed; // marks the cron run as failed in the Cloudflare dashboard
}

export default {
  async scheduled(event, env) {
    await checkForMenus(env, new Date(event.scheduledTime));
  },

  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
    if (request.method === "GET") return json((await env.LUNCH_KV.get("menu")) || "{}");
    if (request.method === "POST") {
      try {
        const body = await request.json();
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          return json({ error: "Expected a flat object of date -> menu text" }, 400);
        }
        const stored = (await env.LUNCH_KV.get("menu", "json")) || {};
        await env.LUNCH_KV.put("menu", JSON.stringify(tidy({ ...stored, ...body })));
        return json({ ok: true, days: Object.keys(body).length });
      } catch (e) {
        return json({ error: e.message }, 400);
      }
    }
    return new Response("Method not allowed", { status: 405, headers: CORS_HEADERS });
  },
};
