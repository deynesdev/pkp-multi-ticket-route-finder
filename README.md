# pkp-multi-ticket-route-finder

Finds a seat for a whole PKP Intercity trip when no single seat is free all the way. It splits
the trip into tickets for different seats on the same train, choosing the least time without a
seat, then the fewest seat changes, then the shortest walk between seats. You buy the tickets yourself.

## Browser add-on (Helium, Chrome and other Chromium browsers)

1. Open `helium://extensions` (`chrome://extensions` in Chrome) and turn on **Developer mode**.
2. Choose **Load unpacked** and pick the `extension` folder.
3. Open https://ebilet.intercity.pl and press **Seat finder** in the bottom right corner.

It asks PKP Intercity for nothing until you press **Find seats**, spaces requests out, and stops
at the first refusal. A sold-out train can take over 100 requests. It covers direct trains and one
traveller; walking distances between wagons are estimates.

Status: in Helium the live site answers the add-on's station, train and route requests. Reading real
seat maps has not been confirmed yet.

## Command line version

`seatbot.py` does the same from a terminal, but PKP Intercity's site does not answer it.

## Tests

    python3 -m unittest
    node tests/test_extension.cjs    # needs Playwright
