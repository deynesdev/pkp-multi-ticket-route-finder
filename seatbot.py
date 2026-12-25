#!/usr/bin/env python3
"""Find a seat for a whole PKP Intercity trip, even when no single seat is free all the way.

    python3 seatbot.py "Warszawa Centralna" "Gdynia Główna" 2027-01-04 --from-time 14:00

For every direct train it reads the seat map of each stop-to-stop leg, then picks the
chain of tickets with (1) the least time without a seat, (2) the fewest seat changes,
(3) the shortest total walk between consecutive seats. Read-only: it never buys anything.
"""
import argparse
import http.client
import json
import re
import sys
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

GATEWAY = "https://api-gateway.intercity.pl"
DEVICE = 956
APP_VERSION = "1.6.24_desktop"
CACHE = Path.home() / ".cache" / "pkp-seat-bot" / "stations.json"

WAGON_LENGTH_M = 26.0
WAGON_WIDTH_M = 2.8
REROUTE_MIN_SAVING_M = 5.0   # an extra change is only worth mentioning if it saves this much


class ApiError(Exception):
    pass


class Blocked(ApiError):
    """The site refused us; carrying on would only make it worse."""


# ------------------------------------------------------------------ model
@dataclass(frozen=True)
class Seat:
    wagon: int
    number: int


@dataclass(frozen=True)
class SeatInfo:
    free: bool
    x: float              # metres along the wagon
    y: float              # metres across the wagon
    position: str = ""    # window / aisle / middle


@dataclass(frozen=True)
class Station:
    name: str
    kod: int              # used by search and price
    epa: int              # used by seat maps
    eva: int              # used by routes


@dataclass(frozen=True)
class Stop:
    station: Station
    arr: str
    dep: str


@dataclass(frozen=True)
class Train:
    category: str
    number: int
    name: str
    dep: str
    arr: str

    def __str__(self):
        return f"{self.category} {self.number}" + (f" {self.name}" if self.name else "")


@dataclass(frozen=True)
class Ride:
    """One ticket: stops[start] -> stops[end]. seat is None where nothing is free."""
    start: int
    end: int
    seat: Seat | None


@dataclass
class Plan:
    rides: list
    distance: float       # metres walked between consecutive seats

    @property
    def changes(self):
        return len(self.rides) - 1


@dataclass
class Grid:
    """Free seats per leg, plus where every seat is."""
    free: list                                   # list[set[Seat]]
    info: dict = field(default_factory=dict)     # Seat -> SeatInfo

    def distance(self, a, b):
        # Sorted wagon numbers stand in for coupling order; the site shows no other order.
        if not hasattr(self, "_order"):
            self._order = {w: i for i, w in enumerate(sorted({s.wagon for s in self.info}))}
        ia, ib = self.info[a], self.info[b]
        ax = self._order[a.wagon] * WAGON_LENGTH_M + ia.x
        bx = self._order[b.wagon] * WAGON_LENGTH_M + ib.x
        return abs(ax - bx) + abs(ia.y - ib.y)


# ------------------------------------------------------------------ solver
def solve_run(grid, start, end):
    """Best plan for each useful number of changes over legs [start, end), fewest first.

    Every leg in the range must have a free seat. Distance is a metric, so moving out of a
    seat before it is taken never helps: moves are only tried from seats that stop being free.
    """
    layers = [{0: {s: (0.0, None) for s in grid.free[start]}}]   # changes -> seat -> (cost, prev)
    for leg in range(start + 1, end):
        now, layer = grid.free[leg], {}
        for k, seats in layers[-1].items():
            for s, (cost, _) in seats.items():
                if s in now:
                    slot = layer.setdefault(k, {})
                    if s not in slot or cost < slot[s][0]:
                        slot[s] = (cost, s)
                    continue
                slot = layer.setdefault(k + 1, {})
                for t in now:
                    c = cost + grid.distance(s, t)
                    if t not in slot or c < slot[t][0]:
                        slot[t] = (c, s)
        layers.append(layer)

    plans, best = [], float("inf")
    for k in sorted(layers[-1]):
        # Ties go to a window seat, then to the lowest wagon and number.
        seat, (cost, _) = min(layers[-1][k].items(), key=lambda kv: (
            round(kv[1][0], 6), grid.info[kv[0]].position != "window", kv[0].wagon, kv[0].number))
        if cost >= best - (REROUTE_MIN_SAVING_M if plans else 0):
            continue
        best = cost
        rides, ride_end, changes = [], end, k
        for leg in range(end - 1, start - 1, -1):
            prev = layers[leg - start][changes][seat][1]
            if prev != seat:
                rides.append(Ride(leg, ride_end, seat))
                seat, ride_end, changes = prev, leg, changes - 1
        plans.append(Plan(rides[::-1], cost))
    return plans


