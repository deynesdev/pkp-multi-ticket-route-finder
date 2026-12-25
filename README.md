<div align="center">

# PKP Seat Finder

**Get a seat for your whole PKP Intercity trip, even when no single seat is free all the way. A browser add-on that splits the trip into tickets for different seats on the same train, with the fewest moves and the shortest walk between them.**

[![Platform](https://img.shields.io/badge/Platform-Helium%20·%20Chrome%20·%20Chromium-informational?style=flat-square&logo=googlechrome&logoColor=white)](#installation)
[![Status](https://img.shields.io/badge/Status-works%20on%20live%20trains-brightgreen?style=flat-square)](#project-status)
[![Manifest](https://img.shields.io/badge/Manifest-V3-blue?style=flat-square)](extension/manifest.json)
[![JavaScript](https://img.shields.io/badge/Built%20with-plain%20JavaScript-F7DF1E?style=flat-square&logo=javascript&logoColor=black)](extension/)
[![License](https://img.shields.io/badge/License-GPL--3.0--or--later-blue?style=flat-square)](LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/panel-dark.png">
  <img src="docs/panel-light.png" width="430" alt="The seat finder panel: one trip split into two tickets, seat 1 and then seat 2 in wagon 7">
</picture>

*The panel, shown with test data*

</div>

---

## Contents

- [Project status](#project-status)
- [What this project is for](#what-this-project-is-for)
- [What makes it special](#what-makes-it-special)
- [How it works](#how-it-works)
- [What is measured today](#what-is-measured-today)
- [Installation](#installation)
- [Using it](#using-it)
- [Troubleshooting](#troubleshooting)
- [Under the hood](#under-the-hood)
- [Roadmap](#roadmap)
- [Contributing](#contributing)
- [Credits](#credits)
- [License](#license)

## Project status

| | Status |
|---|---|
| Finding one seat for the whole trip | **Verified** on a live train |
| Splitting a trip with no seat free all the way | **Verified** on a live train |
| Whole-city search, such as all of Warszawa | **Verified** on a live train |
| Helium 0.23 (Chromium 159) on Fedora 44 | **Verified** |
| Chrome and other Chromium browsers | **Implemented**, not separately verified |
| 1st class | **Implemented**, not separately verified |
| Firefox | **Unavailable** |
| Trips with a change of train | **Unavailable**: search each train separately |
| Several travellers sitting together | **Unavailable** |
| Buying tickets | **Unavailable** on purpose: you choose and pay on PKP Intercity's site |

Labels used in this document: **Verified** = tested on the live site · **Implemented** = in the code, not fully tested · **Unavailable** = not there.

## What this project is for

**A train that looks sold out often is not.** Seat 61 may be free from Gdynia to Nowy Dwór and seat 54 from there to Warszawa, but the ticket search only offers a seat that is free for the entire trip.

PKP Seat Finder reads the seat map of every part of the route and works out which tickets to buy so you can sit the whole way.

> **Not affiliated with or endorsed by PKP Intercity.** It uses the same undocumented site data as the ticket page, so it can break at any time. Check PKP Intercity's terms before you use it. It never logs in, reserves or buys anything.

## What makes it special

| | |
|---|---|
| 🎯 **Checks every combination** | It does not just take the longest ticket and repeat. It finds the best chain of seats over the whole route. |
| 🪑 **Least moving around** | First the least time without a seat, then the fewest seat changes, then the shortest walk between seats. |
| 💺 **Your kind of seat** | Prefer a window, middle or aisle seat, and you get one if it is free. It never costs you an extra seat change. |
| 🏙️ **Whole cities** | Type `Warszawa` to use all its stations. The trip may start or end at whichever one gets you a better seat. |
| ✅ **Double-checked** | Each longer ticket in the best plan is looked up again as one ticket, because a seat free on each part is not always sold for the whole stretch. |
| ♿ **Leaves reserved seats alone** | Seats for wheelchair users, carers, cyclists and parents with small children are never suggested. |
| 🐢 **Careful with the site** | Requests are spaced out, there is a **Stop** button, and it gives up at the first refusal. |
| 🔒 **Private** | No permissions beyond running on ebilet.intercity.pl, no tracking, and nothing is sent anywhere else. |

## How it works

```mermaid
flowchart LR
    A["Your trip"] --> B["Direct trains<br/>that day"]
    B --> C{"One seat free<br/>all the way?"}
    C -->|yes| G["Wagon, seat, price<br/>and ticket links"]
    C -->|no| D["Seat map of each<br/>stop-to-stop part"]
    D --> E["Best chain of seats"]
    E --> F{"Still sold as<br/>whole tickets?"}
    F -->|yes| G
    F -->|no, try again| E
```

## What is measured today

**Setup.** Helium 0.23.4.1 on Fedora 44, home connection, 2nd class, one train per search, 25 December 2026.

| Train | Result | Time | Seat map requests |
|---|---|---|---|
| IC 15112, Warszawa → Gdynia, 28 December | One seat all the way, matching PKP Intercity's own seat map | 12 s | 13 |
| IC 51112, Gdynia → Warszawa, 27 December | No seat all the way; split into **2 tickets with 1 seat change** | 95 s | 212 |

**Known limits**
- Walking distances are estimates. Wagons are assumed to be coupled in number order.
- Prices are full fare. Two tickets can cost more than one.
- Seats can go while you are buying, so buy all parts in one go.

## Installation

1. Download `pkp-seat-finder.zip` from the [latest release](../../releases/latest) and unpack it, or clone this repository.
2. Open `helium://extensions` in Helium, or `chrome://extensions` in Chrome.
3. Turn on **Developer mode**.
4. Choose **Load unpacked** and pick the unpacked folder (`extension` if you cloned the repository).

Keep the folder: the browser loads the add-on from it each time.

## Using it

1. Open [ebilet.intercity.pl](https://ebilet.intercity.pl) and press **Seat finder** in the bottom right corner.
2. Enter the stations, date and times. A city name uses all its stations; a station name uses only that one.
3. Choose a **Preferred seat** if you care: window, middle or aisle. Middle seats exist only where three sit side by side. On a split trip, a preferred seat is worth up to about 10 m of extra walking.
4. Press **Find seats**. Start with one train, as a sold-out one can take a minute and a half.
5. Open each ticket from the list, pick the exact wagon and seat on PKP Intercity's seat map, and pay there.

## Troubleshooting

| What you see | What to do |
|---|---|
| No **Seat finder** button | Reload the page, and check that the add-on is turned on. |
| "PKP Intercity did not answer" or "refused" | The site turned the request away. Wait a while before trying again. |
| "No station matches" | PKP Intercity may not stop there. Use the nearest station it serves. |
| "Trains from or to other stations not checked" | Enter just the city name to include them. |
| "No seat map published" | That train has no seat map, so it cannot be checked. |

## Under the hood

| Path | What it is |
|---|---|
| [`extension/core.js`](extension/core.js) | Site requests, seat map reading and the seat planner |
| [`extension/panel.js`](extension/panel.js) | The button and panel |
| [`tests/test_extension.cjs`](tests/test_extension.cjs) | Runs the real add-on in Chromium against a stand-in site, and checks the planner against brute force |
| [`seatbot.py`](seatbot.py) | The first, command-line version. **Does not work today:** PKP Intercity's site does not answer it |

The planner works through the route part by part, keeping the shortest walk to every free seat for each number of changes. You only ever move when your seat is about to be taken, since moving earlier never helps. That keeps it fast even with hundreds of seats.

```
node tests/test_extension.cjs    # needs Playwright
python3 -m unittest              # the command-line version
```

## Roadmap

Ideas, not promises:

- [ ] An "arrive before" time
- [ ] Trips with a change of train
- [ ] Two or more people sitting together
- [ ] A Polish version of the panel
- [ ] Firefox

## Contributing

Bug reports are welcome. Include the train number, the date, and the message shown in the panel. Leave out anything personal, such as ticket numbers.

## Credits

The code here is original. These projects showed how PKP Intercity's seat data is laid out:

- **[Szypkoo/seat-scout](https://github.com/Szypkoo/seat-scout)**
- **[krzsmal/TrickyTrain](https://github.com/krzsmal/TrickyTrain)**
- **[jakubkaminski167951/intercity-bot](https://github.com/jakubkaminski167951/intercity-bot)**

---

## License

Licensed under the **GNU General Public License v3.0 or later** (`GPL-3.0-or-later`). See [LICENSE](LICENSE) for details.
