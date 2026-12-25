/**
 * Finds the elementary lunch menu on the school's Menus page and turns it
 * into {dateISO: menuText}. The PDFs hold one JPEG and no text, so the
 * picture is pulled out of the PDF and read by a vision model.
 */
import { Buffer } from "node:buffer";

export const MENU_PAGE = "https://www.pbcschools.org/87690_3";
const MODEL = "@cf/mistralai/mistral-small-3.1-24b-instruct";
const MONTHS = ["january", "february", "march", "april", "may", "june", "july",
  "august", "september", "october", "november", "december"];

const PROMPT = `This image is a school lunch calendar. Transcribe it exactly. Return only JSON:
{"month":"<month name in the title>","school":"<school named in the title>","days":[{"day":<number printed in the box>,"items":["<each food line>"]}]}
Include every numbered box, in order. Join a food whose name wraps onto a second line into one item. For a box with no meal, put its words as the only item, for example "No School". Do not include the alternate entrées, side panels or decorations. Never guess: copy only what is printed.`;

const pad = (n) => String(n).padStart(2, "0");

/** Elementary lunch PDFs listed on the page: [{id, url, title, posted, month: "YYYY-MM"}] */
export function findMenus(html, now = new Date()) {
  const found = new Map(); // by month, so a corrected menu replaces the first one
  for (const [, attrs, inner] of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const attr = (name) => attrs.match(new RegExp(`\\b${name}="([^"]*)"`, "i"))?.[1].replace(/&amp;/g, "&");
    const href = attr("href");
    if (!href || !/\.pdf(\?|$)/i.test(href)) continue;
    const title = `${attr("aria-label") || ""} ${inner.replace(/<[^>]*>/g, " ")}`.replace(/\s+/g, " ");
    if (!/\bES\b|elementary/i.test(title) || /breakfast/i.test(title)) continue;
    const month = MONTHS.findIndex((m) => new RegExp(`\\b${m}\\b`, "i").test(title));
    if (month < 0) continue;

    // Titles have no year: take the one that puts the menu closest to the day
    // it was posted, so a January menu posted in December is next year's.
    const posted = title.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0];
    const from = posted ? new Date(`${posted}T00:00Z`) : now;
    const year = [-1, 0, 1].map((d) => from.getUTCFullYear() + d)
      .sort((a, b) => Math.abs(Date.UTC(a, month) - from) - Math.abs(Date.UTC(b, month) - from))[0];

    const url = new URL(href, MENU_PAGE).href;
    const key = `${year}-${pad(month + 1)}`;
    if (found.has(key) && found.get(key).posted > (posted || "")) continue;
    found.set(key, { posted: posted || "", id: `${attr("data-source-id") || ""}|${posted || ""}|${url}`, url, title: title.trim(), month: key });
  }
  return [...found.values()];
}

/** The largest JPEG stored in a PDF. */
export function jpegFromPdf(pdf) {
  let best = null;
  for (let at = pdf.indexOf("/DCTDecode"); at >= 0; at = pdf.indexOf("/DCTDecode", at + 1)) {
    const start = pdf.indexOf("stream", at);
    const end = pdf.indexOf("endstream", start);
    if (start < 0 || end < 0) break;
    const soi = pdf.subarray(start, start + 16).indexOf(Buffer.from([0xff, 0xd8]));
    if (soi >= 0 && (!best || end - start > best.length)) best = pdf.subarray(start + soi, end);
    at = end;
  }
  if (!best) throw new Error("No JPEG picture in the PDF");
  return best;
}

/** Checks the model's answer and returns {dateISO: text}. Throws if it doesn't add up. */
export function toMenu(answer, month) {
  const [year, mon] = month.split("-").map(Number);
  if (String(answer?.month).trim().toLowerCase() !== MONTHS[mon - 1]) {
    throw new Error(`Picture is for "${answer?.month}", expected ${MONTHS[mon - 1]}`);
  }
  if (/high|middle/i.test(answer.school || "")) throw new Error(`Picture is for "${answer.school}"`);
  if (!Array.isArray(answer.days)) throw new Error("No days in the answer");

  const menu = {};
  for (const { day, items } of answer.days) {
    const date = new Date(Date.UTC(year, mon - 1, day));
    if (!Number.isInteger(day) || date.getUTCMonth() !== mon - 1) throw new Error(`No such day: ${day}`);
    // A misread or shifted grid puts meals on a weekend.
    if ([0, 6].includes(date.getUTCDay())) throw new Error(`${month}-${pad(day)} is a weekend`);
    const key = `${month}-${pad(day)}`;
    if (menu[key]) throw new Error(`${key} appears twice`);
    const text = (Array.isArray(items) ? items : []).map((s) => String(s).trim()).filter(Boolean).join(", ");
    if (!text) continue;
    menu[key] = /^no school/i.test(text) ? "No School" : text;
  }
  const count = Object.keys(menu).length;
  if (count < 8) throw new Error(`Only ${count} days read`);
  return menu;
}

/** Fetches a URL, trying again twice if the school site has a hiccup. */
export async function get(url, wait = 5000) {
  for (let attempt = 1; ; attempt++) {
    let error;
    try {
      // The school site refuses requests with no User-Agent, and Workers send none.
      const res = await fetch(url, { headers: { "User-Agent": "lunch-menu-sync/2.0" }, signal: AbortSignal.timeout(30000) });
      if (res.ok) return res;
      error = new Error(`${url} returned ${res.status}`);
      if (res.status < 500) attempt = 3; // refused or missing: trying again won't help
    } catch (e) {
      error = e;
    }
    if (attempt >= 3) throw error;
    await new Promise((r) => setTimeout(r, wait));
  }
}

export async function listMenus(now) {
  return findMenus(await (await get(MENU_PAGE)).text(), now);
}

export async function readMenu(ai, { url, month }) {
  const jpeg = jpegFromPdf(Buffer.from(await (await get(url)).arrayBuffer()));
  const out = await ai.run(MODEL, {
    messages: [{
      role: "user",
      content: [
        { type: "text", text: PROMPT },
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${jpeg.toString("base64")}` } },
      ],
    }],
    max_tokens: 6000,
    temperature: 0,
  });
  let answer = out.response ?? out.choices?.[0]?.message?.content;
  if (typeof answer === "string") answer = JSON.parse(answer.slice(answer.indexOf("{"), answer.lastIndexOf("}") + 1));
  return toMenu(answer, month);
}