def solve(grid):
    """Plans for the whole trip. plans[0] has the fewest changes; later ones trade
    extra changes for less walking. Legs with no free seat at all become standing rides."""
    runs, i, n = [], 0, len(grid.free)
    while i < n:
        j = i + 1
        while j < n and bool(grid.free[j]) == bool(grid.free[i]):
            j += 1
        runs.append(solve_run(grid, i, j) if grid.free[i] else [Plan([Ride(i, j, None)], 0.0)])
        i = j
    combos = [Plan([], 0.0)]
    for options in runs:
        combos = [Plan(c.rides + o.rides, c.distance + o.distance) for c in combos for o in options]
    front = []
    for p in sorted(combos, key=lambda p: (len(p.rides), p.distance)):
        if not front or p.distance < front[-1].distance - REROUTE_MIN_SAVING_M:
            front.append(p)
    return front


# ------------------------------------------------------------------ seat map parsing
# Seats reserved for wheelchair users, carers, cyclists and parents with small children.
RESTRICTED = re.compile(r"wozk|\bozn\b|niepeln|opiekun|inwalid|rower|dzieck|wheelchair|bicycle|child")


def plain(text):
    text = unicodedata.normalize("NFKD", text.lower().replace("ł", "l"))
    return "".join(c for c in text if not unicodedata.combining(c))


def _tag(el):
    return el.tag.rsplit("}", 1)[-1].lower() if isinstance(el.tag, str) else ""


def _num(value):
    m = re.match(r"\s*(-?\d+(?:\.\d+)?)", value or "")
    return float(m.group(1)) if m else None


def parse_wagon(svg, wagon, default_class, wanted_class):
    """Seat -> SeatInfo for ordinary seats of the wanted class."""
    root = ET.fromstring(svg)
    box = [float(v) for v in re.split(r"[\s,]+", (root.get("viewBox") or "").strip()) if v]
    width = _num(root.get("width")) if "%" not in (root.get("width") or "%") else None
    height = _num(root.get("height")) if "%" not in (root.get("height") or "%") else None
    if len(box) == 4:
        width, height = box[2], box[3]
    raw = []
    for g in root.iter():
        label = plain(g.get("aria-label") or "")
        m = re.search(r"\b(?:miejsce|seat)\s+(\d+)", label)
        if _tag(g) != "g" or not m:
            continue
        notes, xy, exact = [label], None, False
        for el in g.iter():
            if _tag(el) in ("title", "special"):
                notes += [plain(el.text or "")] + [plain(v) for v in el.attrib.values()]
            if not exact and _tag(el) in ("rect", "image"):
                x, y = _num(el.get("x")), _num(el.get("y"))
                marked = bool({"place-rect", "place"} & set((el.get("class") or "").split()))
                if x is not None and y is not None and (xy is None or marked):
                    xy, exact = (x, y), marked
        if any(RESTRICTED.search(n) for n in notes):
            continue
        c = re.search(r"\b(?:klasa|class)\s+([12])\b", label)
        data_class = (g.get("data-class") or "").lower()
        cls = int(c.group(1)) if c else 1 if "first" in data_class else 2 if "second" in data_class else default_class
        if cls != wanted_class:
            continue
        free = bool(re.search(r"\b(wolne|free)\b", label))
        position = next((en for pl, en in (("okno", "window"), ("korytarz", "aisle"), ("srodek", "middle"))
                         if pl in label), "")
        raw.append((Seat(wagon, int(m.group(1))), free, xy, position))
    if raw and any(r[2] is None for r in raw):
        raise ApiError(f"wagon {wagon}: seat map has no coordinates")
    if not raw:
        return {}
    width = width or max(r[2][0] for r in raw) or 1
    height = height or max(r[2][1] for r in raw) or 1
    # Maps drawn upright have the train running along y.
    along, across, length, breadth = (0, 1, width, height) if width >= height else (1, 0, height, width)
    out = {}
    for seat, free, xy, position in raw:
        info = SeatInfo(free, xy[along] / length * WAGON_LENGTH_M, xy[across] / breadth * WAGON_WIDTH_M, position)
        if seat not in out or free and not out[seat].free:
            out[seat] = info
    return out


