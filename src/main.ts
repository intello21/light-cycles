import { device } from "@shared/device";
import {
  generateXpm2,
  type RectangleElement,
  type TextElement,
  type XpmBitmapElement,
} from "@busy-app/busy-lib";
import manifest from "./appmeta/manifest.json";

/** The name the app draws under; the device clears elements by this id. */
const APP = manifest.id;

/** Front display geometry: the whole 72x16 screen is the arena, the edges are walls. */
const WIDTH = 72;
const HEIGHT = 16;

const DRAW_PRIORITY = 50;

/** Bike colors, overridable from the settings screen. */
const DEFAULT_PLAYER_COLOR = "#00E5FF";
const DEFAULT_AI_COLOR = "#FF40FF";
const LED_PLAYER = "#00E5FFFF";
const LED_PAUSE = "#FFAA00FF";
const LED_OVER = "#FF2020FF";
const LED_COUNTDOWN = "#FFAA00FF";

interface Config {
  speed: number;
  playerColor: string;
  aiColor: string;
}

const DEFAULTS: Config = {
  speed: 5,
  playerColor: DEFAULT_PLAYER_COLOR,
  aiColor: DEFAULT_AI_COLOR,
};

let config: Config = DEFAULTS;

function xpmColor(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const m = /^#([0-9A-Fa-f]{6})([0-9A-Fa-f]{2})?$/.exec(value);
  return m ? `#${m[1]}` : fallback;
}

/** Text elements need #RRGGBBAA; XPM palette colors take #RRGGBB. */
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

/** Arena occupancy: 0 = empty, 1 = player trail, 2 = AI trail. */
const grid = new Uint8Array(WIDTH * HEIGHT);

let player: Bike;
let ai: Bike;
let tickTimer: ReturnType<typeof setInterval> | undefined;
let gameOver = false;
let paused = false;
let winner: 0 | 1 | 2 = 0;
let playerScore = 0;
let aiScore = 0;

/** Countdown state: 3, 2, 1, 0 ("GO"), -1 = not in countdown. */
let countdown = -1;
let countdownTimer: ReturnType<typeof setTimeout> | undefined;

/** Crash animation state: frames remaining (0 = not animating). */
let crashFrames = 0;
let crashX = 0;
let crashY = 0;
let crashTimer: ReturnType<typeof setTimeout> | undefined;

function cellIndex(x: number, y: number): number {
  return y * WIDTH + x;
}

function occupied(x: number, y: number): boolean {
  if (x < 0 || x >= WIDTH || y < 0 || y >= HEIGHT) return true;
  return grid[cellIndex(x, y)] !== 0;
}

function resetArena(): void {
  grid.fill(0);
  /* Offset bikes vertically so they never start on the same row. */
  player = { x: 8, y: 4, dir: 0, pendingDir: 0, alive: true };
  ai = { x: WIDTH - 9, y: HEIGHT - 5, dir: 2, pendingDir: 2, alive: true };
  grid[cellIndex(player.x, player.y)] = 1;
  grid[cellIndex(ai.x, ai.y)] = 2;
  gameOver = false;
  paused = false;
  winner = 0;
  crashFrames = 0;
  clearCrashTimer();
}

/** Milliseconds per move for both bikes. */
function tickMs(): number {
  return 220 - config.speed * 20;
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

function step(): void {
  if (gameOver) return;

  player.dir = player.pendingDir;
  aiThink();
  ai.dir = ai.pendingDir;

  const px = player.x + DIRS[player.dir].x;
  const py = player.y + DIRS[player.dir].y;
  const ax = ai.x + DIRS[ai.dir].x;
  const ay = ai.y + DIRS[ai.dir].y;

  const playerHits = px < 0 || px >= WIDTH || py < 0 || py >= HEIGHT || grid[cellIndex(px, py)] !== 0;
  const aiHits = ax < 0 || ax >= WIDTH || ay < 0 || ay >= HEIGHT || grid[cellIndex(ax, ay)] !== 0;

  /* Head-on collision: both bikes moving to the same cell is a draw. */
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
    /* Record crash location for the flash animation. */
    if (playerHits) {
      crashX = px;
      crashY = py;
    } else {
      crashX = ax;
      crashY = ay;
    }
    /* Clamp crash coords inside the visible arena. */
    crashX = Math.max(0, Math.min(WIDTH - 1, crashX));
    crashY = Math.max(0, Math.min(HEIGHT - 1, crashY));

    gameOver = true;
    stopTimer();
    startCrashAnimation();
    return;
  }

  player.x = px;
  player.y = py;
  ai.x = ax;
  ai.y = ay;
  grid[cellIndex(px, py)] = 1;
  grid[cellIndex(ax, ay)] = 2;
  requestDraw();
}

