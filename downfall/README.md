# Safe Cracker — A Digital Board Game

Safe Cracker is a two-player browser game about a vertical machine of shared wheels, plus a single-player safe dial. Turn a wheel, let your numbered discs ride the notches, and get all ten discs into the tray in order before your opponent — without being able to see what is happening on the other side of the board.

Play **pass-and-play** on one device, **online** with a room code through a [LANPub](../lanpub/) server on your home Wi-Fi, or take on **The Dial** solo. The game is a static site with no build step or framework — online play only needs an address for a LANPub server running on your network (one can run on a spare Android phone).

![Safe Cracker board](screenshot.png)

## Play

Serve the folder over HTTP (ES modules do not load from `file://`):

```bash
cd Downfall
python3 -m http.server 8000
```

Open <http://localhost:8000/>.

- **Pass & Play** — two players take turns on one device. Between turns a pass screen hides the board completely.
- **Play Online** — one player creates a room and shares the 5-character code; the other joins with it. Each player sees only their own side of the board. Moves are exchanged through a LANPub server on your local network.
- **Solo Crack: The Dial** — one 100-position safe dial with a hidden 3–5 step combination. Turn it clockwise and anticlockwise; sound and vibration tell you when a step lands. There is no fail state.

A direct local game can be opened with `?play=local`. A room code can be pre-filled with `?room=ABCDE`.

## Rules

Each player controls two colours with five numbered discs each:

| Player | Colours |
| --- | --- |
| Player 1 | Yellow and Green |
| Player 2 | Red and Orange |

Both players share the same wheels, but the notches on each side are arranged differently.

1. On your turn, choose **one wheel** and turn it as far as you like, in either direction. One click = one notch.
2. Discs sitting in that wheel's notches ride around and drop into the next route when a notch reaches an exit. A disc can also settle straight into a waiting entry on the next wheel.
3. **Each notch can pick up only one disc per turn, and each exit can release only one disc per turn.** Keep spinning if you like, but a notch that has already taken a disc or an exit that has already delivered one stays empty until your next turn.
4. You must keep turning the same wheel for the rest of your turn.
5. You cannot turn the same wheel that was turned on the previous turn.
6. End your turn after at least one click.
7. For each colour, discs must reach the bottom tray in order: 1, 2, 3, 4, 5. The two colours can interleave freely.
8. **If one of your discs reaches the tray out of order, you lose immediately** — even if it falls during your opponent's turn.

The first player to get all ten discs into the tray in order wins.

### Default route

The stock board is a **non-crossing zigzag**:

```
top chutes → W1 → W2 → W3 → W4 → W5 → tray
```

Wheel 1 has a single merged entry, so its two colour chutes feed one shared queue. Every wheel has one entry and one exit by default, which keeps discs flowing instead of colliding at crossings.

## Solo: The Dial

The Dial is a standalone safe puzzle, independent of the wheel graph. One large dial has **100 click positions**, labelled **0, 5, 10 … 95** clockwise from the top. Each click moves one position (3.6°).

- A combination has **3–5 positive click counts**. It always starts **clockwise** and alternates direction.
- Each step counts clicks from where the dial currently sits.
- Turning the opposite way before a step is complete resets only that step's progress; the rest of the combination is kept.
- Extra clicks after a completed step simply move the dial.
- Correctness feedback is **audio and haptics only**. There is no stage light and no click budget.
- When it opens, the result shows **Opened in X clicks** and the minimum possible clicks.
- Haptics use `navigator.vibrate` where supported; sound is always the fallback.

The default combination is `CW 15 → CCW 10 → CW 20`. Edit it in **Board designer → The Dial combination**. The combination is part of the saved board design and travels in share codes, saved games, and online host sync.

## Board designer

Open **Board designer** from the main menu or from **Settings**. The designer lets you reshape the machine:

- Add or remove wheels; a board can have **one to ten** wheels.
- Pick any wheel and resize it.
- Give each wheel **one to five notches**. Small wheels cannot fit five, so the notch slider caps itself to what the rim allows (radius 76+ → 5, 64+ → 4, 52+ → 3, otherwise 2).
- Drag a wheel to move it anywhere on the board.
- Drag an entry or exit around the rim to change its angle.
- Click an exit, then **Shift-click** an entry to connect them. Click the selected exit again to cancel.
- Add between one and five entries and exits per wheel.
- Set **The Dial combination**: 3–5 click counts, always starting clockwise and alternating. Directions are generated automatically.
- For each entry, choose where discs come from: a top chute, another wheel's exit, or nothing.
- For each exit, choose where discs go: another wheel's entry, or the bottom tray.
- A live preview draws every route as you edit, and validation catches duplicate port angles, wheels that feed themselves, missing chutes, and designs with no route to the tray.
- The designer shows a short **share code** for the current board. Copy it and send it to another player; they paste it into their designer and press **Load code**. Codes are compact, checksummed, and about 45 characters for a typical board. Codes from before the Dial was added still load and use the default combination.

The design is saved in `localStorage` on your device and is used for the next game. In online play the **host's board is sent to the guest** with the initial sync, and rematches keep the same board.

## Mirrored sides

Player 2 sits on the far side of the same physical board, so their view is mirrored left-to-right:

- Wheel positions, entry points, exits and routes all appear mirrored.
- Their "right" rotation is the opposite physical direction.
- Both players still turn the same shared wheels, and a move by either player affects both sides.

Each player's notch layout is also randomised per wheel, so neither side can read the other's board.

## Controls

- Click a wheel or press **1–9** (or **0** for wheel ten) to choose it.
- Use the **↺ / ↻** buttons, the **left/right arrow keys**, or drag the wheel to turn it.
- Press **Enter** or click **End Turn** to finish your turn.
- On mobile, tap a wheel and use the on-screen rotate buttons.
- In **The Dial**, use the **↺ / ↻** buttons, the **left/right arrow keys**, or drag the dial. One click is one position; **Enter** does nothing.

## Online play and LANPub

Online play talks to **LANPub**, a small self-hosted realtime server for your home Wi-Fi (it runs on a computer, or on a spare Android phone via Termux). No internet connection, accounts, or API keys are needed. The server lives in the sibling [`lanpub`](../lanpub/) folder; see its `README.md` for setup, including the Android instructions.

1. Start LANPub (for example `cd ../lanpub && npm install && npm start`).
2. Open the address it prints on both devices, then click **Open Safe Cracker** on the dashboard. The game is served by LANPub, so no server address needs typing.
3. One player chooses **Play Online → Create a room** and shares the 5-character code; the other enters it and joins.

If you instead open the game from another static host (such as GitHub Pages), open **Settings** in the game (gear icon) and enter the **LANPub address** shown on the server's dashboard — for example `http://192.168.43.1:8787` — then **Save settings**. Leave it blank when the game is opened through LANPub. The address is stored in `localStorage` on that device, and both players must reach the same LANPub server.

Online play uses LANPub channels named `safecracker-v1-<ROOM>`. Room codes are random and are not secret-protected — share them only with your opponent on the same network. The LANPub dashboard also lists live rooms and shows whether each player is `hosting`, `joining`, `waiting`, or `playing`.

The game includes its own copy of the LANPub client, `lanpub.js`, so it stays a static site. Keep it in sync with `lanpub/server/public/sdk/lanpub.js` when updating the protocol.

## Deploy to GitHub Pages

1. Create a repository and push these files to the default branch (`main`):

   ```bash
   git init
   git add .
   git commit -m "Safe Cracker digital board game"
   git branch -M main
   git remote add origin https://github.com/<your-user>/<your-repo>.git
   git push -u origin main
   ```

2. In the repository, open **Settings → Pages**.
3. Set **Source** to **Deploy from a branch**, choose **main** and **/(root)**, then save.
4. Wait for the deployment, then open `https://<your-user>.github.io/<your-repo>/`.

The included `.nojekyll` file tells GitHub Pages to serve the files as-is.

## Project structure

```
index.html    Markup, modals, rules, settings and board designer
styles.css    Theme, responsive layout, board, designer and modal styling
game.js       Pure game engine (no DOM, no network)
dial.js       Pure single-player safe-dial logic
boardcode.js  Compact, checksummed board share codes
app.js        SVG rendering, mirrored layout, controls, pass flow, LANPub online play, designer
lanpub.js     LANPub browser client (keep in sync with lanpub/server/public/sdk/lanpub.js)
package.json  Marks the JavaScript files as ES modules for Node tooling
.nojekyll     GitHub Pages passthrough marker
```

`game.js` is deterministic from a seed and has no browser dependencies, so it can be imported directly in Node for simulations or tests:

```js
import { createGame, rotate, endTurn, DEFAULT_BOARD } from './game.js';

const state = createGame({ seed: 12345, board: DEFAULT_BOARD });
rotate(state, state.turn, 0, 1);
endTurn(state, state.turn);
```

The engine also accepts a custom board:

```js
const board = {
  wheels: [
    { radius: 62, notches: 2, x: 320, y: 214,
      entries: [{ angle: 0, source: { type: 'chute' } }],
      exits: [{ angle: 5, target: { type: 'entry', wheel: 1, entry: 0 } }] },
    // ...one to ten wheels
  ]
};
const state = createGame({ board });
```

Unreadable or out-of-date board data is repaired by `normalizeBoard()` rather than throwing. Missing positions fall back to the default zigzag, and each wheel's notch count is clamped to what its radius can fit.

## Design notes

- The board is drawn as an SVG in a 640-wide design space whose height follows the wheel positions and sizes, then scaled to fit both the column width and the viewport height.
- Each wheel stores its own **notch count (1–5)**. `maxNotchesForRadius()` caps it by rim size, and each notch can pick up and each exit can release at most one disc per turn — so spinning further cannot flush a wheel.
- Angles are 30° steps with 0 at the top. Player 2's rendering and local rotation are both mirrored; the engine applies the inverse physical step for the far side.
- Entries and exits form a general graph. The default is the zigzag chain, but the designer can build up to five ports per wheel feeding any other wheel or the tray, with wheels placed freely on the board.
- Online play uses lockstep actions: both browsers apply the same action to their own copy of the seeded state, and the host sends a full state snapshot (including the board) when a guest joins or a rematch begins.
- Sound effects are synthesized with the Web Audio API; there are no audio assets.

## Disclaimer

This is an original two-player board game implementation. It is not affiliated with or endorsed by any toy company. Any resemblance to classic tabletop wheel games is coincidental.
