import contextlib
import io
import itertools
import random
import unittest
from unittest import mock

import seatbot as sb
from seatbot import Grid, Seat, SeatInfo, Station, Stop, Train


def brute(grid):
    """Fewest changes then shortest walk, by trying every seat sequence."""
    best = None
    for seq in itertools.product(*grid.free):
        moves = [(a, b) for a, b in zip(seq, seq[1:]) if a != b]
        key = (len(moves), round(sum(grid.distance(a, b) for a, b in moves), 6))
        best = key if best is None or key < best else best
    return best


class Solver(unittest.TestCase):
    def test_matches_brute_force(self):
        rng = random.Random(1)
        for _ in range(400):
            info = {Seat(rng.randint(1, 3), n): SeatInfo(True, rng.uniform(0, 26), rng.uniform(0, 2.8))
                    for n in range(rng.randint(2, 6))}
            grid = Grid([set(rng.sample(sorted(info, key=str), rng.randint(1, min(4, len(info)))))
                         for _ in range(rng.randint(1, 5))], info)
            plan = sb.solve(grid)[0]
            self.assertEqual((plan.changes, round(plan.distance, 6)), brute(grid))
            covered = [leg for r in plan.rides for leg in range(r.start, r.end)]
            self.assertEqual(covered, list(range(len(grid.free))))
            for r in plan.rides:
                self.assertTrue(all(r.seat in grid.free[leg] for leg in range(r.start, r.end)))

    def test_leg_without_seats_is_standing(self):
        a = Seat(1, 1)
        plan = sb.solve(Grid([{a}, set(), {a}], {a: SeatInfo(True, 0, 0)}))[0]
        self.assertEqual([(r.start, r.end, r.seat) for r in plan.rides], [(0, 1, a), (1, 2, None), (2, 3, a)])

    def test_offers_extra_change_when_it_saves_walking(self):
        a, b, c, d = Seat(1, 1), Seat(9, 1), Seat(1, 2), Seat(1, 3)
        info = {a: SeatInfo(True, 0, 0), b: SeatInfo(True, 0, 0), c: SeatInfo(True, 1, 0), d: SeatInfo(True, 2, 0)}
        plans = sb.solve(Grid([{a}, {b, c}, {b, d}], info))
        self.assertEqual([p.changes for p in plans], [1, 2])


def svg(free, total=4):
    seats = "".join(
        f'<g id="s-grp-{n}" aria-label="Miejsce {n}, {"Wolne" if n in free else "Zajęte"} , klasa 2, okno, niewybrane'
        f'{", dla osoby na wózku" if n == total else ""}"><rect class="place-rect" x="{n * 100}" y="10"/>'
        f'<text>{n}</text></g>' for n in range(1, total + 1))
    return f'<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="100">{seats}</svg>'


class Parser(unittest.TestCase):
    def test_seats(self):
        seats = sb.parse_wagon(svg({2, 4}), 7, 2, 2)
        self.assertEqual({s.number: i.free for s, i in seats.items()}, {1: False, 2: True, 3: False})
        self.assertAlmostEqual(seats[Seat(7, 2)].x, 5.2)
        self.assertEqual(seats[Seat(7, 2)].position, "window")
        self.assertEqual(sb.parse_wagon(svg({2}), 7, 2, 1), {})

    def test_station_lookup(self):
        names = ["Warszawa Centr.", "Warszawa Wsch.", "Gdynia Gł.", "Łódź Fabr."]
        st = [Station(n, i + 1, i + 1, i + 1) for i, n in enumerate(names)]
        self.assertEqual(sb.find_station("warszawa centralna", st).name, "Warszawa Centr.")
        self.assertEqual(sb.find_station("Gdynia Główna", st).name, "Gdynia Gł.")
        self.assertEqual(sb.find_station("lodz", st).name, "Łódź Fabr.")
        with self.assertRaises(sb.ApiError):
            sb.find_station("Warszawa", st)


class FakeSite(sb.Intercity):
    """Answers at the HTTP level. taken[seat] = legs on which it is sold."""
    stops = "ABCD"
    taken = {1: {2}, 2: {0}, 3: {0, 1, 2}}
    unsellable = set()      # (seat, start, end) refused even though each leg is free

    def __init__(self):
        super().__init__(gap=0)

    def _fetch(self, path, body=None):
        import json
        if body and body["metoda"] == "pobierzStacje":
            return json.dumps({"stacje": [{"nazwa": f"Stacja {c}", "kod": i + 1, "kodEPA": 10 + i, "kodEVA": 20 + i}
                                          for i, c in enumerate(self.stops)]})
        if body and body["metoda"] == "wyszukajPolaczenia":
            return json.dumps({"polaczenia": [{"pociagi": [{
                "kategoriaPociagu": "IC", "nrPociagu": 1, "nazwaPociagu": "TEST",
                "dataWyjazdu": "2027-01-04 10:05:00", "dataPrzyjazdu": "2027-01-04 13:00:00"}]}]})
        if body and body["metoda"] == "pobierzTrasePrzejazdu":
            return json.dumps({"trasePrzejezdu": {"trasaPrzejazdu": [{
                "stacja": 20 + i, "nazwaStacji": f"Stacja {c}", "dozwoloneWsiadanie": True, "dozwoloneWysiadanie": True,
                "dataPrzyjazdu": f"2027-01-04 {10 + i}:00:00", "dataWyjazdu": f"2027-01-04 {10 + i}:05:00"}
                for i, c in enumerate(self.stops)]}})
        if body:
            return json.dumps({"cenyPolaczen": [{"ceny": [{"klasa": 2, "cena": 1500}]}]})
        if "/sklad/" in path:
            return json.dumps({"wagony": [7], "klasa1": [], "klasa2": [7], "wagonySchemat": {"7": "X"}})
        a, b = (int(v) - 10 for v in path.split("/")[-2:])
        free = {s for s, legs in self.taken.items()
                if not legs & set(range(a, b)) and (s, a, b) not in self.unsellable}
        return svg(free)


class EndToEnd(unittest.TestCase):
    def run_cli(self, site):
        out = io.StringIO()
        cache = mock.Mock(**{"exists.return_value": False})
        with mock.patch.object(sb, "Intercity", site), mock.patch.object(sb, "CACHE", cache), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            code = sb.main(["Stacja A", "Stacja D", "2027-01-04"])
        return code, out.getvalue()

    def test_split(self):
        code, out = self.run_cli(FakeSite)
        self.assertEqual(code, 0)
        self.assertIn("1 seat change(s), ~3 m", out)
        self.assertIn("10:05 Stacja A -> 12:00 Stacja C: wagon 7, seat 1", out)
        self.assertIn("12:05 Stacja C -> 13:00 Stacja D: wagon 7, seat 2", out)
        self.assertIn("Total: 30.00", out)

    def test_replans_when_long_ticket_is_refused(self):
        class Site(FakeSite):
            taken = {1: {2}, 2: {0}, 3: {1, 2}}
            unsellable = {(1, 0, 2)}
        _, out = self.run_cli(Site)
        self.assertIn("Stacja A -> 11:00 Stacja B: wagon 7, seat 3", out)
        self.assertIn("Stacja B -> 13:00 Stacja D: wagon 7, seat 2", out)

    def test_direct_seat_wins(self):
        class Site(FakeSite):
            taken = {1: set(), 2: {0}}
        self.assertIn("one seat all the way", self.run_cli(Site)[1])


if __name__ == "__main__":
    unittest.main()
