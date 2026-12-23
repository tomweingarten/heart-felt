# Heart Felt

Heart rate variability biofeedback in the browser, with a Polar H10 chest strap. It paces slow breathing and shows your heart speeding up and slowing down with each breath, so you can learn to feel it without the screen.

It's a personal project, not a medical device. If slow breathing makes you dizzy, breathe smaller or stop.

## What it does

- **Practice:** an optional resting minute, then 5, 10 or 15 minutes of paced breathing. A flower opens and closes with the breath; under it, your heart rate and your measured breath run over the guide. It fills the screen and hides everything else. Space starts, F toggles full screen.
- **Feel it first:** for one minute in three the chart disappears and you find the rhythm in your body. It comes back showing the minute you just felt.
- **Your breath:** the strap's accelerometer measures chest movement. The line shows timing and shape, not depth, and is left out when the signal isn't clear.
- **Smaller breaths:** a cue appears when you move much more air per minute than in that session's resting minute, so it needs one, spent fairly still. The threshold is a starting guess, not calibrated.
- **Find my rate:** two-minute blocks from 6.5 to 4.5 breaths a minute, ranked to find the rate where your heart responds most (after Shaffer & Meehan, 2020).
- **Progress:** practice time, resting HRV, swing per breath, and ratings before and after.

## Run it

You need Python 3 and a browser with Web Bluetooth: Chrome on Windows, macOS, ChromeOS, or Linux (there, turn on `chrome://flags/#enable-experimental-web-platform-features`). Safari doesn't have it.

```sh
python3 server.py        # then open http://localhost:8093
```

No strap? Open `http://localhost:8093/?sim` for a simulated one; nothing is saved.

Web Bluetooth needs `localhost` or https, so put the server behind an https proxy to use it from another device. It has no login: anyone who can reach it can read and add sessions. A `/biofeedback` path prefix is accepted.

Sessions are saved as files in `data/` and stay on your machine. Each session also keeps a recording in `data/raw/<id>.strap.json.gz`: the strap's packets as sent, connection drops, cues and the numbers shown, so results can be worked out again when the maths improves. To change the folder or port, or to chart nightly numbers from a sleep dashboard, copy `local.example.json` to `local.json` and keep the lines you need. The dashboard must answer `/api/timeline?start=YYYY-MM-DD&limit=N` with a list of `{date, hrv_rmssd, resp_rate, resting_hr}`. `deploy/heart-felt.service` is an example systemd unit.

## How it works

- `web/h10.js`: Bluetooth. Beat intervals come from the standard heart rate service, chest movement from Polar's accelerometer stream.
- `web/dsp.js`: the maths, with no page code. Beat cleaning, HRV, breathing, rate ranking.
- `web/sim.js`: a simulated body with a resonance at 5.25 breaths a minute.
- `tools/replay.mjs`: runs a saved recording through the current code again.
- `server.py`: static files and the session log, standard library only.

Two things learned from a real strap:

- **The H10 reports heartbeats late**, by about 1.8 s, while chest samples arrive almost at once. Each beat jolts the accelerometer, so `beatDelay` measures the difference and takes it out before comparing heart and breath.
- **Don't count samples to tell the time.** The "25 Hz" accelerometer rate is nominal, and a small error adds up to a visible lag. `ArrivalClock` uses the strap's own timestamps, lined up with the page through the smallest recent delay.
- **Slow breathing looks like noise to a beat filter.** The heart can slow by 30-40% within one beat late in an out-breath. A jump that large is only replaced if the next beat doesn't back it up.

## Tests

```sh
node test/dsp.test.mjs                      # signal processing against known answers
node test/h10.test.mjs                      # strap connection against a scripted fake Bluetooth device
npm install --no-save puppeteer-core        # once, for the browser test
mkdir -p /tmp/shots && BIOFEEDBACK_PORT=8095 BIOFEEDBACK_DATA=/tmp/hf-test python3 server.py &
CHROME=/usr/bin/google-chrome node test/e2e.cjs http://127.0.0.1:8095/ /tmp/shots
```

`git config core.hooksPath .githooks` turns on a check that blocks commits of sessions, settings and secrets.

## Licence

MIT. Poiret One and IBM Plex Mono are under the SIL Open Font License (`web/fonts/`).
