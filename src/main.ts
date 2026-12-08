import { device } from "@shared/device";
import {
  type RectangleElement,
  type TextElement,
  type XpmBitmapElement,
} from "@busy-app/busy-lib";
import manifest from "./appmeta/manifest.json";

const APP = manifest.id;
const WIDTH = 72;
const HEIGHT = 16;
const DRAW_PRIORITY = 50;

const DEFAULT_PLAYER_COLOR = "#00E5FF";
const DEFAULT_AI_COLOR = "#FF40FF";
const LED_PLAYER = "#00E5FFFF";
const LED_PAUSE = "#FFAA00FF";
const LED_OVER = "#FF2020FF";
const LED_COUNTDOWN = "#FFAA00FF";

/**
 * Colour waiting to ride along with the next draw.
 *
 * `led_notification_color` fires a notification animation, so sending it on
 * every frame would blink the LED on every move. It is only queued when the
 * round state changes. The firmware ignores it on a draw without elements,
 * which is why it travels with a real frame instead of being sent on its own.
 */
let pendingLed: string | null = null;

/** Floor: a frame can never cost less than ~150 ms on this hardware. */
const MIN_FRAME_MS = 150;

interface Config {
  speed: number;
  playerColor: string;
  aiColor: string;
}

const DEFAULTS: Config = {
  speed: 8,
  playerColor: DEFAULT_PLAYER_COLOR,
  aiColor: DEFAULT_AI_COLOR,
};

let config: Config = DEFAULTS;

function xpmColor(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const m = /^#([0-9A-Fa-f]{6})([0-9A-Fa-f]{2})?$/.exec(value);
  return m ? `#${m[1]}` : fallback;
}

function withAlpha(hex: string): string {
  return /^#[0-9A-Fa-f]{6}$/.test(hex) ? `${hex}FF` : hex;
}

async function loadConfig(): Promise<void> {
  try {
    const doc = await device.AppsSettingsGet({ app_id: APP });
    const v = (doc.values ?? {}) as Record<string, unknown>;
    const speed = typeof v.speed === "number" ? Math.round(v.speed) : DEFAULTS.speed;
    config = {
      speed: Math.min(10, Math.max(1, speed)),
      playerColor: xpmColor(v.player_color, DEFAULTS.playerColor),
      aiColor: xpmColor(v.ai_color, DEFAULTS.aiColor),
    };
  } catch {
    config = DEFAULTS;
  }
}

/** Target ms per game tick: speed 1 → 330 ms, speed 10 → 150 ms. */
function targetMs(): number {
  const t = 330 - (config.speed - 1) * 20;
  return t < MIN_FRAME_MS ? MIN_FRAME_MS : t;
}

/* ================================================================
 * Game state
 * ================================================================ */

type Direction = 0 | 1 | 2 | 3;
const DIRS: { x: number; y: number }[] = [
  { x: 1, y: 0 },
  { x: 0, y: 1 },
  { x: -1, y: 0 },
  { x: 0, y: -1 },
];

interface Bike {
  x: number;
  y: number;
  dir: Direction;
  pendingDir: Direction;
  alive: boolean;
}

const grid = new Uint8Array(WIDTH * HEIGHT);
let player: Bike;
let ai: Bike;
let gameOver = false;
let paused = false;
let winner: 0 | 1 | 2 = 0;
let playerScore = 0;
let aiScore = 0;
let countdown = -1;
let crashFrames = 0;
let crashX = 0;
let crashY = 0;
let stopped = false;

/* ================================================================
 * XPM cache — custom XPM2 builder, only dirty rows rebuilt.
 * ================================================================ */

const XPM_HEADER_LINES = 8;
const xpmLines: string[] = new Array(XPM_HEADER_LINES + HEIGHT).fill("");
const rowBuf: string[] = new Array(WIDTH);
const dirtyRows: boolean[] = new Array(HEIGHT).fill(true);

function buildXpmHeader(): void {
  xpmLines[0] = "! XPM2";
  xpmLines[1] = "72 16 6 1";
  xpmLines[2] = ". c none";
  xpmLines[3] = "p c " + config.playerColor;
  xpmLines[4] = "P c " + config.playerColor;
  xpmLines[5] = "a c " + config.aiColor;
  xpmLines[6] = "A c " + config.aiColor;
  xpmLines[7] = "X c #FFFFFF";
}