/** Flash the crash point 3 times (~120ms per frame) then show the game-over overlay. */
function startCrashAnimation(): void {
  crashFrames = 6; /* 6 half-frames = 3 on/off flashes */
  requestDraw();
  tickCrash();
}

function tickCrash(): void {
  if (crashFrames <= 0) {
    requestDraw();
    return;
  }
  crashTimer = setTimeout(() => {
    crashFrames -= 1;
    requestDraw();
    tickCrash();
  }, 100);
}

function clearCrashTimer(): void {
  if (crashTimer !== undefined) {
    clearTimeout(crashTimer);
    crashTimer = undefined;
  }
}

function startTimer(): void {
  stopTimer();
  tickTimer = setInterval(step, tickMs());
}

function stopTimer(): void {
  if (tickTimer !== undefined) {
    clearInterval(tickTimer);
    tickTimer = undefined;
  }
}

function clearCountdownTimer(): void {
  if (countdownTimer !== undefined) {
    clearTimeout(countdownTimer);
    countdownTimer = undefined;
  }
}

function setPaused(value: boolean): void {
  if (gameOver || paused === value) return;
  /* Disallow pause during countdown. */
  if (countdown >= 0) return;
  paused = value;
  if (paused) stopTimer();
  else startTimer();
  requestDraw();
}

/** Start a countdown sequence: 3 → 2 → 1 → GO → play. */
function startCountdown(): void {
  countdown = 3;
  requestDraw();
  tickCountdown();
}

function tickCountdown(): void {
  countdownTimer = setTimeout(() => {
    countdown -= 1;
    requestDraw();
    if (countdown < 0) {
      /* Countdown finished: start the game. */
      startTimer();
    } else {
      tickCountdown();
    }
  }, countdown === 0 ? 350 : 400);
}

/** Whole arena as one XPM2 bitmap. During crash animation, flash the crash cell. */
function arenaXpm(): string {
  const rows: string[] = [];
  const flashOn = crashFrames > 0 && crashFrames % 2 === 0;
  for (let y = 0; y < HEIGHT; y++) {
    let row = "";
    for (let x = 0; x < WIDTH; x++) {
      /* Flash: draw a bright cross around the crash point. */
      if (flashOn && Math.abs(x - crashX) + Math.abs(y - crashY) <= 2) {
        row += "X";
        continue;
      }
      const c = grid[cellIndex(x, y)];
      if (c === 1) row += x === player.x && y === player.y ? "P" : "p";
      else if (c === 2) row += x === ai.x && y === ai.y ? "A" : "a";
      else row += ".";
    }
    rows.push(row);
  }
  return generateXpm2({
    palette: {
      ".": "none",
      p: config.playerColor,
      P: config.playerColor,
      a: config.aiColor,
      A: config.aiColor,
      X: "#FFFFFF",
    },
    grid: rows,
  });
}

/** One canvas draw in flight at a time; rapid ticks coalesce into the latest state, at most one redraw per FRAME_MS. */
let drawing = false;
let dirty = false;
let lastDrawAt = 0;
const FRAME_MS = 40;

function requestDraw(): void {
  dirty = true;
  void flush();
}