# ------------------------------------------------------------------ PKP Intercity API
def compact(stamp):
    return re.sub(r"\D", "", stamp)[:12]


def _int(v):
    try:
        return int(v)
    except (TypeError, ValueError):
        return 0


class Intercity:
    def __init__(self, gap=0.25, workers=4):
        self.gap, self.workers = gap, workers
        self._lock, self._next = threading.Lock(), 0.0
        self._stop = threading.Event()
        self._answered = False

    def _fetch(self, path, body=None):
        headers = {"Accept": "application/json, text/plain, */*", "Accept-Language": "pl-PL,pl;q=0.9",
                   "User-Agent": "Mozilla/5.0 (compatible; pkp-seat-bot)"}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        for attempt in range(3):
            if self._stop.is_set():
                raise Blocked("stopped after the site refused a request")
            with self._lock:
                slot = max(self._next, time.monotonic())
                self._next = slot + self.gap
            time.sleep(max(0, slot - time.monotonic()))
            try:
                req = urllib.request.Request(GATEWAY + path, data=data, headers=headers)
                with urllib.request.urlopen(req, timeout=20) as r:
                    text = r.read().decode("utf-8")
                    self._answered = True
                    return text
            except urllib.error.HTTPError as e:
                if e.code in (403, 429):
                    self._stop.set()
                    raise Blocked(f"PKP Intercity refused the request (HTTP {e.code}); try again later")
                if e.code < 500 or attempt == 2:
                    raise ApiError(f"HTTP {e.code} for {path}")
            except (OSError, http.client.HTTPException) as e:
                # Its bot protection drops or ignores connections instead of answering.
                if not self._answered:
                    self._stop.set()
                    raise Blocked(f"PKP Intercity did not answer ({e or type(e).__name__}). It may be refusing "
                                  "automated requests from this network, or be down: check ebilet.intercity.pl "
                                  "in your browser")
                if attempt == 2:
                    raise ApiError(f"network error: {e}")
            time.sleep(1 + attempt)

    def _json(self, path, body=None):
        text = self._fetch(path, body)
        try:
            out = json.loads(text)
        except ValueError:
            raise ApiError(f"unexpected non-JSON answer from {path}")
        if isinstance(out, dict) and out.get("bledy"):
            raise ApiError(f"PKP Intercity: {json.dumps(out['bledy'], ensure_ascii=False)[:300]}")
        return out

    def _post(self, service, method, **body):
        return self._json(f"/server/public/endpoint/{service}",
                          {"metoda": method, "wersja": APP_VERSION, "urzadzenieNr": DEVICE, "jezyk": "PL", **body})

    def stations(self):
        if CACHE.exists() and time.time() - CACHE.stat().st_mtime < 30 * 86400:
            rows = json.loads(CACHE.read_text("utf-8"))
        else:
            rows = [[s["nazwa"].strip(), _int(s.get("kod")), _int(s.get("kodEPA")), _int(s.get("kodEVA"))]
                    for s in self._post("Aktualizacja", "pobierzStacje")["stacje"] if s.get("nazwa")]
            CACHE.parent.mkdir(parents=True, exist_ok=True)
            CACHE.write_text(json.dumps(rows, ensure_ascii=False), "utf-8")
        return [Station(*r) for r in rows]

    def trains(self, a, b, date):
        out = self._post("Pociagi", "wyszukajPolaczenia",
                         dataWyjazdu=f"{date} 00:00:00", dataPrzyjazdu=f"{date} 23:59:59",
                         stacjaWyjazdu=a.kod, stacjaPrzyjazdu=b.kod, stacjePrzez=[],
                         polaczeniaBezposrednie=1, polaczeniaNajszybsze=0, liczbaPolaczen=0,
                         liczbaPrzesiadekMax=0, czasNaPrzesiadkeMin=5, czasNaPrzesiadkeMax=1440,
                         kategoriePociagow=[], kodyPrzewoznikow=[], rodzajeMiejsc=[], typyMiejsc=[],
                         atrybutyHandlowe=[], braille=0)
        return [Train(t["kategoriaPociagu"], _int(t["nrPociagu"]), t.get("nazwaPociagu") or "",
                      t["dataWyjazdu"], t["dataPrzyjazdu"])
                for c in out.get("polaczenia") or [] if len(c["pociagi"]) == 1 for t in c["pociagi"]]

    def route(self, train, a, b, stations):
        """Stops from a to b where a ticket may start or end."""
        out = self._post("Pociagi", "pobierzTrasePrzejazdu", dataWyjazdu=train.dep.replace(" ", "T"),
                         stacjaWyjazdu=str(a.eva), stacjaPrzyjazdu=str(b.eva), numerPociagu=train.number)
        rows = (out.get("trasePrzejezdu") or {}).get("trasaPrzejazdu") or []
        by_code = {s.eva: s for s in stations if s.eva}
        by_name = {plain(s.name): s for s in stations}
        stops = []
        for r in rows:
            st = by_code.get(_int(r.get("stacja"))) or by_name.get(plain(r.get("nazwaStacji") or ""))
            if st == a:
                stops = [Stop(st, r.get("dataPrzyjazdu") or "", r["dataWyjazdu"])]
            elif st == b and stops:
                return stops + [Stop(st, r["dataPrzyjazdu"], r.get("dataWyjazdu") or "")]
            elif (stops and st and st.epa and r.get("dozwoloneWsiadanie") and r.get("dozwoloneWysiadanie")
                  and r.get("dataPrzyjazdu") and r.get("dataWyjazdu")):
                stops.append(Stop(st, r["dataPrzyjazdu"], r["dataWyjazdu"]))
        raise ApiError(f"{train}: route from {a.name} to {b.name} not found in the answer")

    def seats(self, train, start, end, cls, only_wagon=None):
        """Seat -> SeatInfo for one ticket from stop `start` to stop `end`."""
        dep, arr, a, b = compact(start.dep), compact(end.arr), start.station.epa, end.station.epa
        cat = urllib.parse.quote(train.category)
        consist = self._json(f"/grm/sklad/wbnet/{cat}/{train.number}/{arr}/{a}/{dep}/{b}")
        if "wagony" not in consist:
            raise ApiError(f"{train}: no seat map published")
        first = {_int(w) for w in consist.get("klasa1") or []}
        second = {_int(w) for w in consist.get("klasa2") or []}
        closed = {_int(w) for w in consist.get("wagonyNiedostepne") or []}
        schemas = consist.get("wagonySchemat") or {}
        wagons = [w for w in map(_int, consist["wagony"])
                  if w in (first if cls == 1 else second) and w not in closed and str(w) in schemas
                  and only_wagon in (None, w)]

        def one(w):
            schema = urllib.parse.quote(str(schemas[str(w)]), safe=",")
            svg = self._fetch(f"/grm/wagon/svg/wbnet/{cat}/{train.number}/{w}/{schema}/{dep}/{arr}/{a}/{b}")
            try:
                return parse_wagon(svg, w, 1 if w in first and w not in second else 2, cls)
            except ET.ParseError as e:
                raise ApiError(f"{train} wagon {w}: unreadable seat map ({e})")

        out = {}
        with ThreadPoolExecutor(self.workers) as pool:
            for part in pool.map(one, wagons):
                out.update(part)
        return out

    def price(self, train, start, end, cls):
        """Full-fare price in zł, or None if the site quotes none."""
        out = self._post("Sprzedaz", "sprawdzCenyLite", biletTyp=1, ofertyZaznaczone=[],
                         polaczenia=[{"idPolaczenia": 1, "odcinki": [{
                             "wyjazdData": start.dep, "stacjaOdKod": start.station.kod,
                             "stacjaDoKod": end.station.kod, "pociagNr": train.number,
                             "kategoriaPociagu": train.category}]}],
                         podrozni=[{"kodZakupowyZnizki": 1010}])
        for c in out.get("cenyPolaczen") or []:
            for p in c.get("ceny") or []:
                if p.get("klasa") == cls and p.get("cena"):
                    return p["cena"] / 100
        return None


