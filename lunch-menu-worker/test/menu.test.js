import test from "node:test";
import assert from "node:assert/strict";
import { findMenus, get, jpegFromPdf, toMenu } from "../src/school-menu.js";
import { checkForMenus } from "../src/index.js";

const link = (title, date, id) => `<a class="ss-document-link" href="https://files.example/${id}.pdf" aria-label="Download ${title}, PDF file, added ${date}" data-source-id="${id}"><div>${title}</div></a>`;
const days = (nums) => nums.map((day) => ({ day, items: ["Pizza", "Milk"] }));
const JAN = [4, 5, 6, 7, 8, 11, 12, 13, 14, 15];

test("picks the elementary lunch menu and the right year", () => {
  const html = link("December HS Lunch Menu", "2026-11-20", 1) + link("January ES Lunch Menu", "2026-12-18", 2)
    + link("January ES Breakfast Menu", "2026-12-18", 3) + link("January Elementary Lunch Menu", "2027-01-04", 4) + link("January ES Lunch Menu", "2026-12-18", 5);
  assert.deepEqual(findMenus(html).map((m) => [m.url.match(/(\d)\.pdf/)[1], m.month]), [["4", "2027-01"]]);
});

test("rejects answers that don't add up", () => {
  const ok = { month: "January", school: "Elementary School", days: days(JAN) };
  assert.equal(Object.keys(toMenu(ok, "2027-01")).length, 10);
  assert.throws(() => toMenu({ ...ok, month: "December" }, "2027-01"), /expected january/);
  assert.throws(() => toMenu({ ...ok, school: "Dana West High School" }, "2027-01"), /High School/);
  assert.throws(() => toMenu({ ...ok, days: days([...JAN, 9]) }, "2027-01"), /weekend/);
  assert.throws(() => toMenu({ ...ok, days: days([...JAN, 4]) }, "2027-01"), /twice/);
  assert.throws(() => toMenu({ ...ok, days: days([4, 5]) }, "2027-01"), /Only 2/);
  assert.equal(toMenu({ ...ok, days: [...days(JAN), { day: 18, items: ["NO SCHOOL"] }] }, "2027-01")["2027-01-18"], "No School");
});

test("rejects a PDF without a picture", () => assert.throws(() => jpegFromPdf(Buffer.from("%PDF-1.4 text only")), /No JPEG/));

test("adds a new month once, keeps this month, retries failures", async () => {
  const kv = new Map([["menu", JSON.stringify({ "2026-06-01": "Old", "2026-12-23": "Popcorn Chicken" })]]);
  const env = { LUNCH_KV: { get: async (k, t) => (kv.has(k) ? (t === "json" ? JSON.parse(kv.get(k)) : kv.get(k)) : null), put: async (k, v) => void kv.set(k, v) } };
  const now = new Date("2026-12-28T11:23Z");
  const list = async () => [{ id: "a", month: "2026-11", title: "" }, { id: "b", month: "2027-01", title: "" }];
  let calls = 0;
  await assert.rejects(checkForMenus(env, now, { list, read: async () => { throw new Error("bad read"); } }), /bad read/);
  assert.ok(JSON.parse(kv.get("menu"))["2026-06-01"], "a failed read leaves the menu alone");
  const read = async () => { calls++; return { "2027-01-04": "Pizza" }; };
  await checkForMenus(env, now, { list, read });
  await checkForMenus(env, now, { list, read });
  assert.equal(calls, 1);
  assert.deepEqual(JSON.parse(kv.get("menu")), { "2026-12-23": "Popcorn Chicken", "2027-01-04": "Pizza" });
  await assert.rejects(checkForMenus(env, now, { list: async () => [], read }), /No elementary menu/);
});

test("tries again after a server error, but not after a refusal", async (t) => {
  let replies;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; return new Response("", { status: replies.shift() }); });
  replies = [520, 200];
  assert.equal((await get("https://x.example", 0)).status, 200);
  replies = [520, 520, 520, 200];
  await assert.rejects(get("https://x.example", 0), /520/);
  calls = 0; replies = [403, 200];
  await assert.rejects(get("https://x.example", 0), /403/);
  assert.equal(calls, 1);
});