async function flush(): Promise<void> {
  if (drawing) return;
  drawing = true;
  try {
    for (;;) {
      const wait = FRAME_MS - (Date.now() - lastDrawAt);
      if (wait > 0) {
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
      if (!dirty) return;
      dirty = false;
      lastDrawAt = Date.now();
      await draw();
    }
  } catch (err) {
    report(err);
  } finally {
    drawing = false;
    if (dirty) void flush();
  }
}

/** Element ids sent in the previous frame; the firmware merges by id, so ids absent from the new frame must be cleared explicitly. */
let drawnIds: string[] = [];

async function draw(): Promise<void> {
  const elements: (XpmBitmapElement | RectangleElement | TextElement)[] = [
    {
      id: "arena",
      type: "xpmbitmap",
      data: arenaXpm(),
      x: 0,
      y: 0,
      display: "front",
    },
  ];

  if (gameOver && crashFrames <= 0) {
    /* Game-over overlay: two lines, y = vertical centre.
     * banner (small 7px) y=4 → rows 1-7.  hint (tiny 5px) y=12 → rows 10-14. */
    const result = winner === 1 ? "YOU WIN!" : winner === 2 ? "AI WINS!" : "DRAW!";
    const msg = `${result}  ${playerScore}-${aiScore}`;
    elements.push({
      id: "veil",
      type: "rectangle",
      x: 0,
      y: 0,
      width: WIDTH,
      height: HEIGHT,
      fill: "solid",
      fill_colors: ["#000000FF"],
      border_width: 0,
      display: "front",
    });
    elements.push({
      id: "banner",
      type: "text",
      text: msg,
      font: "small",
      color: withAlpha(winner === 1 ? config.playerColor : winner === 2 ? config.aiColor : "#FFFFFF"),
      x: WIDTH / 2,
      y: 4,
      align: "center",
      display: "front",
    });
    elements.push({
      id: "hint",
      type: "text",
      text: "OK:retry Back:quit",
      font: "tiny",
      color: "#FFFFFFFF",
      x: WIDTH / 2,
      y: 12,
      align: "center",
      display: "front",
    });
  } else if (countdown >= 0) {
    /* Countdown overlay: semi-transparent so the bikes are visible underneath. */
    elements.push({
      id: "veil",
      type: "rectangle",
      x: 0,
      y: 0,
      width: WIDTH,
      height: HEIGHT,
      fill: "solid",
      fill_colors: ["#000000C0"],
      border_width: 0,
      display: "front",
    });
    const cdText = countdown > 0 ? String(countdown) : "GO";
    elements.push({
      id: "countdown",
      type: "text",
      text: cdText,
      font: "small",
      color: countdown > 0 ? "#FFFFFFFF" : withAlpha(config.playerColor),
      x: WIDTH / 2,
      y: 8,
      align: "center",
      display: "front",
    });
    /* Score removed from countdown: already visible on the preceding game-over screen. */
  } else if (paused) {
    elements.push({
      id: "veil",
      type: "rectangle",
      x: 0,
      y: 0,
      width: WIDTH,
      height: HEIGHT,
      fill: "solid",
      fill_colors: ["#000000E0"],
      border_width: 0,
      display: "front",
    });
    elements.push({
      id: "pause",
      type: "text",
      text: "PAUSED",
      font: "small",
      color: "#FFFFFFFF",
      x: WIDTH / 2,
      y: 4,  /* centre → rows 1-7 */
      align: "center",
      display: "front",
    });
    elements.push({
      id: "score",
      type: "text",
      text: `${playerScore}-${aiScore}`,
      font: "tiny",
      color: "#FFFFFF80",
      x: WIDTH / 2,
      y: 12, /* centre → rows 10-14 */
      align: "center",
      display: "front",
    });
  }
  /* During normal gameplay: NO score overlay. The arena is fully clean. */

  const currentIds = elements.map((e) => e.id);
  const stale = drawnIds.filter((id) => !currentIds.includes(id));
  if (stale.length > 0) {
    await device.DisplayClear({ application_name: APP, element_ids: stale });
  }
  drawnIds = currentIds;

  let ledColor = LED_PLAYER;
  if (gameOver) ledColor = LED_OVER;
  else if (paused) ledColor = LED_PAUSE;
  else if (countdown >= 0) ledColor = LED_COUNTDOWN;

  await device.DisplayDraw({
    application_name: APP,
    priority: DRAW_PRIORITY,
    led_notification_color: ledColor,
    elements,
  });
}

function report(err: unknown): void {
  console.error(`${APP}: ${err instanceof Error ? err.message : String(err)}`);
}

/** Start a new round: reset, countdown, then play. */
function beginRound(): void {
  resetArena();
  startCountdown();
}

function main(): void {
  let stopped = false;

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
      setPaused(!paused);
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
      stopTimer();
      clearCountdownTimer();
      clearCrashTimer();
      setTimeout(() => {
        unbind();
        void device.DisplayClear({ application_name: APP }).catch(report);
      }, 0);
    }
  });
}

main();