# ------------------------------------------------------------------ putting it together
def find_station(query, stations):
    q = plain(query).strip()
    words = q.split()
    exact = [s for s in stations if plain(s.name) == q]
    if exact:
        return exact[0]

    def matches(s):      # "warszawa centralna" should find "Warszawa Centr."
        name = re.findall(r"\w+", plain(s.name))
        return len(name) >= len(words) and all(
            n.startswith(w) or (len(n) >= 2 and w.startswith(n)) for w, n in zip(words, name))
    hits = [s for s in stations if s.kod and s.epa and matches(s)]
    if len(hits) == 1:
        return hits[0]
    if not hits:
        raise ApiError(f"no station matches {query!r}")
    raise ApiError(f"{query!r} is ambiguous, use one of: " + ", ".join(sorted(s.name for s in hits)[:20]))


def plan_train(api, train, stops, cls, log=lambda m: None):
    """Returns (plans, grid). plans[0] is re-checked against real ticket-length seat maps."""
    whole = api.seats(train, stops[0], stops[-1], cls)
    legs = len(stops) - 1
    if any(i.free for i in whole.values()):
        grid = Grid([{s for s, i in whole.items() if i.free}] * legs, whole)
        return solve(grid), grid
    grid = Grid([], dict(whole))
    for n in range(legs):
        log(f"reading seats {n + 1}/{legs}: {stops[n].station.name} - {stops[n + 1].station.name}")
        seen = api.seats(train, stops[n], stops[n + 1], cls)
        for s, i in seen.items():
            grid.info.setdefault(s, i)
        grid.free.append({s for s, i in seen.items() if i.free})
    if not grid.info:
        raise ApiError(f"{train}: no class {cls} seats on the seat map")
    # A seat free on each leg might still not be sold for the longer stretch, so ask.
    checked = {}
    for _ in range(20):
        plans = solve(grid)
        bad = None
        for r in plans[0].rides:
            if r.seat is None or r.end - r.start == 1:
                continue
            if r not in checked:
                log(f"confirming wagon {r.seat.wagon} seat {r.seat.number}")
                now = api.seats(train, stops[r.start], stops[r.end], cls, r.seat.wagon).get(r.seat)
                checked[r] = bool(now and now.free)
            if not checked[r]:
                bad = r
                break
        if bad is None:
            return plans, grid
        for leg in range(bad.start, bad.end):
            grid.free[leg].discard(bad.seat)
    raise ApiError(f"{train}: seats keep disappearing while being checked, try again")