function rebuildRow(y: number, flash: boolean): void {
  const base = y * WIDTH;
  for (let x = 0; x < WIDTH; x++) {
    if (flash && Math.abs(x - crashX) + Math.abs(y - crashY) <= 2) {
      rowBuf[x] = "X";
      continue;
    }
    const c = grid[base + x];
    if (c === 1) {
      rowBuf[x] = (x === player.x && y === player.y) ? "P" : "p";
    } else if (c === 2) {
      rowBuf[x] = (x === ai.x && y === ai.y) ? "A" : "a";
    } else {
      rowBuf[x] = ".";
    }
  }
  xpmLines[XPM_HEADER_LINES + y] = rowBuf.join("");
}

function markAllRowsDirty(): void {
  for (let i = 0; i < HEIGHT; i++) dirtyRows[i] = true;
}

function markCrashRowsDirty(): void {
  const lo = crashY - 2 < 0 ? 0 : crashY - 2;
  const hi = crashY + 2 >= HEIGHT ? HEIGHT - 1 : crashY + 2;
  for (let y = lo; y <= hi; y++) dirtyRows[y] = true;
}

function buildArenaXpm(): string {
  const flash = crashFrames > 0 && (crashFrames & 1) === 0;
  for (let y = 0; y < HEIGHT; y++) {
    if (dirtyRows[y]) {
      rebuildRow(y, flash);
      dirtyRows[y] = false;
    }
  }
  return xpmLines.join("\n");
}

/* ================================================================
 * Arena / step logic (pure state, no rendering)
 * ================================================================ */

function cellIndex(x: number, y: number): number {
  return y * WIDTH + x;
}

function occupied(x: number, y: number): boolean {
  if (x < 0 || x >= WIDTH || y < 0 || y >= HEIGHT) return true;
  return grid[cellIndex(x, y)] !== 0;
}

function resetArena(): void {
  grid.fill(0);
  player = { x: 8, y: 4, dir: 0, pendingDir: 0, alive: true };
  ai = { x: WIDTH - 9, y: HEIGHT - 5, dir: 2, pendingDir: 2, alive: true };
  grid[cellIndex(player.x, player.y)] = 1;
  grid[cellIndex(ai.x, ai.y)] = 2;
  gameOver = false;
  paused = false;
  winner = 0;
  crashFrames = 0;
  buildXpmHeader();
  markAllRowsDirty();
}

function turn(bike: Bike, dir: Direction): void {
  const opposite = ((bike.dir + 2) % 4) as Direction;
  if (dir !== opposite) bike.pendingDir = dir;
}

function aiThink(): void {
  const ahead = DIRS[ai.pendingDir];
  const nx = ai.x + ahead.x;
  const ny = ai.y + ahead.y;
  if (!occupied(nx, ny)) return;
  const options: Direction[] = ([0, 1, 2, 3] as Direction[]).filter((d) => {
    const dir = d as Direction;
    if (dir === ((ai.pendingDir + 2) % 4)) return false;
    const dd = DIRS[dir];
    return !occupied(ai.x + dd.x, ai.y + dd.y);
  });
  if (options.length > 0) {
    ai.pendingDir = options[(Math.random() * options.length) | 0];
  }
}

/** Advance one game tick.  Pure state update, no rendering. */
function step(): void {
  if (gameOver) return;

  player.dir = player.pendingDir;
  aiThink();
  ai.dir = ai.pendingDir;

  const oldPy = player.y;
  const oldAy = ai.y;

  const px = player.x + DIRS[player.dir].x;
  const py = player.y + DIRS[player.dir].y;
  const ax = ai.x + DIRS[ai.dir].x;
  const ay = ai.y + DIRS[ai.dir].y;

  const playerHits = px < 0 || px >= WIDTH || py < 0 || py >= HEIGHT || grid[cellIndex(px, py)] !== 0;
  const aiHits = ax < 0 || ax >= WIDTH || ay < 0 || ay >= HEIGHT || grid[cellIndex(ax, ay)] !== 0;
  const headOn = !playerHits && !aiHits && px === ax && py === ay;

  if (playerHits || aiHits || headOn) {
    if (headOn || (playerHits && aiHits)) {
      winner = 0;
    } else if (playerHits) {
      winner = 2;
      aiScore += 1;
    } else {
      winner = 1;
      playerScore += 1;
    }
    if (playerHits) { crashX = px; crashY = py; }
    else { crashX = ax; crashY = ay; }
    crashX = crashX < 0 ? 0 : crashX >= WIDTH ? WIDTH - 1 : crashX;
    crashY = crashY < 0 ? 0 : crashY >= HEIGHT ? HEIGHT - 1 : crashY;
    gameOver = true;
    pendingLed = LED_OVER;
    return;
  }

  player.x = px;
  player.y = py;
  ai.x = ax;
  ai.y = ay;
  grid[cellIndex(px, py)] = 1;
  grid[cellIndex(ax, ay)] = 2;

  dirtyRows[oldPy] = true;
  dirtyRows[py] = true;
  dirtyRows[oldAy] = true;
  dirtyRows[ay] = true;
}

