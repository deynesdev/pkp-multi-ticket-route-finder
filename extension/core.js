"use strict";
// Seat planning and PKP Intercity requests. No page UI in here; see panel.js.
// Ported from seatbot.py.
const SeatFinder = (() => {
  const GATEWAY = "https://api-gateway.intercity.pl";
  const DEVICE = 956;
  const APP_VERSION = "1.6.24_desktop";
  const WAGON_LENGTH_M = 26;
  const WAGON_WIDTH_M = 2.8;
  const REROUTE_MIN_SAVING_M = 5; // an extra change is only worth showing if it saves this much
  const PREFERENCE_WORTH_M = 10; // extra walking accepted to get the preferred kind of seat

  class ApiError extends Error {}
  class Blocked extends ApiError {} // the site refused us: stop, don't push
  class Stopped extends Error {} // the user pressed Stop

  // ---------------------------------------------------------------- planning
  // A seat is the string "wagon/number". A grid is
  // {free: [Set(seat) per leg], info: Map(seat -> {wagon, number, free, x, y, position}),
  //  prefer: "window", "middle", "aisle" or "" for no preference}.

  function distanceIn(info) {
    // Sorted wagon numbers stand in for coupling order; the site shows no other order.
    const wagons = [...new Set([...info.values()].map((i) => i.wagon))].sort((a, b) => a - b);
    const at = new Map(wagons.map((w, i) => [w, i * WAGON_LENGTH_M]));
    return (s, t) => {
      const a = info.get(s), b = info.get(t);
      return Math.abs(at.get(a.wagon) + a.x - at.get(b.wagon) - b.x) + Math.abs(a.y - b.y);
    };
  }

  // Seats side by side, such as 35 and 37. Goes by the seat map, as numbering differs between wagons.
  function sideBySide(a, b) {
    return a.wagon === b.wagon && Math.abs(a.x - b.x) < 0.3 && Math.abs(a.y - b.y) < 0.8;
  }

  // Best plan for each useful number of changes over legs [start, end), fewest first.
  // Distance is a metric, so leaving a seat before it is taken never helps: moves are only
  // tried from seats that stop being free. Taking a seat of another kind than the preferred one
  // costs a fixed amount on top, which doesn't change that.
  function solveRun(grid, distance, start, end) {
    const extra = (s) => (grid.prefer && grid.info.get(s).position !== grid.prefer ? PREFERENCE_WORTH_M : 0);
    const layers = [new Map([[0, new Map([...grid.free[start]].map((s) => [s, [extra(s), null]]))]])];
    for (let leg = start + 1; leg < end; leg++) {
      const now = grid.free[leg], layer = new Map();
      const slot = (k) => layer.get(k) || layer.set(k, new Map()).get(k);
      const offer = (k, seat, cost, prev) => {
        const old = slot(k).get(seat);
        if (!old || cost < old[0]) slot(k).set(seat, [cost, prev]);
      };
      for (const [k, seats] of layers.at(-1)) {
        for (const [s, [cost]] of seats) {
          if (now.has(s)) offer(k, s, cost, s);
          else for (const t of now) offer(k + 1, t, cost + distance(s, t) + extra(t), s);
        }
      }
      layers.push(layer);
    }

    // Ties go to a window seat, then to the lowest wagon and number.
    const better = ([s, [a]], [t, [b]]) => {
      if (Math.abs(a - b) > 1e-6) return a - b;
      const i = grid.info.get(s), j = grid.info.get(t);
      return (i.position !== "window") - (j.position !== "window") || i.wagon - j.wagon || i.number - j.number;
    };
    const plans = [];
    for (const k of [...layers.at(-1).keys()].sort((a, b) => a - b)) {
      let [seat, [cost]] = [...layers.at(-1).get(k)].reduce((a, b) => (better(b, a) < 0 ? b : a));
      const rides = [];
      let rideEnd = end, changes = k;
      for (let leg = end - 1; leg >= start; leg--) {
        const prev = layers[leg - start].get(changes).get(seat)[1];
        if (prev !== seat) {
          rides.unshift({ start: leg, end: rideEnd, seat });
          seat = prev;
          rideEnd = leg;
          changes--;
        }
      }
      const walk = rides.slice(1).reduce((sum, r, i) => sum + distance(rides[i].seat, r.seat), 0);
      if (!plans.length || walk < plans.at(-1).distance - REROUTE_MIN_SAVING_M) plans.push({ rides, distance: walk, cost });
    }
    return plans;
  }

  // Each plan has its walking distance, and its cost: the distance plus what missed preferences add.
  // plans[0] has the fewest changes; later ones trade extra changes for less walking.
  // Legs with no free seat at all become rides with seat null.
  function solve(grid) {
    const distance = distanceIn(grid.info), n = grid.free.length;
    let combos = [{ rides: [], distance: 0, cost: 0 }];
    for (let i = 0, j; i < n; i = j) {
      j = i + 1;
      while (j < n && !grid.free[j].size === !grid.free[i].size) j++;
      const options = grid.free[i].size
        ? solveRun(grid, distance, i, j)
        : [{ rides: [{ start: i, end: j, seat: null }], distance: 0, cost: 0 }];
      combos = combos.flatMap((c) =>
        options.map((o) => ({ rides: [...c.rides, ...o.rides], distance: c.distance + o.distance, cost: c.cost + o.cost })));
    }
    combos.sort((a, b) => a.rides.length - b.rides.length || a.cost - b.cost);
    const front = [];
    for (const p of combos) {
      if (!front.length || p.distance < front.at(-1).distance - REROUTE_MIN_SAVING_M) front.push(p);
    }
    return front;
  }

  // ---------------------------------------------------------------- seat maps
  const plain = (text) =>
    text.toLowerCase().replaceAll("ł", "l").normalize("NFKD").replace(/\p{M}/gu, "");

  // Seats reserved for wheelchair users, carers, cyclists and parents with small children.
  const RESTRICTED = /wozk|\bozn\b|niepeln|opiekun|inwalid|rower|dzieck|wheelchair|bicycle|child/;
  const POSITIONS = [["okno", "window"], ["korytarz", "aisle"], ["rodek,", "middle"]]; // the site sends "?rodek";
  const num = (v) => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : null);

  // Map(seat -> info) for ordinary seats of the wanted class.
  function parseWagon(svg, wagon, defaultClass, wantedClass) {
    const root = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
    if (root.localName !== "svg" || root.querySelector("parsererror")) {
      throw new ApiError(`wagon ${wagon}: unreadable seat map`);
    }
    const raw = [];
    for (const g of root.querySelectorAll("g[aria-label]")) {
      const label = plain(g.getAttribute("aria-label"));
      const m = label.match(/\b(?:miejsce|seat)\s+(\d+)/);
      if (!m) continue;
      const inside = [...g.querySelectorAll("*")];
      const notes = inside
        .filter((el) => /^(title|special)$/i.test(el.localName))
        .flatMap((el) => [el.textContent, ...[...el.attributes].map((a) => a.value)]);
      if ([label, ...notes.map(plain)].some((n) => RESTRICTED.test(n))) continue;

      const dataClass = (g.getAttribute("data-class") || "").toLowerCase();
      const c = label.match(/\b(?:klasa|class)\s+([12])\b/);
      const cls = c ? +c[1] : dataClass.includes("first") ? 1 : dataClass.includes("second") ? 2 : defaultClass;
      if (cls !== wantedClass) continue;

      const boxes = inside.filter((el) => /^(rect|image)$/.test(el.localName)
        && num(el.getAttribute("x")) !== null && num(el.getAttribute("y")) !== null);
      const box = boxes.find((el) => el.matches(".place-rect, .place")) || boxes[0];
      if (!box) throw new ApiError(`wagon ${wagon}: seat map has no seat positions`);
      raw.push({
        wagon,
        number: +m[1],
        free: /\b(wolne|free)\b/.test(label),
        position: (POSITIONS.find(([pl]) => label.includes(pl)) || ["", ""])[1],
        px: num(box.getAttribute("x")),
        py: num(box.getAttribute("y")),
      });
    }
    const out = new Map();
    if (!raw.length) return out;
    const view = (root.getAttribute("viewBox") || "").trim().split(/[\s,]+/).map(Number);
    const size = (name, i, key) => {
      const attr = root.getAttribute(name) || "%";
      return (view.length === 4 && view[i]) || (!attr.includes("%") && num(attr))
        || Math.max(...raw.map((r) => r[key])) || 1;
    };
    const width = size("width", 2, "px"), height = size("height", 3, "py");
    for (const { px, py, ...seat } of raw) {
      // Maps drawn upright have the train running along y.
      const [along, across] = width >= height ? [px / width, py / height] : [py / height, px / width];
      const key = `${wagon}/${seat.number}`;
      if (!out.has(key) || (seat.free && !out.get(key).free)) {
        out.set(key, { ...seat, x: along * WAGON_LENGTH_M, y: across * WAGON_WIDTH_M });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- PKP Intercity
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  // Routes give "Mon Dec 28 08:54:00 CET 2026" where trains give "2026-12-28 08:54:00".
  // Keep the station's own clock time whatever the time zone of this computer.
  function stampOf(text) {
    const m = (text || "").match(/^\w{3} (\w{3}) +(\d+) (\d\d:\d\d:\d\d) \S+ (\d{4})$/);
    if (m) return `${m[4]}-${String(MONTHS.indexOf(m[1]) + 1).padStart(2, "0")}-${m[2].padStart(2, "0")} ${m[3]}`;
    if (text && !/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d/.test(text)) throw new ApiError(`unknown time format: ${text}`);
    return (text || "").replace("T", " ");
  }
  const compact = (stamp) => stamp.replace(/\D/g, "").slice(0, 12);
  const int = (v) => parseInt(v, 10) || 0;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  class Intercity {
    constructor({ gap = 400, workers = 2, signal } = {}) {
      Object.assign(this, { gap, workers, signal, next: 0, count: 0, refused: null });
    }

    async fetch(path, body) {
      for (let attempt = 0; ; attempt++) {
        const slot = Math.max(this.next, Date.now());
        this.next = slot + this.gap;
        await sleep(slot - Date.now());
        if (this.signal?.aborted) throw new Stopped("Stopped.");
        if (this.refused) throw this.refused;
        this.count++;
        let response, text;
        try {
          const timeout = AbortSignal.timeout(20000);
          response = await fetch(GATEWAY + path, {
            method: body ? "POST" : "GET",
            headers: { Accept: "application/json, text/plain, */*", ...(body && { "Content-Type": "application/json" }) },
            body: body && JSON.stringify(body),
            signal: this.signal ? AbortSignal.any([this.signal, timeout]) : timeout,
          });
          text = await response.text();
        } catch (e) {
          if (this.signal?.aborted) throw new Stopped("Stopped.");
          // A dropped or ignored connection is how the site turns scripts away.
          throw (this.refused = new Blocked(`PKP Intercity did not answer request ${this.count} (${e.message}).`));
        }
        if (response.status === 403 || response.status === 429) {
          throw (this.refused = new Blocked(`PKP Intercity refused request ${this.count} (HTTP ${response.status}).`));
        }
        if (response.ok) return text;
        if (response.status < 500 || attempt === 2) throw new ApiError(`HTTP ${response.status} for ${path}`);
        await sleep(1000 * (attempt + 1));
      }
    }

    async json(path, body) {
      const text = await this.fetch(path, body);
      let out;
      try {
        out = JSON.parse(text);
      } catch {
        throw new ApiError(`unexpected answer from ${path}: ${text.slice(0, 80)}`);
      }
      if (out?.bledy?.length) throw new ApiError(`PKP Intercity says: ${JSON.stringify(out.bledy).slice(0, 300)}`);
      return out;
    }

    post(service, metoda, rest) {
      return this.json(`/server/public/endpoint/${service}`,
        { metoda, wersja: APP_VERSION, urzadzenieNr: DEVICE, jezyk: "PL", ...rest });
    }

    async stations() {
      const out = await this.post("Aktualizacja", "pobierzStacje");
      if (!Array.isArray(out.stacje)) throw new ApiError("no station list in the answer");
      const stations = [], cities = [];
      for (const s of out.stacje) {
        const name = (s.nazwa || "").trim(), city = name.match(/^(.*) \(dowolna stacja\)$/);
        const entry = { name, kod: int(s.kod), epa: int(s.kodEPA), eva: int(s.kodEVA), group: int(s.kodAglomeracji) };
        if (city) cities.push({ ...entry, city: city[1], name: `${city[1]} (all stations)` });
        else if (name) stations.push({ ...entry, kods: new Set([entry.kod]) });
      }
      // A city is worth offering only if it has a choice of stations.
      for (const c of cities) {
        c.kods = new Set(stations.filter((s) => c.group && s.group === c.group && s.kod && s.epa).map((s) => s.kod));
        if (c.kods.size > 1) stations.push(c);
      }
      return stations;
    }

    async trains(a, b, date) {
      const out = await this.post("Pociagi", "wyszukajPolaczenia", {
        dataWyjazdu: `${date} 00:00:00`, dataPrzyjazdu: `${date} 23:59:59`,
        stacjaWyjazdu: a.kod || a.eva, stacjaPrzyjazdu: b.kod || b.eva, stacjePrzez: [],
        polaczeniaBezposrednie: 1, polaczeniaNajszybsze: 0, liczbaPolaczen: 0,
        liczbaPrzesiadekMax: 0, czasNaPrzesiadkeMin: 5, czasNaPrzesiadkeMax: 1440,
        kategoriePociagow: [], kodyPrzewoznikow: [], rodzajeMiejsc: [], typyMiejsc: [],
        atrybutyHandlowe: [], braille: 0,
      });
      return (out.polaczenia || []).filter((c) => c.pociagi.length === 1).map(({ pociagi: [t] }) => ({
        category: t.kategoriaPociagu, number: int(t.nrPociagu), dep: t.dataWyjazdu, arr: t.dataPrzyjazdu,
        // The search covers the whole city, so these can differ from the stations asked for.
        fromKod: int(t.stacjaWyjazdu), toKod: int(t.stacjaPrzyjazdu),
        label: [t.kategoriaPociagu, t.nrPociagu, t.nazwaPociagu].filter(Boolean).join(" "),
      }));
    }

    // Stops of this train, from where it is boarded to where it is left, at which a ticket may start or end.
    async route(train, stations) {
      const a = stations.find((s) => s.kod === train.fromKod), b = stations.find((s) => s.kod === train.toKod);
      if (!a || !b) throw new ApiError(`${train.label}: its stations are not on the station list`);
      const out = await this.post("Pociagi", "pobierzTrasePrzejazdu", {
        dataWyjazdu: train.dep.replace(" ", "T"), stacjaWyjazdu: String(a.eva),
        stacjaPrzyjazdu: String(b.eva), numerPociagu: train.number,
      });
      const byEva = new Map(stations.filter((s) => s.eva).map((s) => [s.eva, s]));
      const byName = new Map(stations.map((s) => [plain(s.name), s]));
      let stops = [];
      for (const r of out.trasePrzejezdu?.trasaPrzejazdu || []) {
        const station = byEva.get(int(r.stacja)) || byName.get(plain(r.nazwaStacji || ""));
        const stop = { station, arr: stampOf(r.dataPrzyjazdu), dep: stampOf(r.dataWyjazdu) };
        if (station === a) stops = [stop];
        else if (station === b && stops.length) return [...stops, stop];
        else if (stops.length && station?.epa && r.dozwoloneWsiadanie && r.dozwoloneWysiadanie && stop.arr && stop.dep) {
          stops.push(stop);
        }
      }
      throw new ApiError(`${train.label}: could not read its route`);
    }

    // Map(seat -> info) for one ticket between two stops.
    async seats(train, from, to, cls, onlyWagon) {
      const dep = compact(from.dep), arr = compact(to.arr), a = from.station.epa, b = to.station.epa;
      const id = `${encodeURIComponent(train.category)}/${train.number}`;
      const consist = await this.json(`/grm/sklad/wbnet/${id}/${arr}/${a}/${dep}/${b}`);
      if (!Array.isArray(consist.wagony)) throw new ApiError(`${train.label}: no seat map published`);
      const set = (key) => new Set((consist[key] || []).map(int));
      const first = set("klasa1"), second = set("klasa2"), closed = set("wagonyNiedostepne");
      const schemas = consist.wagonySchemat || {};
      const queue = consist.wagony.map(int).filter((w) => (cls === 1 ? first : second).has(w)
        && !closed.has(w) && schemas[w] && (!onlyWagon || w === onlyWagon));
      const out = new Map();
      const worker = async () => {
        for (let w; (w = queue.shift()); ) {
          const schema = encodeURIComponent(schemas[w]).replaceAll("%2C", ",");
          const svg = await this.fetch(`/grm/wagon/svg/wbnet/${id}/${w}/${schema}/${dep}/${arr}/${a}/${b}`);
          for (const [k, v] of parseWagon(svg, w, first.has(w) && !second.has(w) ? 1 : 2, cls)) out.set(k, v);
        }
      };
      await Promise.all(Array.from({ length: this.workers }, worker));
      return out;
    }

    // Full-fare price in zł, or null if the site quotes none.
    async price(train, from, to, cls) {
      const out = await this.post("Sprzedaz", "sprawdzCenyLite", {
        biletTyp: 1, ofertyZaznaczone: [], podrozni: [{ kodZakupowyZnizki: 1010 }],
        polaczenia: [{ idPolaczenia: 1, odcinki: [{
          wyjazdData: from.dep, stacjaOdKod: from.station.kod, stacjaDoKod: to.station.kod,
          pociagNr: train.number, kategoriaPociagu: train.category }] }],
      });
      const prices = (out.cenyPolaczen || []).flatMap((c) => c.ceny || []);
      const hit = prices.find((p) => p.klasa === cls && p.cena);
      return hit ? hit.cena / 100 : null;
    }
  }

  // ---------------------------------------------------------------- putting it together
  // Where several stations in a city will do, the trip may start later or end earlier within it.
  // Returns the plans for the best such stretch; the full stretch wins ties.
  function solveBest(grid, stops, origin, destination) {
    const last = stops.length - 1;
    let starts = 1, ends = 1;
    while (starts < last && origin.kods.has(stops[starts].station.kod)) starts++;
    while (ends < last && destination.kods.has(stops[last - ends].station.kod)) ends++;
    let best = null;
    for (let i = 0; i < starts; i++) {
      for (let j = last; j > last - ends && j > i; j--) {
        const plans = solve({ ...grid, free: grid.free.slice(i, j) });
        for (const p of plans) p.rides = p.rides.map((r) => ({ ...r, start: r.start + i, end: r.end + i }));
        if (!best || compare(plans[0], best[0], stops) < 0) best = plans;
      }
    }
    return best;
  }

  // Least time without a seat, then fewest changes, then least walking with preferences counted in.
  const compare = (p, q, stops, stopsQ = stops) => standingMinutes(p, stops) - standingMinutes(q, stopsQ)
    || p.rides.length - q.rides.length
    || (Math.abs(p.cost - q.cost) < 0.5 ? 0 : p.cost - q.cost);

  // Returns {plans, grid}. plans[0] is re-checked against real ticket-length seat maps.
  async function planTrain(api, train, stops, origin, destination, cls, prefer, log = () => {}) {
    const legs = stops.length - 1;
    log("looking for one seat all the way");
    const info = await api.seats(train, stops[0], stops[legs], cls);
    const freeIn = (seats) => new Set([...seats].filter(([, i]) => i.free).map(([s]) => s));
    const grid = { free: Array(legs).fill(freeIn(info)), info, prefer };
    if (grid.free[0].size) return { plans: solve(grid), grid };
    grid.free = [];
    for (let n = 0; n < legs; n++) {
      log(`part ${n + 1} of ${legs}: ${stops[n].station.name} to ${stops[n + 1].station.name}`);
      const seen = await api.seats(train, stops[n], stops[n + 1], cls);
      for (const [s, i] of seen) if (!info.has(s)) info.set(s, i);
      grid.free.push(freeIn(seen));
    }
    if (!info.size) throw new ApiError(`${train.label}: no class ${cls} seats on its seat map`);
    // A seat free on each part might still not be sold for the longer stretch, so ask.
    const confirmed = new Set();
    for (let round = 0; round < 20; round++) {
      const plans = solveBest(grid, stops, origin, destination);
      let bad = null;
      for (const r of plans[0].rides) {
        const id = `${r.seat}:${r.start}-${r.end}`;
        if (!r.seat || r.end - r.start === 1 || confirmed.has(id)) continue;
        const { wagon, number } = info.get(r.seat);
        log(`confirming wagon ${wagon}, seat ${number}`);
        if ((await api.seats(train, stops[r.start], stops[r.end], cls, wagon)).get(r.seat)?.free) {
          confirmed.add(id);
        } else {
          bad = r;
          break;
        }
      }
      if (!bad) return { plans, grid };
      for (let leg = bad.start; leg < bad.end; leg++) grid.free[leg].delete(bad.seat);
    }
    throw new ApiError(`${train.label}: seats kept changing while being checked, try again`);
  }

  function findStation(query, stations) {
    const words = plain(query).match(/[\p{L}\p{N}]+/gu) || [];
    if (!words.length) throw new ApiError("Enter both stations.");
    const exact = stations.find((s) => plain(s.name) === plain(query).trim());
    if (exact) return exact;
    const city = stations.find((s) => s.city && plain(s.city) === plain(query).trim());
    if (city) return city;
    const hits = stations.filter((s) => {
      // "Warszawa Centralna" should find "Warszawa Centr."
      const name = plain(s.name).match(/[\p{L}\p{N}]+/gu) || [];
      return !s.city && s.kod && s.epa && name.length >= words.length
        && words.every((w, i) => name[i].startsWith(w) || (name[i].length >= 2 && w.startsWith(name[i])));
    });
    if (hits.length === 1) return hits[0];
    throw new ApiError(hits.length
      ? `Which "${query}"? ${hits.map((s) => s.name).sort().slice(0, 12).join(", ")}`
      : `No station matches "${query}".`);
  }

  const standingMinutes = (plan, stops) => plan.rides.filter((r) => !r.seat).reduce(
    (sum, r) => sum + (Date.parse(stops[r.end].arr.replace(" ", "T")) - Date.parse(stops[r.start].dep.replace(" ", "T"))) / 60000, 0);

  function bookingLink(from, to) {
    return "https://ebilet.intercity.pl/wyszukiwanie?" + new URLSearchParams({
      dwyj: from.dep.slice(0, 10), swyj: from.station.kod, sprzy: to.station.kod,
      time: from.dep.slice(11, 16), polbez: 1, ticket100: 1010 });
  }

  return { ApiError, Blocked, Stopped, Intercity, solve, distanceIn, sideBySide, parseWagon, planTrain, compare,
    findStation, standingMinutes, bookingLink };
})();