def minutes(a, b):
    return int((datetime.fromisoformat(b) - datetime.fromisoformat(a)).total_seconds() // 60)


def standing(plan, stops):
    return sum(minutes(stops[r.start].dep, stops[r.end].arr) for r in plan.rides if r.seat is None)


def booking_link(start, end):
    return "https://ebilet.intercity.pl/wyszukiwanie?" + urllib.parse.urlencode({
        "dwyj": start.dep[:10], "swyj": start.station.kod, "sprzy": end.station.kod,
        "time": start.dep[11:16], "polbez": 1, "ticket100": 1010})


def describe(plan, stops, grid, prices=None, links=True):
    lines, prev = [], None
    for n, r in enumerate(plan.rides):
        a, b = stops[r.start], stops[r.end]
        where = "NO SEAT FREE (standing)"
        if r.seat:
            pos = grid.info[r.seat].position
            where = f"wagon {r.seat.wagon}, seat {r.seat.number}" + (f" ({pos})" if pos else "")
            if prev:
                d = grid.distance(prev, r.seat)
                same = "same wagon" if prev.wagon == r.seat.wagon else "other wagon"
                where += f"  <- move ~{d:.0f} m, {same}"
        price = f"  {prices[n]:.2f} zł" if prices and prices[n] is not None else ""
        lines.append(f"  {n + 1}. {a.dep[11:16]} {a.station.name} -> {b.arr[11:16]} {b.station.name}: {where}{price}")
        if links and r.seat:
            lines.append(f"     {booking_link(a, b)}")
        prev = r.seat
    return "\n".join(lines)


def summary(plan, stops):
    stand = standing(plan, stops)
    if stand:
        return f"{plan.changes} change(s), {stand} min without a seat"
    if not plan.changes:
        return "one seat all the way"
    return f"{plan.changes} seat change(s), ~{plan.distance:.0f} m of walking in total"


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("origin")
    ap.add_argument("destination")
    ap.add_argument("date", help="YYYY-MM-DD")
    ap.add_argument("--from-time", default="00:00", metavar="HH:MM", help="earliest departure")
    ap.add_argument("--to-time", default="23:59", metavar="HH:MM", help="latest departure")
    ap.add_argument("--train", type=int, action="append", help="only this train number (repeatable)")
    ap.add_argument("--class", dest="cls", type=int, choices=(1, 2), default=2)
    ap.add_argument("--limit", type=int, default=5, help="check at most this many trains (default 5)")
    a = ap.parse_args(argv)
    try:
        for v, f in ((a.date, "%Y-%m-%d"), (a.from_time, "%H:%M"), (a.to_time, "%H:%M")):
            if datetime.strptime(v, f).strftime(f) != v:
                raise ValueError
    except ValueError:
        ap.error(f"bad date or time: {v!r} (use YYYY-MM-DD and HH:MM)")

    tty = sys.stderr.isatty()

    def log(msg):
        print(f"\r\033[K{msg}" if tty else msg, end="" if tty else "\n", file=sys.stderr, flush=True)

    api, results = Intercity(), []
    try:
        stations = api.stations()
        origin, dest = find_station(a.origin, stations), find_station(a.destination, stations)
        trains = [t for t in api.trains(origin, dest, a.date)
                  if a.from_time <= t.dep[11:16] <= a.to_time and (not a.train or t.number in a.train)]
        if not trains:
            print("No direct PKP Intercity train matches.")
            return 1
        if len(trains) > a.limit:
            print(f"{len(trains)} trains match; checking the first {a.limit} (raise --limit for more).")
        for t in trains[:a.limit]:
            try:
                stops = api.route(t, origin, dest, stations)
                plans, grid = plan_train(api, t, stops, a.cls, lambda m, t=t: log(f"{t}: {m}"))
                results.append((t, stops, plans, grid))
            except Blocked:
                raise
            except ApiError as e:
                log("")
                print(f"Skipped {t} ({t.dep[11:16]}): {e}")
        log("")
    except Blocked as e:
        log("")
        print(f"Stopped: {e}", file=sys.stderr)
        if not results:
            return 2
    except ApiError as e:
        log("")
        print(f"Error: {e}", file=sys.stderr)
        return 2
    if not results:
        return 1

    results.sort(key=lambda r: (standing(r[2][0], r[1]), r[2][0].changes, r[2][0].distance, r[0].dep))
    print(f"\n{origin.name} -> {dest.name}, {a.date}, class {a.cls}. Best first:")
    for n, (t, stops, plans, grid) in enumerate(results):
        best = plans[0]
        print(f"\n{'* ' if n == 0 else ''}{t}  {t.dep[11:16]}-{t.arr[11:16]}: {summary(best, stops)}")
        prices = []
        for r in best.rides:
            try:
                prices.append(api.price(t, stops[r.start], stops[r.end], a.cls) if r.seat else None)
            except ApiError:
                prices.append(None)
        print(describe(best, stops, grid, prices))
        if best.changes and all(p is not None for p in prices):
            print(f"  Total: {sum(prices):.2f} zł (full fare)")
        if len(plans) > 1:
            print(f"  Alternative, less walking (not re-checked): {summary(plans[1], stops)}")
            print(describe(plans[1], stops, grid, links=False))
    print("\nPick the exact wagon and seat on the seat map when buying, and buy all parts in one go.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