/* ================================================================
 * Single render path — only one DisplayDraw in flight at a time.
 * All scheduling (game ticks, countdown, crash) awaits this before
 * planning the next iteration.
 * ================================================================ */

let rendering = false;
let renderQueued = false;
let drawnIds: string[] = [];

function report(err: unknown): void {
  console.error(`${APP}: ${err instanceof Error ? err.message : String(err)}`);
}

/** Build elements from current state and send to the device.
 *  If a render is already in flight, queue one for after it finishes. */
async function commitRender(): Promise<void> {
  if (rendering) {
    renderQueued = true;
    return;
  }
  rendering = true;
  try {
    await doRender();
    while (renderQueued) {
      renderQueued = false;
      await doRender();
    }
  } catch (err) {
    report(err);
  } finally {
    rendering = false;
  }
}

async function doRender(): Promise<void> {
  const elements: (XpmBitmapElement | RectangleElement | TextElement)[] = [
    {
      id: "arena",
      type: "xpmbitmap",
      data: buildArenaXpm(),
      x: 0,
      y: 0,
      display: "front",
    },
  ];

  if (gameOver && crashFrames <= 0) {
    const result = winner === 1 ? "YOU WIN!" : winner === 2 ? "AI WINS!" : "DRAW!";
    const msg = `${result}  ${playerScore}-${aiScore}`;
    elements.push({
      id: "veil", type: "rectangle", x: 0, y: 0,
      width: WIDTH, height: HEIGHT, fill: "solid",
      fill_colors: ["#000000FF"], border_width: 0, display: "front",
    });
    elements.push({
      id: "banner", type: "text", text: msg, font: "small",
      color: withAlpha(winner === 1 ? config.playerColor : winner === 2 ? config.aiColor : "#FFFFFF"),
      x: WIDTH / 2, y: 4, align: "center", display: "front",
    });
    elements.push({
      id: "hint", type: "text", text: "OK:retry Back:quit", font: "tiny",
      color: "#FFFFFFFF", x: WIDTH / 2, y: 12, align: "center", display: "front",
    });
  } else if (countdown >= 0) {
    elements.push({
      id: "veil", type: "rectangle", x: 0, y: 0,
      width: WIDTH, height: HEIGHT, fill: "solid",
      fill_colors: ["#000000C0"], border_width: 0, display: "front",
    });
    elements.push({
      id: "countdown", type: "text",
      text: countdown > 0 ? String(countdown) : "GO", font: "small",
      color: countdown > 0 ? "#FFFFFFFF" : withAlpha(config.playerColor),
      x: WIDTH / 2, y: 8, align: "center", display: "front",
    });
  } else if (paused) {
    elements.push({
      id: "veil", type: "rectangle", x: 0, y: 0,
      width: WIDTH, height: HEIGHT, fill: "solid",
      fill_colors: ["#000000E0"], border_width: 0, display: "front",
    });
    elements.push({
      id: "pause", type: "text", text: "PAUSED", font: "small",
      color: "#FFFFFFFF", x: WIDTH / 2, y: 4, align: "center", display: "front",
    });
    elements.push({
      id: "score", type: "text", text: `${playerScore}-${aiScore}`,
      font: "tiny", color: "#FFFFFF80",
      x: WIDTH / 2, y: 12, align: "center", display: "front",
    });
  }

  const currentIds = elements.map((e) => e.id);
  const stale = drawnIds.filter((id) => !currentIds.includes(id));
  if (stale.length > 0) {
    await device.DisplayClear({ application_name: APP, element_ids: stale });
  }
  drawnIds = currentIds;

  const payload: Parameters<typeof device.DisplayDraw>[0] = {
    application_name: APP,
    priority: DRAW_PRIORITY,
    elements,
  };
  if (pendingLed !== null) {
    payload.led_notification_color = pendingLed;
    pendingLed = null;
  }
  await device.DisplayDraw(payload);
}

