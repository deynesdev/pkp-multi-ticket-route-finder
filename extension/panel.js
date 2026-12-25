"use strict";
// The button and panel added to ebilet.intercity.pl. Nothing is requested until "Find seats".
(() => {
  const F = SeatFinder;
  const el = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children.filter((c) => c !== null));
    return node;
  };

  const css = `
    :host { all: initial; color-scheme: light dark;
      --bg: light-dark(#fff, #1d2126); --ink: light-dark(#1b2430, #e9edf2); --soft: light-dark(#566273, #a4afbd);
      --line: light-dark(#d5dbe3, #3a424c); --go: light-dark(#0b4f9e, #8cc0ff); --on-go: light-dark(#fff, #0c1a2b);
      --warn: light-dark(#a3330b, #ffa987); }
    * { box-sizing: border-box; }
    button, input, select { font: inherit; color: inherit; }
    .open, .panel { position: fixed; right: 16px; bottom: 16px; z-index: 2147483647; color: var(--ink);
      font: 15px/1.45 system-ui, sans-serif; }
    .open, .go { background: var(--go); color: var(--on-go); border: 0; border-radius: 8px; padding: 10px 16px;
      font-weight: 600; cursor: pointer; }
    .open { box-shadow: 0 2px 10px #0005; }
    .panel { width: min(430px, calc(100vw - 32px)); max-height: calc(100vh - 32px); overflow: auto; padding: 16px;
      background: var(--bg); border: 1px solid var(--line); border-radius: 12px; box-shadow: 0 6px 30px #0006; }
    [hidden] { display: none !important; }
    header, .row { display: flex; gap: 10px; align-items: end; }
    header { justify-content: space-between; align-items: center; margin-bottom: 10px; }
    h2 { font-size: 17px; margin: 0; } h3 { font-size: 15px; margin: 0; }
    .row { margin-bottom: 10px; } .row > * { flex: 1; min-width: 0; }
    label { font-size: 13px; color: var(--soft); }
    input, select { display: block; width: 100%; margin-top: 2px; padding: 7px 8px; font-size: 15px; color: var(--ink);
      background: transparent; border: 1px solid var(--line); border-radius: 6px; }
    option { background: var(--bg); }
    .plain { background: none; border: 1px solid var(--line); border-radius: 8px; padding: 9px 14px; cursor: pointer; }
    header .plain { padding: 3px 10px; }
    :focus-visible { outline: 2px solid var(--go); outline-offset: 2px; }
    .hint { margin: -4px 0 10px; font-size: 13px; color: var(--soft); }
    .status { margin: 10px 0 0; color: var(--soft); overflow-wrap: anywhere; } .status.bad { color: var(--warn); }
    .train { border-top: 1px solid var(--line); margin-top: 14px; padding-top: 12px; }
    .train p { margin: 2px 0 0; } .soft { color: var(--soft); } .warn { color: var(--warn); }
    ol { list-style: none; margin: 8px 0 0; padding: 0; } li { padding: 7px 0; }
    li b { display: block; } a { color: var(--go); } details { margin-top: 6px; } summary { cursor: pointer; }
  `;

  const params = new URLSearchParams(location.search);
  const today = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const list = el("datalist", { id: "stations" });
  const from = el("input", { name: "from", required: true, autocomplete: "off", placeholder: "Warszawa Centralna" });
  const to = el("input", { name: "to", required: true, autocomplete: "off", placeholder: "Gdynia Główna" });
  from.setAttribute("list", "stations");
  to.setAttribute("list", "stations");
  const date = el("input", { type: "date", name: "date", required: true, min: today, value: params.get("dwyj") || today });
  const after = el("input", { type: "time", name: "after", required: true, value: (params.get("time") || "").slice(0, 5) || "00:00" });
  const before = el("input", { type: "time", name: "before", required: true, value: "23:59" });
  const cls = el("select", { name: "class" }, el("option", { value: 2 }, "2nd"), el("option", { value: 1 }, "1st"));
  const prefer = el("select", { name: "prefer" },
    ...[["", "Any"], ["window", "Window"], ["middle", "Middle"], ["aisle", "Aisle"]].map(([value, text]) => el("option", { value }, text)));
  const limit = el("select", { name: "limit" }, ...[1, 3, 5, 10].map((n) => el("option", { value: n }, String(n))));
  const go = el("button", { className: "go" }, "Find seats");
  const stop = el("button", { className: "plain", type: "button", hidden: true }, "Stop");
  const field = (text, input) => el("label", {}, text, input);
  const form = el("form", {},
    el("div", { className: "row" }, field("From", from), field("To", to)),
    el("p", { className: "hint" }, "Type a city, such as Warszawa, to use all its stations."),
    el("div", { className: "row" }, field("Date", date), field("Class", cls), field("Preferred seat", prefer)),
    el("div", { className: "row" }, field("Leaves after", after), field("Leaves before", before), field("Trains to check", limit)),
    el("div", { className: "row" }, go, stop));
  const status = el("p", { className: "status" });
  status.setAttribute("role", "status");
  const results = el("div");
  const close = el("button", { className: "plain", type: "button" }, "Close");
  const panel = el("section", { className: "panel", hidden: true },
    el("header", {}, el("h2", {}, "Seat finder"), close), form, list, status, results);
  panel.setAttribute("aria-label", "Seat finder");
  const open = el("button", { className: "open", type: "button" }, "Seat finder");
  const host = el("div", { id: "pkp-seat-finder" });
  host.attachShadow({ mode: "open" }).append(el("style", {}, css), open, panel);
  document.documentElement.append(host);

  const say = (text, bad = false) => {
    status.textContent = text;
    status.classList.toggle("bad", bad);
  };
  const show = (visible) => {
    panel.hidden = !visible;
    open.hidden = visible;
    (visible ? from : open).focus();
  };
  let loading = null;
  const loadStations = () => (loading ||= new F.Intercity().stations().then((all) => {
    const usable = all.filter((s) => s.city || (s.kod && s.epa));
    list.replaceChildren(...usable.map((s) => el("option", { value: s.name })));
    return all;
  }, (e) => {
    loading = null;
    throw e;
  }));
  open.addEventListener("click", () => {
    show(true);
    loadStations().catch((e) => say(e.message, true));
  });
  close.addEventListener("click", () => show(false));

  const changes = (plan) => plan.rides.length - 1;
  const clock = (stamp) => stamp.slice(11, 16);
  const times = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

  function summary(plan, stops) {
    const stand = F.standingMinutes(plan, stops);
    if (stand) return `${times(stand, "minute")} without a seat, ${times(plan.rides.length, "part")}`;
    if (!changes(plan)) return "One seat all the way";
    return `${times(changes(plan), "seat change")}, about ${Math.round(plan.distance)} m of walking`;
  }

  function rides(plan, stops, grid, prices) {
    const distance = F.distanceIn(grid.info);
    return el("ol", {}, ...plan.rides.map((r, n) => {
      const a = stops[r.start], b = stops[r.end], seat = r.seat && grid.info.get(r.seat);
      const prev = n && plan.rides[n - 1].seat;
      let move = null;
      if (seat && prev) {
        const old = grid.info.get(prev), where = old.wagon === seat.wagon ? "same wagon" : "different wagon";
        move = el("span", { className: "soft" }, F.sideBySide(old, seat) ? "Move to the seat next to yours. "
          : `Move about ${Math.round(distance(prev, r.seat))} m, ${where}. `);
      }
      return el("li", {},
        `${clock(a.dep)} ${a.station.name} → ${clock(b.arr)} ${b.station.name}`,
        seat
          ? el("b", {}, `Wagon ${seat.wagon}, seat ${seat.number}${seat.position ? ` (${seat.position})` : ""}`)
          : el("b", { className: "warn" }, "No seat free on this part"),
        move,
        seat ? el("a", { href: F.bookingLink(a, b), target: "_blank", rel: "noopener" }, "Open this ticket") : null,
        prices?.[n] ? ` ${prices[n].toFixed(2)} zł` : null);
    }));
  }

  function render(found) {
    results.replaceChildren(...found.map(({ train, stops, plans, grid, prices }) => {
      const [best, other] = plans;
      const priced = prices && prices.length > 1 && prices.every(Boolean);
      return el("div", { className: "train" },
        el("h3", {}, `${train.label}, ${clock(stops[best.rides[0].start].dep)}–${clock(stops[best.rides.at(-1).end].arr)}`),
        el("p", {}, summary(best, stops)),
        grid.prefer && !changes(best) && grid.info.get(best.rides[0].seat)?.position !== grid.prefer
          ? el("p", { className: "soft" }, `No ${grid.prefer} seat is free all the way.`) : null,
        rides(best, stops, grid, prices),
        priced ? el("p", {}, `Total ${prices.reduce((x, y) => x + y, 0).toFixed(2)} zł at full fare`) : null,
        other ? el("details", {}, el("summary", {}, `Less walking: ${summary(other, stops)}`),
          el("p", { className: "soft" }, "Not re-checked, so confirm on the seat map."), rides(other, stops, grid)) : null);
    }));
  }

  let controller = null;
  stop.addEventListener("click", () => controller?.abort());

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (controller) return;
    controller = new AbortController();
    go.disabled = true;
    stop.hidden = false;
    const wanted = +cls.value, kind = prefer.value, max = +limit.value, day = date.value;
    const api = new F.Intercity({ signal: controller.signal });
    const found = [], skipped = [];
    results.replaceChildren();
    try {
      say("Reading the station list…");
      const stations = await loadStations();
      const a = F.findStation(from.value, stations), b = F.findStation(to.value, stations);
      from.value = a.name;
      to.value = b.name;
      say("Looking up trains…");
      const inTime = (await api.trains(a, b, day))
        .filter((t) => clock(t.dep) >= after.value && clock(t.dep) <= before.value);
      // PKP also returns trains from other stations in the same city.
      const all = inTime.filter((t) => a.kods.has(t.fromKod) && b.kods.has(t.toKod));
      const elsewhere = inTime.length - all.length;
      for (const [n, train] of all.slice(0, max).entries()) {
        const log = (m) => say(`Train ${n + 1} of ${Math.min(max, all.length)}, ${train.label}: ${m}…`);
        try {
          log("reading the route");
          const stops = await api.route(train, stations);
          const result = { train, stops, ...(await F.planTrain(api, train, stops, a, b, wanted, kind, log)) };
          found.push(result);
          found.sort((x, y) => F.compare(x.plans[0], y.plans[0], x.stops, y.stops));
          render(found);
          log("reading prices");
          const prices = [];
          for (const r of result.plans[0].rides) {
            prices.push(r.seat ? await api.price(train, stops[r.start], stops[r.end], wanted).catch((e) => {
              if (e instanceof F.Blocked || e instanceof F.Stopped) throw e;
              return null;
            }) : null);
          }
          result.prices = prices;
          render(found);
        } catch (e) {
          if (!(e instanceof F.ApiError) || e instanceof F.Blocked) throw e;
          skipped.push(e.message);
        }
      }
      const parts = [];
      if (!all.length) parts.push("No direct PKP Intercity train matches.");
      if (found.length) parts.push("Best option first. Pick the exact seats on PKP's seat map and buy all parts in one go.");
      if (all.length > max) parts.push(`Checked ${max} of ${all.length} trains.`);
      if (elsewhere) {
        parts.push(`${times(elsewhere, "more train")} from or to other stations in the same city not checked. `
          + "Enter just the city name to include them.");
      }
      if (skipped.length) parts.push(`Skipped: ${skipped.join("; ")}.`);
      say(parts.join(" "), !found.length);
    } catch (e) {
      const tail = e instanceof F.Blocked ? " I stopped so it doesn't block your browser. Wait a while before trying again." : "";
      say(e.message + tail, !(e instanceof F.Stopped));
      if (!(e instanceof F.ApiError || e instanceof F.Stopped)) console.error("Seat finder:", e);
    } finally {
      controller = null;
      go.disabled = false;
      stop.hidden = true;
    }
  });
})();
