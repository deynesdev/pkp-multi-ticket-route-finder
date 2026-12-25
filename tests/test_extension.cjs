// Loads the real extension into Chromium against a stand-in for PKP Intercity.
//   node tests/test_extension.cjs [folder for panel pictures]      (needs Playwright)
const assert = require("node:assert/strict");
const path = require("node:path");
const { chromium } = require("playwright");

const EXT = path.join(__dirname, "..", "extension");
const NAMES = ["Warszawa Centr.", "Iława Gł.", "Tczew", "Gdynia Gł."];
const stamp = (h, m) => `2099-01-05 ${h}:${m}:00`;
const routeStamp = (h, m) => `Mon Jan 05 ${h}:${m}:00 CET 2099`; // the real site's route format

// sold[seat] = parts of the route on which it is taken; unsellable = "seat:start-end".
// otherStation = the train leaves from a different station in the same city than the one typed in.
function site({ sold, unsellable = [], failAt = Infinity, otherStation = false, names = NAMES, kinds = {} }) {
  let n = 0;
  return (url, body) => {
    if (++n >= failAt) return null;
    switch (body?.metoda) {
      case "pobierzStacje":
        return { stacje: [
          ...names.map((nazwa, i) => ({ nazwa: otherStation && !i ? "Warszawa Wsch." : nazwa,
            kod: i + 1, kodEPA: 10 + i, kodEVA: 20 + i })),
          ...(otherStation ? [{ nazwa: names[0], kod: 50, kodEPA: 51, kodEVA: 52 }] : []),
          { nazwa: "Warszawa (dowolna stacja)", kod: 0, kodEPA: 0, kodEVA: 5196003 },
        ].map((s) => ({ ...s, kodAglomeracji: s.nazwa.startsWith("Warszawa") ? 23 : 0 })) };
      case "wyszukajPolaczenia":
        return { polaczenia: [{ pociagi: [{ kategoriaPociagu: "IC", nrPociagu: 5300, nazwaPociagu: "TEST",
          stacjaWyjazdu: 1, stacjaPrzyjazdu: 4,
          dataWyjazdu: stamp(10, "05"), dataPrzyjazdu: stamp(13, "00") }] }] };
      case "pobierzTrasePrzejazdu":
        // As on the real site: an empty route unless the train stops at both stations.
        if (body.stacjaWyjazdu !== "20" || body.stacjaPrzyjazdu !== "23") return { trasePrzejezdu: { trasaPrzejazdu: [] } };
        return { trasePrzejezdu: { trasaPrzejazdu: names.map((nazwaStacji, i) => ({ stacja: 20 + i,
          nazwaStacji,
          dozwoloneWsiadanie: true, dozwoloneWysiadanie: true,
          dataPrzyjazdu: routeStamp(10 + i, "00"), dataWyjazdu: i === 3 ? "" : routeStamp(10 + i, "05") })) } };
      case "sprawdzCenyLite":
        return { cenyPolaczen: [{ ceny: [{ klasa: 2, cena: 4900 }] }] };
    }
    if (url.includes("/sklad/")) return { wagony: [7], klasa1: [], klasa2: [7], wagonySchemat: { 7: "A,B" } };
    assert.match(url, /\/20990105\d{4}\/20990105\d{4}\//);
    const [a, b] = url.split("/").slice(-2).map((v) => v - 10);
    const seats = Object.entries(sold).map(([s, legs]) => {
      const free = !legs.some((l) => l >= a && l < b) && !unsellable.includes(`${s}:${a}-${b}`);
      return `<g aria-label="Miejsce ${s}, ${free ? "Wolne" : "Zajęte"} , klasa 2, ${kinds[s] || "okno"}, niewybrane">
        <image x="999" y="0"/><rect class="place-rect" x="${s * 100}" y="10"/></g>`;
    });
    return `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="100">${seats.join("")}
      <g aria-label="Miejsce 99, Wolne , klasa 2, niewybrane, dla osoby na wózku"><rect x="1" y="1"/></g></svg>`;
  };
}

(async () => {
  const context = await chromium.launchPersistentContext("", {
    channel: "chromium", headless: true, viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  const serve = (page, answer, count) => page.route("**/*", async (route) => {
    const req = route.request(), url = req.url();
    if (url.startsWith("https://ebilet.intercity.pl/")) {
      return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>stand-in</title>" });
    }
    if (!url.startsWith("https://api-gateway.intercity.pl/")) return route.abort();
    const headers = { "access-control-allow-origin": "https://ebilet.intercity.pl", "access-control-allow-headers": "content-type" };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    count.sent++;
    const out = answer(url, req.postData() ? req.postDataJSON() : null);
    if (out === null) return route.abort("connectionreset");
    return route.fulfill({ headers, body: typeof out === "string" ? out : JSON.stringify(out),
      contentType: typeof out === "string" ? "image/svg+xml" : "application/json" });
  });

  const run = async ({ from = "Warszawa Centralna", prefer = "Any", ...config }, during = async () => {}) => {
    const count = { sent: 0 };
    const page = await context.newPage();
    await serve(page, site(config), count);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto("https://ebilet.intercity.pl/wyszukiwanie?dwyj=2099-01-05&time=09:00");
    assert.equal(count.sent, 0, "nothing is requested before the panel is opened");
    await page.getByRole("button", { name: "Seat finder" }).click();
    await page.getByLabel("From").fill(from);
    await page.getByLabel("To", { exact: true }).fill("gdynia glowna");
    await page.getByLabel("Preferred seat").selectOption({ label: prefer });
    await page.getByRole("button", { name: "Find seats" }).click();
    await during(page);
    await page.waitForFunction(() => {
      const root = document.querySelector("#pkp-seat-finder").shadowRoot;
      return root.querySelector(".status").textContent && !root.querySelector(".go").disabled;
    }, null, { timeout: 40000 });
    const text = await page.locator(".panel").innerText();
    assert.deepEqual(errors, []);
    return { page, text, requests: count.sent };
  };

  const cases = {
    async "splits the trip"() {
      const { page, text } = await run({ sold: { 1: [2], 2: [0], 3: [0, 1, 2] } });
      assert.match(text, /1 seat change, about 3 m of walking/);
      assert.match(text, /10:05 Warszawa Centr\. → 12:00 Tczew\s+Wagon 7, seat 1 \(window\)/);
      assert.match(text, /12:05 Tczew → 13:00 Gdynia Gł\.\s+Wagon 7, seat 2/);
      assert.match(text, /Total 98\.00 zł/);
      const link = new URL(await page.getByRole("link", { name: "Open this ticket" }).nth(1).getAttribute("href"));
      assert.deepEqual([link.searchParams.get("swyj"), link.searchParams.get("sprzy")], ["3", "4"]);
      for (const colorScheme of process.argv[2] ? ["light", "dark"] : []) {
        await page.emulateMedia({ colorScheme });
        await page.locator(".panel").screenshot({ path: path.join(process.argv[2], `panel-${colorScheme}.png`), omitBackground: true });
      }
    },
    async "replans when the longer ticket is not sold"() {
      const { text } = await run({ sold: { 1: [2], 2: [0], 3: [1, 2] }, unsellable: ["1:0-2"] });
      assert.match(text, /→ 11:00 Iława Gł\.\s+Wagon 7, seat 3/);
      assert.match(text, /Iława Gł\. → 13:00 Gdynia Gł\.\s+Wagon 7, seat 2/);
    },
    async "handles a train from another station in the same city"() {
      const { text } = await run({ sold: { 1: [2], 2: [0] }, from: "Warszawa", otherStation: true });
      assert.match(text, /10:05 Warszawa Wsch\. → 12:00 Tczew\s+Wagon 7, seat 1/);
    },
    async "one station means only that station"() {
      const { text } = await run({ sold: { 1: [], 2: [] }, otherStation: true });
      assert.match(text, /No direct PKP Intercity train matches\. 1 more train from or to other stations/);
    },
    async "a city may be left from whichever station gives a seat"() {
      const names = ["Warszawa Centr.", "Warszawa Wsch.", "Tczew", "Gdynia Gł."];
      const sold = { 1: [0], 2: [0, 1, 2] };
      const [city, station] = await Promise.all([run({ from: "warszawa", names, sold }), run({ names, sold })]);
      assert.equal(await city.page.getByLabel("From").inputValue(), "Warszawa (all stations)");
      assert.match(city.text, /TEST, 11:05–13:00\s+One seat all the way\s+11:05 Warszawa Wsch\. → 13:00 Gdynia/);
      assert.match(station.text, /55 minutes without a seat/);
    },
    async "one seat all the way wins"() {
      assert.match((await run({ sold: { 1: [], 2: [0] } })).text, /One seat all the way/);
    },
    async "gives the preferred kind of seat when there is one"() {
      const sold = { 1: [], 2: [], 3: [] }, kinds = { 2: "?rodek", 3: "korytarz" };
      const seatFor = async (prefer, soldHere = sold) => (await run({ sold: soldHere, kinds, prefer })).text;
      const [any, middle, aisle, none] = await Promise.all([seatFor("Any"), seatFor("Middle"), seatFor("Aisle"),
        seatFor("Middle", { 1: [], 2: [0] })]);
      assert.match(any, /seat 1 \(window\)/);
      assert.match(middle, /seat 2 \(middle\)/);
      assert.match(aisle, /seat 3 \(aisle\)/);
      assert.doesNotMatch(aisle, /No aisle seat/);
      assert.match(none, /No middle seat is free all the way\.\s+10:05[^]*seat 1 \(window\)/);
    },
    async "says when a part has no seat"() {
      const { text } = await run({ sold: { 1: [1], 2: [1, 2] } });
      assert.match(text, /55 minutes without a seat/);
      assert.match(text, /No seat free on this part/);
    },
    async "stops at the first refusal"() {
      const { text, requests: sent } = await run({ sold: { 1: [2], 2: [0] }, failAt: 6 });
      assert.match(text, /did not answer request 5/);
      assert.equal(sent, 6);
    },
    async "Stop ends the search"() {
      const { text, requests: sent } = await run({ sold: { 1: [2], 2: [0] } }, async (page) => {
        await page.getByText("Train 1 of 1").waitFor();
        await page.getByRole("button", { name: "Stop" }).click();
      });
      assert.match(text, /Stopped\./);
      assert.ok(sent < 8, `${sent} requests`);
    },
    async "solver matches brute force"() {
      const page = await context.newPage();
      await serve(page, () => null, { sent: 0 });
      await page.goto("https://ebilet.intercity.pl/");
      await page.addScriptTag({ path: path.join(EXT, "core.js") });
      const checked = await page.evaluate(() => {
        let seed = 7;
        const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
        for (let round = 0; round < 500; round++) {
          const info = new Map(Array.from({ length: 2 + rnd(5) }, (_, i) =>
            [`s${i}`, { wagon: 1 + rnd(3), number: i, x: rnd(2600) / 100, y: rnd(280) / 100, position: ["window", "aisle"][rnd(2)] }]));
          const prefer = ["", "aisle"][rnd(2)], extra = (s) => (prefer && info.get(s).position !== prefer ? 10 : 0);
          const keys = [...info.keys()];
          const free = Array.from({ length: 1 + rnd(5) }, () => new Set(Array.from({ length: 1 + rnd(4) }, () => keys[rnd(keys.length)])));
          const d = SeatFinder.distanceIn(info);
          let best = [Infinity, 0];
          const walk = (leg, prev, k, cost) => {
            if (leg === free.length) {
              if (k < best[0] || (k === best[0] && cost < best[1])) best = [k, cost];
              return;
            }
            for (const s of free[leg]) walk(leg + 1, s, k + (prev && s !== prev ? 1 : 0), cost + (s === prev ? 0 : (prev ? d(prev, s) : 0) + extra(s)));
          };
          walk(0, null, 0, 0);
          const p = SeatFinder.solve({ free, info, prefer })[0];
          const legsOk = p.rides.every((r, i) => r.start === (i ? p.rides[i - 1].end : 0)
            && free.slice(r.start, r.end).every((f) => f.has(r.seat))) && p.rides.at(-1).end === free.length;
          if (!legsOk || p.rides.length - 1 !== best[0] || Math.abs(p.cost - best[1]) > 1e-6) return `round ${round}`;
        }
        return "all";
      });
      assert.equal(checked, "all");
    },
  };

  let failed = 0;
  await Promise.all(Object.entries(cases).map(async ([name, fn]) => {
    try {
      await fn();
      console.log("ok   ", name);
    } catch (e) {
      failed++;
      console.log("FAIL ", name, "\n", e.message);
    }
  }));
  await context.close();
  process.exit(failed ? 1 : 0);
})();