/* ================================================================
 * Scheduling — a single timer drives everything. Each async chain
 * (game, countdown, crash) awaits its own render, then schedules
 * the next iteration with a compensated delay.
 * ================================================================ */

let nextTimer: ReturnType<typeof setTimeout> | undefined;

function cancelNext(): void {
  if (nextTimer !== undefined) {
    clearTimeout(nextTimer);
    nextTimer = undefined;
  }
}

/* ---- Game loop ---- */

async function gameTick(): Promise<void> {
  if (stopped || paused || gameOver) return;
  const t0 = Date.now();
  step();
  await commitRender();
  if (stopped) return;
  if (gameOver) {
    crashFrames = 6;
    markCrashRowsDirty();
    void crashTick();
    return;
  }
  if (paused) {
    /* Pause pressed while render was in flight — the queued render
       already drew the overlay, just stop looping. */
    return;
  }
  const elapsed = Date.now() - t0;
  const delay = targetMs() - elapsed;
  nextTimer = setTimeout(() => void gameTick(), delay > 0 ? delay : 0);
}

/* ---- Countdown ---- */

async function countdownTick(): Promise<void> {
  if (stopped) return;
  const wait = countdown === 0 ? 350 : 400;
  const t0 = Date.now();
  await commitRender();
  if (stopped) return;
  if (countdown <= 0) {
    countdown = -1;
    pendingLed = LED_PLAYER;
    const elapsed = Date.now() - t0;
    const delay = wait - elapsed;
    nextTimer = setTimeout(() => void gameTick(), delay > 0 ? delay : 0);
    return;
  }
  countdown -= 1;
  const elapsed = Date.now() - t0;
  const delay = wait - elapsed;
  nextTimer = setTimeout(() => void countdownTick(), delay > 0 ? delay : 0);
}

function startCountdown(): void {
  countdown = 3;
  pendingLed = LED_COUNTDOWN;
  void countdownTick();
}

/* ---- Crash flash ---- */

async function crashTick(): Promise<void> {
  if (stopped) return;
  if (crashFrames <= 0) {
    await commitRender();
    return;
  }
  const t0 = Date.now();
  await commitRender();
  if (stopped) return;
  crashFrames -= 1;
  markCrashRowsDirty();
  const elapsed = Date.now() - t0;
  const delay = 100 - elapsed;
  nextTimer = setTimeout(() => void crashTick(), delay > 0 ? delay : 0);
}

/* ================================================================
 * Entry point
 * ================================================================ */

function beginRound(): void {
  cancelNext();
  resetArena();
  startCountdown();
}

function main(): void {
  stopped = false;

  void loadConfig().then(() => {
    if (stopped) return;
    beginRound();
  });

  const unbind = listen("input", (event) => {
    if (stopped) return;

    if (event.key === "encoder") {
      if (gameOver) return;
      const d = event.delta > 0 ? 1 : -1;
      turn(player, ((player.pendingDir + d + 4) % 4) as Direction);
      return;
    }
    if (event.key === "start" && event.action === "short") {
      if (gameOver || countdown >= 0) return;
      paused = !paused;
      pendingLed = paused ? LED_PAUSE : LED_PLAYER;
      cancelNext();
      if (paused) {
        void commitRender().catch(report);
      } else {
        void gameTick();
      }
      return;
    }
    if (event.key === "ok" && event.action === "short") {
      if (gameOver && crashFrames <= 0) {
        beginRound();
      }
      return;
    }
    if (event.key === "back" && event.action === "short") {
      stopped = true;
      cancelNext();
      setTimeout(() => {
        unbind();
        void device.DisplayClear({ application_name: APP }).catch(report);
      }, 0);
    }
  });
}

main();
