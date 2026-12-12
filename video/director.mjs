#!/usr/bin/env node
/*
 * The Porchlight demo video director.
 *
 * Drives a real browser through the shot list in BRIEF.md, waits for Gautam's real beacon presses,
 * and captures every painted frame with the Chrome DevTools Protocol screencast at 2560 by 1440.
 * Nothing is simulated: shots that need an event block until the event really arrives.
 *
 * Each shot is recorded into its own folder, footage/screen/shot-NN, holding frames/*.jpg,
 * frames.json (index and compositor timestamps) and events.json (cursor path, clicks, zoom targets,
 * scrolls, cuts, captions, marks). All times are Unix epoch seconds, so frames and events share a clock.
 * post.py turns those folders into the film.
 *
 * Arguments are key=value, like the simulator:
 *   node director.mjs fps [browser=wsl|windows] [gpu=angle-gl|auto|angle-vulkan|egl|off] [seconds=10]
 *   node director.mjs stage                  open the browser, wait for sign in, run the pre-shoot checklist
 *   node director.mjs shoot [from=1] [to=11] every shot in order, with retries
 *   node director.mjs shot n=4               re-record one shot
 */
import { chromium } from "playwright";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CMD = process.argv[2] ?? "help";
const ARGS = Object.fromEntries(
  process.argv.slice(3).map((a) => {
    const i = a.indexOf("=");
    return i < 0 ? [a, "true"] : [a.slice(0, i), a.slice(i + 1)];
  }),
);

const SITE = (ARGS.site ?? "https://leavethelighton.casa").replace(/\/$/, "");
const NODE_URL = (ARGS.node ?? "http://localhost:7401").replace(/\/$/, "");
const VIEW = { width: 2560, height: 1440 };
const BROWSER = ARGS.browser ?? process.env.PL_BROWSER ?? (process.platform === "win32" ? "windows" : "wsl");
// Measured on this laptop: in WSLg only ANGLE on GL with Mesa's d3d12 driver reaches the real GPU;
// the other modes fall back to llvmpipe or SwiftShader at 1 to 4 fps.
const GPU_MODE = ARGS.gpu ?? process.env.PL_GPU ?? (BROWSER === "windows" ? "hp" : "angle-gl");
const FOOTAGE = path.resolve(ARGS.out ?? process.env.PL_FOOTAGE ?? path.join(HERE, "footage", "screen"));
/** Hands free: no terminal questions. Cues are spoken, and a failed shot is kept and skipped instead of retried. */
const AUTO = ARGS.auto === "true";
const CALLER = "12 Maple Crescent";
const NODE_HOME = "19 Oak Terrace";
const NOTICE_EN = ARGS.notice ?? "Crews are restoring power street by street. A warming centre is open at the community centre until midnight.";
/** The beacon ignores new presses for 90 s after an acknowledgement. */
const BEACON_IDLE_MS = 92_000;

// Browser

/** Chromium switches must be spelled with two leading hyphens; that is the browser's syntax, not prose. */
const sw = (name, value) => (value === undefined ? `-${"-"}${name}` : `-${"-"}${name}=${value}`);

const GPU_ARGS = {
  off: [],
  auto: [sw("ignore-gpu-blocklist"), sw("enable-gpu-rasterization"), sw("enable-zero-copy")],
  "angle-gl": [sw("ignore-gpu-blocklist"), sw("enable-gpu-rasterization"), sw("use-gl", "angle"), sw("use-angle", "gl")],
  "angle-vulkan": [sw("ignore-gpu-blocklist"), sw("enable-gpu-rasterization"), sw("use-gl", "angle"), sw("use-angle", "vulkan"), sw("enable-features", "Vulkan")],
  egl: [sw("ignore-gpu-blocklist"), sw("enable-gpu-rasterization"), sw("use-gl", "egl")],
};

/** Installed Chrome on Windows already uses the GPU; this only chooses which one on a hybrid laptop. */
const WIN_GPU_ARGS = {
  off: [],
  default: [],
  hp: [sw("force_high_performance_gpu")],
};

const COMMON_ARGS = [
  sw("autoplay-policy", "no-user-gesture-required"),
  sw("disable-background-timer-throttling"),
  sw("disable-renderer-backgrounding"),
  sw("disable-backgrounding-occluded-windows"),
  sw("window-size", `${VIEW.width},${VIEW.height + 120}`),
];

function profileDir() {
  if (ARGS.profile) return path.resolve(ARGS.profile);
  const inRepo = path.join(HERE, ".profile", BROWSER);
  // Chrome keeps SQLite files in its profile, which do not like network paths such as \\wsl.localhost.
  if (BROWSER === "windows" && HERE.startsWith("\\\\")) {
    return path.join(process.env.LOCALAPPDATA ?? HERE, "porchlight-video", "profile");
  }
  return inRepo;
}

async function launch() {
  const dir = profileDir();
  await fsp.mkdir(dir, { recursive: true });
  const table = BROWSER === "windows" ? WIN_GPU_ARGS : GPU_ARGS;
  const gpu = table[GPU_MODE];
  if (!gpu) throw new Error(`Unknown gpu=${GPU_MODE} for browser=${BROWSER}. Use one of: ${Object.keys(table).join(", ")}`);
  const opts = {
    headless: false,
    viewport: VIEW,
    deviceScaleFactor: 1,
    // The node console's strict CSP would block the two filming styles injected below.
    bypassCSP: true,
    args: [...COMMON_ARGS, ...gpu],
  };
  if (BROWSER === "windows") opts.channel = "chrome";
  else opts.env = { ...process.env, GALLIUM_DRIVER: process.env.GALLIUM_DRIVER ?? "d3d12" };
  const ctx = await chromium.launchPersistentContext(dir, opts);
  // The node console belongs to Gautam's own Chrome, which holds the beacon. In this browser the
  // Connect buttons are made inert so a stray click can never start a second Bluetooth session.
  await ctx.addInitScript(({ nodeOrigin }) => {
    if (location.origin !== nodeOrigin) return;
    // The console's .row rule overrides the hidden attribute, so its disabled Simulate a press row
    // still shows. Honour hidden here, as the page intends.
    const honourHidden = () => {
      const s = document.createElement("style");
      s.textContent = "[hidden] { display: none !important; }";
      document.head.append(s);
    };
    if (document.head) honourHidden();
    else document.addEventListener("DOMContentLoaded", honourHidden, { once: true });
    document.addEventListener(
      "click",
      (e) => {
        const b = e.target instanceof Element ? e.target.closest("#connect-ble, #connect-serial") : null;
        if (b) {
          e.stopImmediatePropagation();
          e.preventDefault();
        }
      },
      true,
    );
  }, { nodeOrigin: new URL(NODE_URL).origin });
  // Windows Chrome draws a classic scrollbar on the landing page. Hide it for filming only.
  await ctx.addInitScript(({ site }) => {
    if (location.origin !== site) return;
    const style = () => {
      const s = document.createElement("style");
      s.textContent = "html { scrollbar-width: none; } html::-webkit-scrollbar { display: none; }";
      document.head.append(s);
    };
    if (document.head) style();
    else document.addEventListener("DOMContentLoaded", style, { once: true });
  }, { site: new URL(SITE).origin });
  return ctx;
}

// Small helpers

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now() / 1000;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const pad2 = (n) => String(n).padStart(2, "0");

let rl = null;
function ask(q) {
  rl ??= readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((r) => rl.question(q, (a) => r(a.trim())));
}
function say(msg) {
  console.log(`\n\x1b[1;33m>> ${msg}\x1b[0m`);
}
/** Print a cue and, on Windows, also speak it, so Gautam hears it while his eyes are on the hardware. */
function cue(msg) {
  say(msg);
  if (process.platform !== "win32" || process.env.PL_SPEAK === "0") return;
  const text = msg.replace(/[^\w .,:?!']/g, " ").slice(0, 240);
  const ps = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.Rate = 1; $s.Speak('${text.replace(/'/g, "''")}')`;
  spawn("powershell.exe", ["-NoProfile", "-Command", ps], { stdio: "ignore", detached: true }).unref();
}
function info(msg) {
  console.log(`   ${msg}`);
}

async function waitUntil(desc, fn, { timeoutMs = 300_000, every = 300, take = null } = {}) {
  const t0 = Date.now();
  let told = Date.now();
  // Waits are marked so post can tighten dead air with a clean cut (compress_waits in edit.json).
  take?.mark("wait start", { desc });
  for (;;) {
    take?.check();
    if (await fn().catch(() => false)) {
      take?.mark("wait end", { desc });
      return;
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${desc}`);
    if (Date.now() - told > 15_000) {
      info(`still waiting for ${desc} (${Math.round((Date.now() - t0) / 1000)} s)`);
      told = Date.now();
    }
    await sleep(every);
  }
}

// Problems that must never be on screen

const BAD_TEXT = [
  "Application error",
  "Unhandled Runtime Error",
  "Something went wrong",
  "This page could not be found",
  "Internal Server Error",
  "Reconnecting to the city server",
  "missing or stale session token",
  "Could not load the console session",
];

async function problemsOn(page) {
  if (page.isClosed()) return ["page closed"];
  return page
    .evaluate((bad) => {
      const out = [];
      if (document.querySelector("nextjs-portal, [data-nextjs-toast], [data-nextjs-dialog]")) out.push("Next.js dev overlay");
      const text = document.body?.innerText ?? "";
      for (const b of bad) if (text.includes(b)) out.push(`"${b}" on screen`);
      const toast = document.querySelector("#toast");
      if (toast && toast.dataset.show === "true" && toast.dataset.tone === "error") out.push(`node console error: ${toast.textContent.trim()}`);
      return out;
    }, BAD_TEXT)
    .catch((e) => [`could not inspect the page: ${e.message}`]);
}

// Capture

/** Screencasts one page at a time into a shot folder. Frames keep their compositor timestamps. */
class Recorder {
  constructor(dir) {
    this.dir = dir;
    this.frames = [];
    this.pending = new Set();
    this.cdp = null;
    this.page = null;
    this.n = 0;
  }

  async start(page) {
    await fsp.mkdir(path.join(this.dir, "frames"), { recursive: true });
    await page.bringToFront();
    // A tab that was hidden has not painted; give it a moment so the first frame is current.
    await sleep(700);
    this.page = page;
    this.cdp = await page.context().newCDPSession(page);
    const cdp = this.cdp;
    cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
      // Acknowledge first so Chrome can paint the next frame while this one is written.
      cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
      const recv = now();
      this.n += 1;
      const file = `frames/${String(this.n).padStart(6, "0")}.jpg`;
      const buf = Buffer.from(data, "base64");
      this.frames.push({
        i: this.n,
        t: metadata.timestamp ?? recv,
        recv,
        file,
        bytes: buf.length,
        w: metadata.deviceWidth,
        h: metadata.deviceHeight,
        sx: metadata.scrollOffsetX,
        sy: metadata.scrollOffsetY,
      });
      const p = fsp.writeFile(path.join(this.dir, file), buf).finally(() => this.pending.delete(p));
      this.pending.add(p);
    });
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, maxWidth: VIEW.width, maxHeight: VIEW.height, everyNthFrame: 1 });
  }

  async stopPage() {
    if (!this.cdp) return;
    await this.cdp.send("Page.stopScreencast").catch(() => {});
    await this.cdp.detach().catch(() => {});
    this.cdp = null;
    this.page = null;
  }

  async finish() {
    await this.stopPage();
    await Promise.all([...this.pending]);
    await fsp.writeFile(path.join(this.dir, "frames.json"), JSON.stringify({ viewport: VIEW, frames: this.frames }, null, 1));
    return this.frames;
  }
}

/** Frame rate statistics over a capture. */
function frameStats(frames) {
  if (frames.length < 2) return { frames: frames.length, fps: 0 };
  const ts = frames.map((f) => f.t);
  const gaps = ts.slice(1).map((t, i) => (t - ts[i]) * 1000).sort((a, b) => a - b);
  const q = (p) => gaps[Math.min(gaps.length - 1, Math.floor(p * gaps.length))];
  const span = ts[ts.length - 1] - ts[0];
  return {
    frames: frames.length,
    seconds: +span.toFixed(2),
    fps: +((frames.length - 1) / span).toFixed(2),
    gapMsP50: +q(0.5).toFixed(1),
    gapMsP95: +q(0.95).toFixed(1),
    gapMsMax: +gaps[gaps.length - 1].toFixed(1),
    framesOver50ms: gaps.filter((g) => g > 50).length,
    avgJpegKB: Math.round(frames.reduce((s, f) => s + f.bytes, 0) / frames.length / 1024),
    size: `${frames[0].w}x${frames[0].h}`,
  };
}

// A take: one recording of one shot, with the camera direction post needs

class Take {
  constructor(shot, dir) {
    this.shot = shot;
    this.dir = dir;
    this.rec = new Recorder(dir);
    this.page = null;
    this.pos = { x: VIEW.width * 0.6, y: VIEW.height * 0.62 };
    this.failed = null;
    this.zoomOpen = null;
    this.watch = null;
    this.log = {
      shot: shot.n,
      name: shot.name,
      browser: BROWSER,
      gpu: GPU_MODE,
      viewport: VIEW,
      caption: shot.caption ?? null,
      startedAt: null,
      endedAt: null,
      cursor: [],
      clicks: [],
      zooms: [],
      scrolls: [],
      cuts: [],
      marks: [],
      problems: [],
    };
  }

  check() {
    if (this.failed) throw new Error(this.failed);
  }

  async film(page) {
    if (this.page) {
      await this.rec.stopPage();
      this.log.cuts.push({ t: now(), to: this.label(page) });
    }
    this.page = page;
    await page.mouse.move(this.pos.x, this.pos.y);
    await this.rec.start(page);
    this.log.startedAt ??= now();
    this.logCursor();
    clearInterval(this.watch);
    this.watch = setInterval(async () => {
      if (this.failed || !this.page) return;
      const p = await problemsOn(this.page);
      if (p.length) {
        this.failed = `On screen problem: ${p.join("; ")}`;
        this.log.problems.push({ t: now(), problems: p });
      }
    }, 400);
  }

  label(page) {
    const u = page.url();
    if (u.startsWith(NODE_URL)) return "node";
    if (u.includes("/ops")) return "ops";
    return "landing";
  }

  logCursor() {
    this.log.cursor.push({ t: now(), x: Math.round(this.pos.x * 10) / 10, y: Math.round(this.pos.y * 10) / 10 });
  }

  /** Glide the real mouse along a gentle arc. Post smooths it again with a spring. */
  async moveTo(x, y, ms = null) {
    const from = { ...this.pos };
    const dist = Math.hypot(x - from.x, y - from.y);
    if (dist < 1) return;
    const dur = ms ?? clamp(420 + dist * 0.32, 450, 1300);
    const bow = clamp(dist * 0.08, 0, 70);
    const nx = -(y - from.y) / dist;
    const ny = (x - from.x) / dist;
    const t0 = Date.now();
    for (;;) {
      this.check();
      const k = clamp((Date.now() - t0) / dur, 0, 1);
      const e = easeInOut(k);
      const arc = Math.sin(Math.PI * e) * bow;
      this.pos = { x: from.x + (x - from.x) * e + nx * arc, y: from.y + (y - from.y) * e + ny * arc };
      await this.page.mouse.move(this.pos.x, this.pos.y);
      this.logCursor();
      if (k >= 1) break;
      await sleep(14);
    }
  }

  /** A slow, calm drift around the current spot, for shots where nothing is clicked. */
  async drift(ms, radius = 90) {
    const c = { ...this.pos };
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      this.check();
      const s = (Date.now() - t0) / 1000;
      const fade = Math.min(1, s / 1.2);
      this.pos = { x: c.x + Math.sin(s * 0.55) * radius * fade, y: c.y + Math.sin(s * 0.37 + 0.6) * radius * 0.45 * fade };
      await this.page.mouse.move(this.pos.x, this.pos.y);
      this.logCursor();
      await sleep(33);
    }
  }

  async hold(ms) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      this.check();
      await sleep(Math.min(100, ms - (Date.now() - t0)));
    }
  }

  async boxOf(locator, what) {
    await locator.waitFor({ state: "visible", timeout: 20_000 }).catch(() => {
      throw new Error(`Could not see ${what} on screen`);
    });
    const box = await locator.boundingBox();
    if (!box) throw new Error(`${what} has no size on screen`);
    const inView = box.x >= 0 && box.y >= 0 && box.x + box.width <= VIEW.width && box.y + box.height <= VIEW.height;
    if (!inView) throw new Error(`${what} is outside the frame (${JSON.stringify(box)})`);
    return { x: box.x, y: box.y, w: box.width, h: box.height };
  }

  /** Glide onto a real element and click it. Every click is logged with the element's box. */
  async click(locator, what) {
    const box = await this.boxOf(locator, what);
    await this.moveTo(box.x + box.w / 2, box.y + box.h / 2);
    await this.hold(140);
    this.check();
    await this.page.mouse.down();
    await sleep(70);
    await this.page.mouse.up();
    this.log.clicks.push({ t: now(), x: this.pos.x, y: this.pos.y, box, label: what });
    return box;
  }

  async type(text, perCharMs = 38) {
    for (const ch of text) {
      this.check();
      await this.page.keyboard.type(ch);
      await sleep(perCharMs + (ch === " " ? 30 : 0));
    }
  }

  /** Declare the camera subject. Post eases onto it over 0.7 s and holds until zoomOut or the next zoom. */
  async zoomOn(target, scale, what) {
    const box = "x" in target && "w" in target ? target : await this.boxOf(target, what);
    this.closeZoom();
    this.zoomOpen = { t0: now(), t1: null, box, scale: Math.min(scale, 1.6), label: what };
    this.log.zooms.push(this.zoomOpen);
    return box;
  }

  zoomOut() {
    this.closeZoom();
  }

  closeZoom() {
    if (this.zoomOpen) this.zoomOpen.t1 = now();
    this.zoomOpen = null;
  }

  /** Smooth wheel scroll to an absolute page position. Refuses to run while a zoom is held. */
  async scrollTo(y, ms = 3200) {
    if (this.zoomOpen && this.zoomOpen.scale > 1.2) throw new Error("Director bug: tried to scroll during a strong zoom");
    const t0 = now();
    const startY = await this.page.evaluate(() => window.scrollY);
    // Lenis multiplies wheel deltas by 0.9 on the landing page.
    const total = (y - startY) / 0.9;
    const steps = Math.max(10, Math.round(ms / 33));
    let sent = 0;
    for (let i = 1; i <= steps; i += 1) {
      this.check();
      const want = total * (0.5 - Math.cos((Math.PI * i) / steps) / 2);
      await this.page.mouse.wheel(0, want - sent);
      sent = want;
      await sleep(ms / steps);
    }
    // Let the smooth scroller settle before anything else moves.
    let last = -1;
    let still = 0;
    for (let i = 0; i < 120 && still < 8; i += 1) {
      const cur = await this.page.evaluate(() => window.scrollY);
      still = Math.abs(cur - last) < 0.5 ? still + 1 : 0;
      last = cur;
      await sleep(50);
    }
    this.log.scrolls.push({ t0, t1: now(), fromY: startY, toY: last });
  }

  mark(name, extra = {}) {
    this.log.marks.push({ t: now(), name, ...extra });
  }

  async finish() {
    clearInterval(this.watch);
    this.closeZoom();
    this.log.endedAt = now();
    const frames = await this.rec.finish();
    this.log.stats = frameStats(frames);
    await fsp.writeFile(path.join(this.dir, "events.json"), JSON.stringify(this.log, null, 1));
    return this.log.stats;
  }
}

// Page helpers

const menuItem = (page, label) => page.locator(`[role="menu"] .menu-item:has(.menu-item-text > span:text-is("${label}"))`);
const opsMenuButton = (page) => page.locator('.menu-wrap > button[aria-haspopup="menu"]');
const callerAlert = (page) => page.locator("#alerts .alert").filter({ has: page.locator(`.alert-title:text-is("${CALLER}")`) });
const callerTicket = (page) => page.locator(".ticket").filter({ has: page.locator(`.ticket-name:text-is("${CALLER}")`) });

async function opsReady(page) {
  if (!page.url().startsWith(`${SITE}/ops`)) return false;
  return opsMenuButton(page).isVisible();
}

async function menuState(ops) {
  await front(ops);
  const btn = opsMenuButton(ops);
  if ((await btn.getAttribute("aria-expanded")) !== "true") await btn.click();
  await ops.locator('[role="menu"]').waitFor({ state: "visible" });
  const labels = await ops.locator('[role="menu"] .menu-item-text > span').allTextContents();
  await ops.keyboard.press("Escape");
  await ops.locator('[role="menu"]').waitFor({ state: "hidden" }).catch(() => {});
  return labels;
}

/** Hidden tabs stop painting and animating, so anything done in one first brings it forward. */
async function front(page) {
  await page.bringToFront();
  await sleep(800);
}

/** Use the ops Menu off camera (preparation only). */
async function opsMenuOffCamera(ops, label) {
  await opsMenuButton(ops).click();
  await menuItem(ops, label).click();
  await sleep(600);
}

async function waitLanding(page) {
  await page.locator(".story-canvas canvas").first().waitFor({ state: "visible", timeout: 60_000 });
  await page.locator(".hero-title").waitFor({ state: "visible" });
  // Give WebGL a moment to compile shaders and settle before anything is filmed.
  await sleep(2500);
}

async function landingJump(page, y) {
  await page.evaluate((top) => window.scrollTo({ top, behavior: "instant" }), y);
  await sleep(1800);
}

async function sectionTop(page, i) {
  return page.evaluate((idx) => {
    const el = document.querySelector(`section[data-index="${idx}"]`);
    return el ? { top: el.offsetTop, h: el.offsetHeight, vh: window.innerHeight } : null;
  }, i);
}

// Shots

const SHOTS = [
  {
    n: 1,
    name: "Landing hero",
    caption: null,
    async prep(s) {
      await front(s.landing);
      await s.landing.goto(SITE, { waitUntil: "load" });
      await waitLanding(s.landing);
      // Rewind the headline animation so it plays on camera, after the page is fully loaded.
      await s.landing.evaluate(() => {
        for (const a of document.getAnimations()) {
          const el = a.effect?.target;
          if (el instanceof Element && el.closest(".hero-copy")) {
            a.pause();
            a.currentTime = 0;
          }
        }
      });
    },
    async run(t, s) {
      t.pos = { x: VIEW.width * 0.66, y: VIEW.height * 0.6 };
      await t.film(s.landing);
      await t.hold(250);
      await s.landing.evaluate(() => document.getAnimations().forEach((a) => a.playState === "paused" && a.play()));
      t.mark("headline starts");
      await t.drift(6500, 110);
    },
  },
  {
    n: 2,
    name: "Into the derecho",
    caption: "May 21, 2022: over half of Ottawa loses power",
    async prep(s) {
      await front(s.landing);
      if (!s.landing.url().startsWith(SITE) || s.landing.url().includes("/ops")) {
        await s.landing.goto(SITE, { waitUntil: "load" });
        await waitLanding(s.landing);
      }
      const night = await sectionTop(s.landing, 1);
      await landingJump(s.landing, night.top + night.h * 0.25 - night.vh / 2);
    },
    async run(t, s) {
      await t.film(s.landing);
      await t.hold(600);
      // Settle the gentle zoom first, then scroll under it: never zoom while scrolling.
      await t.zoomOn({ x: 260, y: 260, w: 1500, h: 980 }, 1.15, "the city");
      await t.hold(900);
      const d = await sectionTop(s.landing, 2);
      await t.scrollTo(d.top + d.h * 0.72 - d.vh / 2, 3600);
      t.mark("dark");
      await t.hold(2200);
      t.zoomOut();
      await t.hold(900);
    },
  },
  {
    n: 3,
    name: "Beacon press (phone), node console hears it",
    caption: "One button. No app, no internet, no signal.",
    phone: "beacon-press.mp4",
    async prep(s) {
      const labels = await menuState(s.ops);
      if (labels.includes("Simulate a city outage")) {
        info("Cutting the city link from the ops Menu (Simulate a city outage), off camera.");
        await opsMenuOffCamera(s.ops, "Simulate a city outage");
      }
      if (!(await menuState(s.ops)).includes("Restore the city link")) throw new Error("The ops room did not enter the simulated city outage");
      if (await callerAlert(s.node).count()) {
        throw new Error(`The node console already shows a call for ${CALLER}. Reset first (Shift R in ops, npm run demo:reset, restart the nodes).`);
      }
    },
    async run(t, s) {
      await t.film(s.node);
      await t.hold(800);
      cue("Shot 3. Press the beacon once now.");
      info(`Watching ${NODE_URL} for a call from ${CALLER}.`);
      await waitUntil(`a call for ${CALLER} on the node console`, () => callerAlert(s.node).first().isVisible(), { timeoutMs: 600_000, take: t });
      t.mark("call arrived");
      info(`Call from ${CALLER} arrived.`);
      await t.hold(1800);
    },
  },
  {
    n: 4,
    name: "Buddy hears it first, On my way",
    caption: "Her buddy hears it first, offline",
    async prep(s) {
      await s.node.bringToFront();
      await callerAlert(s.node).locator(".circle-buddy").waitFor({ state: "visible", timeout: 10_000 }).catch(() => {
        throw new Error(`The buddy banner for ${CALLER} is not showing. Is this node (${NODE_HOME}) one of the buddies, and is the call still open?`);
      });
    },
    async run(t, s) {
      cue("Shot 4. Watch the beacon. It turns green when I click On my way.");
      await t.film(s.node);
      await t.hold(700);
      const banner = callerAlert(s.node).locator(".circle-buddy");
      const bb = await t.boxOf(banner, "the buddy banner");
      await t.moveTo(bb.x + bb.w * 0.8, bb.y + bb.h + 40);
      await t.zoomOn(bb, 1.5, "buddy banner");
      await t.hold(2600);
      const omw = callerAlert(s.node).locator("button", { hasText: "On my way" });
      const ob = await t.boxOf(omw, "the On my way button");
      await t.zoomOn({ x: Math.min(bb.x, ob.x), y: Math.min(bb.y, ob.y), w: Math.max(bb.x + bb.w, ob.x + ob.w) - Math.min(bb.x, ob.x), h: Math.max(bb.y + bb.h, ob.y + ob.h) - Math.min(bb.y, ob.y) }, 1.5, "banner and reply buttons");
      await t.hold(500);
      await t.click(omw, "On my way");
      t.mark("on my way");
      s.omwAt = Date.now();
      await waitUntil("the call to show a neighbour on the way", async () => (await callerAlert(s.node).first().innerText()).includes("A neighbour is on the way"), { timeoutMs: 15_000, take: t });
      await t.hold(1800);
      t.zoomOut();
      await t.hold(900);
    },
  },
  {
    n: 5,
    name: "Beacon turns green (phone)",
    caption: "Help is on the way",
    phone: "beacon-green.mp4",
    screenless: true,
    async run(t) {
      if (AUTO) {
        t.mark("beacon green not confirmed", { reason: "hands free run" });
        return;
      }
      const a = await ask("SHOT 5 (phone): did the beacon turn green on camera? [y/n] ");
      t.mark("beacon green confirmed", { answer: a });
      if (!/^y/i.test(a)) throw new Error("Beacon did not turn green on camera. Retake shot 4 after a reset, or check the Bluetooth link in Chrome.");
    },
  },
  {
    n: 6,
    name: "The link returns, the city receives",
    caption: "The street held her call through the outage",
    async prep(s) {
      if (!(await menuState(s.ops)).includes("Restore the city link")) {
        throw new Error("The city link is not cut, so there is nothing held to deliver. Retake from shot 3.");
      }
    },
    async run(t, s) {
      t.pos = { x: VIEW.width * 0.55, y: VIEW.height * 0.45 };
      await t.film(s.ops);
      await t.hold(900);
      await t.click(opsMenuButton(s.ops), "Menu");
      await t.hold(450);
      await t.click(menuItem(s.ops, "Restore the city link"), "Restore the city link");
      t.mark("link restored");
      const arrival = s.ops.locator("button.arrival");
      await waitUntil("the arrival banner in the ops room", () => arrival.first().isVisible(), { timeoutMs: 60_000, take: t });
      await t.hold(450);
      const ab = await t.zoomOn(arrival.first(), 1.4, "arrival banner");
      await t.moveTo(ab.x + ab.w + 90, ab.y + ab.h * 0.9);
      await t.hold(2600);
      t.zoomOut();
      t.mark("camera flight");
      await t.hold(4200);
      const chain = s.ops.locator(".drawer .chain");
      if (!(await chain.first().isVisible())) {
        await t.click(callerTicket(s.ops).first(), `the ${CALLER} ticket`);
      }
      await waitUntil("the journey chain with a held time", () => s.ops.locator(".drawer .chain .chain-held").first().isVisible(), { timeoutMs: 20_000, take: t });
      await t.hold(300);
      const cb = await t.zoomOn(chain.first(), 1.5, "the call's journey");
      await t.moveTo(cb.x + cb.w * 0.7, cb.y + cb.h + 50);
      await t.hold(3200);
      t.zoomOut();
      await t.hold(800);
    },
  },
  {
    n: 7,
    name: "Gemini suggests, a person decides",
    caption: "Gemini suggests who to reach first. A person decides.",
    async run(t, s) {
      await t.film(s.ops);
      await t.hold(600);
      const ticket = callerTicket(s.ops).first();
      await t.zoomOn(ticket, 1.4, "ranked ticket");
      const tb = await t.boxOf(ticket, "the ticket");
      await t.moveTo(tb.x + tb.w * 0.75, tb.y + tb.h * 0.6);
      await t.hold(2400);
      const why = s.ops.locator(".drawer .why").filter({ has: s.ops.locator(".why-label") }).first();
      const label = await why.locator(".why-label").innerText().catch(() => "");
      t.mark("ranking source", { label, gemini: label.includes("Gemini") });
      if (!label.includes("Gemini") && AUTO) {
        info(`Ranking note reads "${label}". Filming it anyway; the edit must not claim Gemini for this shot.`);
      } else if (!label.includes("Gemini")) {
        throw new Error(`The ranking note reads "${label || "nothing"}", not Gemini. The triage fell back to rules; the caption would not be honest. Check the Gemini key and retake.`);
      }
      const wb = await t.zoomOn(why, 1.4, "why Gemini ranked this home here");
      await t.moveTo(wb.x + wb.w * 0.85, wb.y + wb.h + 30);
      await t.hold(3000);
      t.zoomOut();
      await t.hold(700);
    },
  },
  {
    n: 8,
    name: "Fall detection",
    caption: "If she falls and cannot press, the beacon calls for her",
    phone: "beacon-fall.mp4",
    async prep(s) {
      if (s.omwAt) {
        const left = BEACON_IDLE_MS - (Date.now() - s.omwAt);
        if (left > 0) {
          say(`The beacon stays idle for 90 s after an acknowledgement. Waiting ${Math.ceil(left / 1000)} s.`);
          if (AUTO) await sleep(left);
          else await Promise.race([sleep(left), ask("")]);
        }
      }
    },
    async run(t, s) {
      await t.film(s.ops);
      await t.hold(600);
      cue("Shot 8. Drop the beacon onto something soft now, and let the purple countdown run.");
      const fall = s.ops.locator('button.arrival[data-fall="true"]');
      await waitUntil('"Possible fall detected" in the ops room', () => fall.first().isVisible(), { timeoutMs: 600_000, take: t });
      t.mark("fall arrived");
      await t.hold(400);
      const fb = await t.zoomOn(fall.first(), 1.4, "fall banner");
      await t.moveTo(fb.x + fb.w + 80, fb.y + fb.h);
      await t.hold(3200);
      t.zoomOut();
      await t.hold(800);
    },
  },
  {
    n: 9,
    name: "Lights out at a home that needs power",
    caption: "Lights out at a home that needs power moves her up the list",
    phone: "beacon-mug.mp4",
    async prep(s) {
      await front(s.ops);
      const lights = s.ops.locator('.drawer .vital:has(.vital-label:text-is("Lights")) .vital-value');
      if (!(await lights.first().isVisible())) {
        await callerTicket(s.ops).first().click();
        await lights.first().waitFor({ state: "visible", timeout: 15_000 });
      }
      // The mug must be what turns the lights out on camera, so start from lights on.
      if (!(await lights.first().innerText()).startsWith("On")) {
        cue("Before the mug: the beacon reads lights out. Uncover it and put it in the light.");
        await waitUntil('the Lights reading "On"', async () => (await lights.first().innerText()).startsWith("On"), { timeoutMs: 300_000 });
        info("Lights read On.");
      }
    },
    async run(t, s) {
      await t.film(s.ops);
      await t.hold(600);
      // The live change is the Lights instrument going from On to Out after the mug. The ticket's
      // Power out tag stays once set, so it is shown second, as the consequence, never as the change.
      const lightsVital = s.ops.locator('.drawer .vital:has(.vital-label:text-is("Lights"))').first();
      const lb = await t.boxOf(lightsVital, "the Lights instrument");
      await t.moveTo(lb.x + lb.w + 60, lb.y + lb.h * 0.8);
      await t.zoomOn(lb, 1.5, "Lights instrument");
      await t.hold(1200);
      cue("Shot 9. Cover the beacon with a mug now, and leave it covered.");
      const out = s.ops.locator('.drawer .vital[data-alarm="true"]').filter({ hasText: "Out, needs power" });
      await waitUntil('the Lights reading "Out, needs power"', () => out.first().isVisible(), { timeoutMs: 600_000, take: t });
      t.mark("power out");
      await t.hold(2600);
      const tag = callerTicket(s.ops).locator(".tag-power");
      if (await tag.first().isVisible()) {
        const gb = await t.zoomOn(tag.first(), 1.5, "Power out tag");
        await t.moveTo(gb.x + gb.w + 70, gb.y + gb.h + 30);
        await t.hold(2400);
      }
      t.zoomOut();
      await t.hold(700);
    },
  },
  {
    n: 10,
    name: "The City speaks back",
    caption: "The City can speak back to a street with no internet",
    async run(t, s) {
      await t.film(s.ops);
      await t.hold(600);
      await t.click(opsMenuButton(s.ops), "Menu");
      await t.hold(400);
      await t.click(menuItem(s.ops, "Send a notice"), "Send a notice");
      const en = s.ops.locator("#notice-en");
      await t.click(en, "the English notice field");
      await t.type(NOTICE_EN, 26);
      await t.hold(400);
      await t.click(s.ops.locator(".notices-panel button", { hasText: "Draft French" }), "Draft French");
      await waitUntil("the French draft", async () => ((await s.ops.locator("#notice-fr").inputValue()) || "").trim().length > 10, { timeoutMs: 30_000, take: t });
      await t.hold(1200);
      await t.click(s.ops.locator(".notices-panel button", { hasText: "Send to the street" }), "Send to the street");
      t.mark("notice sent");
      await t.hold(1200);
      const notice = s.node.locator(".city-notice").filter({ hasText: NOTICE_EN.slice(0, 40) });
      await t.film(s.node);
      await waitUntil("the bilingual notice on the node console", () => notice.first().isVisible(), { timeoutMs: 60_000, take: t });
      await t.hold(500);
      const nb = await t.zoomOn(notice.first(), 1.4, "bilingual notice");
      await t.moveTo(nb.x + nb.w * 0.8, nb.y + nb.h + 40);
      await t.hold(3200);
      t.zoomOut();
      await t.hold(700);
    },
  },
  {
    n: 11,
    name: "End card",
    caption: "Porchlight. leavethelighton.casa",
    async prep(s) {
      await front(s.landing);
      if (s.landing.url().includes("/ops") || !s.landing.url().startsWith(SITE)) {
        await s.landing.goto(SITE, { waitUntil: "load" });
        await waitLanding(s.landing);
      }
      const proof = await sectionTop(s.landing, 11);
      await landingJump(s.landing, proof.top + proof.h * 0.55 - proof.vh / 2);
    },
    async run(t, s) {
      t.pos = { x: VIEW.width * 0.5, y: VIEW.height * 0.72 };
      await t.film(s.landing);
      await t.hold(700);
      // Centre the closing headline and its buttons, not the top of the section.
      const y = await s.landing.evaluate(() => {
        const el = document.querySelector(".end-copy");
        const r = el.getBoundingClientRect();
        return r.top + window.scrollY + r.height / 2 - window.innerHeight * 0.48;
      });
      await t.scrollTo(y, 3000);
      await s.landing.locator(".end-title").waitFor({ state: "visible" });
      t.mark("end title");
      await t.drift(4200, 60);
    },
  },
];

// The stage: one browser, three tabs

async function stage(ctx, { checklist = true } = {}) {
  const pages = ctx.pages();
  const landing = pages[0] ?? (await ctx.newPage());
  say(`Opening the landing page and the operations room at ${SITE}.`);
  await landing.goto(SITE, { waitUntil: "load" });
  const ops = await ctx.newPage();
  await ops.goto(`${SITE}/ops`, { waitUntil: "load" });
  if (!(await opsReady(ops))) {
    say("Please sign in to the operations room yourself in the director's window (Auth0 with MFA). I will not type anything; I am waiting until /ops loads.");
    await ops.bringToFront();
    await waitUntil("you to finish signing in", () => opsReady(ops), { timeoutMs: 900_000, every: 1000 });
  }
  info("Signed in: the operations room is open.");

  if (checklist) {
    say("Before we roll, please do these, then press Enter after each:");
    await ask("  1. In the ops room (director's window), press Shift R to reset. Enter when done. ");
    await ask("  2. Stop the nodes, run npm run demo:reset, then start them again: CITY_URL=https://leavethelighton.casa npm run demo:local. Enter when the nodes are up. ");
    await ask(`  3. In your normal Chrome, open ${NODE_URL} and connect the beacon by Bluetooth. Keep that tab open all shoot. Enter when connected. `);
  }

  const node = await ctx.newPage();
  await node.goto(NODE_URL, { waitUntil: "load" });
  await waitUntil(`the node console at ${NODE_URL}`, async () => (await node.locator("#node-home").innerText()).includes(NODE_HOME), { timeoutMs: 30_000 }).catch(() => {
    throw new Error(`The console at ${NODE_URL} is not the ${NODE_HOME} node. Check that demo:local is running.`);
  });
  info(`Node console open read only (${NODE_HOME}); Connect is disabled in this browser.`);
  if (await node.locator("#dev-row").isVisible()) {
    throw new Error("The node console shows the Simulate a press buttons. Start the nodes with DEV_SIMULATE_BEACON=false so nothing on camera can be simulated.");
  }

  await ops.bringToFront();
  await ops.reload({ waitUntil: "load" });
  await waitUntil("the ops room after reload", () => opsReady(ops), { timeoutMs: 30_000 });
  // One click on an empty spot so the arrival chime is allowed to play.
  const spot = await ops.evaluate(({ w, h }) => {
    for (const [x, y] of [[w * 0.5, 12], [w * 0.5, h * 0.5], [w - 20, h - 20]]) {
      const el = document.elementFromPoint(x, y);
      if (el && !el.closest("button, a, input, textarea, select, [role=button], canvas")) return { x, y };
    }
    return null;
  }, { w: VIEW.width, h: VIEW.height });
  if (spot) await ops.mouse.click(spot.x, spot.y);
  info(spot ? "Clicked once on the ops page so its chime can play." : "No empty spot to click; autoplay is allowed by a browser switch anyway.");

  const labels = await menuState(ops);
  if (labels.includes("Declare an emergency")) {
    await opsMenuOffCamera(ops, "Declare an emergency");
    info("Declared an emergency from the ops Menu, so the silence list is populated.");
  } else {
    info("An emergency is already declared.");
  }

  for (const [name, p] of [["landing", landing], ["ops", ops], ["node", node]]) {
    const bad = await problemsOn(p);
    if (bad.length) throw new Error(`The ${name} tab shows a problem before we start: ${bad.join("; ")}`);
  }
  return { ctx, landing, ops, node, omwAt: null };
}

// Running shots with retries

async function recordShot(shot, s) {
  const root = path.join(FOOTAGE, `shot-${pad2(shot.n)}`);
  for (;;) {
    say(`Shot ${shot.n}: ${shot.name}${shot.phone ? `  (phone clip: ${shot.phone})` : ""}`);
    const tmp = `${root}.recording`;
    await fsp.rm(tmp, { recursive: true, force: true });
    await fsp.mkdir(tmp, { recursive: true });
    const take = new Take(shot, tmp);
    let error = null;
    try {
      if (shot.prep) await shot.prep(s);
      await shot.run(take, s);
      take.check();
      if (take.page) {
        const bad = await problemsOn(take.page);
        if (bad.length) throw new Error(`On screen problem: ${bad.join("; ")}`);
      }
    } catch (e) {
      error = e;
    }
    const stats = await take.finish().catch(() => null);
    if (!error) {
      if (fs.existsSync(root)) await fsp.rename(root, path.join(FOOTAGE, "_replaced", `shot-${pad2(shot.n)}-${Date.now()}`)).catch(async () => {
        await fsp.mkdir(path.join(FOOTAGE, "_replaced"), { recursive: true });
        await fsp.rename(root, path.join(FOOTAGE, "_replaced", `shot-${pad2(shot.n)}-${Date.now()}`));
      });
      await fsp.rename(tmp, root);
      info(shot.screenless ? "Done." : `Done: ${stats?.frames ?? 0} frames at ${stats?.fps ?? 0} fps, saved in ${path.relative(HERE, root)}`);
      return;
    }
    await fsp.mkdir(path.join(FOOTAGE, "_failed"), { recursive: true });
    const kept = path.join(FOOTAGE, "_failed", `shot-${pad2(shot.n)}-${Date.now()}`);
    await fsp.rename(tmp, kept).catch(() => {});
    say(`Shot ${shot.n} stopped: ${error.message}`);
    info(`The failed take is kept in ${path.relative(HERE, kept)} for a look.`);
    if (AUTO) {
      s.failed = [...(s.failed ?? []), { shot: shot.n, reason: error.message }];
      info("Hands free run: moving on to the next shot. Retake this one later with shot n=" + shot.n);
      return;
    }
    const a = await ask(`Retry shot ${shot.n}? [r]etry, [s]kip, [q]uit: `);
    if (/^s/i.test(a)) return;
    if (/^q/i.test(a)) throw new Error("Stopped by Gautam");
  }
}

// Commands

async function cmdFps() {
  const seconds = Number(ARGS.seconds ?? 10);
  const dir = path.join(FOOTAGE, "_fps", `${BROWSER}-${GPU_MODE}-${new Date().toISOString().replace(/[:.]/g, "")}`);
  say(`Frame rate test: ${BROWSER} browser, gpu=${GPU_MODE}, ${seconds} s on ${SITE}`);
  const ctx = await launch();
  try {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto(SITE, { waitUntil: "load" });
    await waitLanding(page);
    const env = await page.evaluate(() => {
      const c = document.createElement("canvas");
      const gl = c.getContext("webgl2") || c.getContext("webgl");
      if (!gl) return { renderer: "no WebGL" };
      const ext = gl.getExtension("WEBGL_debug_renderer_info");
      return {
        renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
        vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
        viewport: `${innerWidth}x${innerHeight}`,
        dpr: devicePixelRatio,
      };
    });
    info(`WebGL renderer: ${env.renderer} (${env.vendor ?? "unknown vendor"}), viewport ${env.viewport} at ${env.dpr}x`);
    const rafFps = (ms) =>
      page.evaluate(
        (dur) =>
          new Promise((res) => {
            let n = 0;
            const t0 = performance.now();
            const f = (ts) => {
              n += 1;
              if (ts - t0 < dur) requestAnimationFrame(f);
              else res(Math.round((n * 10000) / (ts - t0)) / 10);
            };
            requestAnimationFrame(f);
          }),
        ms,
      );
    const pageOnly = await rafFps(3000);
    info(`Page frame rate without capture: ${pageOnly} fps`);

    const shot = { n: 0, name: "fps test", caption: null };
    await fsp.mkdir(dir, { recursive: true });
    const take = new Take(shot, dir);
    await take.film(page);
    const during = rafFps(seconds * 1000);
    await take.drift(seconds * 1000, 110);
    const pageDuring = await during;
    const stats = await take.finish();
    const summary = { site: SITE, browser: BROWSER, gpu: GPU_MODE, platform: process.platform, ...env, pageFpsNoCapture: pageOnly, pageFpsDuringCapture: pageDuring, capture: stats };
    await fsp.writeFile(path.join(dir, "summary.json"), JSON.stringify(summary, null, 2));
    say(`Captured ${stats.fps} fps (${stats.frames} frames in ${stats.seconds} s). Page ran at ${pageDuring} fps while capturing.`);
    console.log(JSON.stringify(summary, null, 2));
    if (stats.fps < 24) info("Below 24 fps: the brief says to run the director on the Windows side with installed Chrome (browser=windows).");
  } finally {
    await ctx.close();
  }
}

async function cmdShoot(from, to) {
  const ctx = await launch();
  try {
    const s = await stage(ctx, { checklist: !AUTO && from <= 3 });
    for (const shot of SHOTS) {
      if (shot.n < from || shot.n > to) continue;
      await recordShot(shot, s);
    }
    if (s.failed?.length) {
      say(`Finished with ${s.failed.length} shot(s) to retake:`);
      for (const f of s.failed) info(`shot ${f.shot}: ${f.reason}`);
    } else {
      say("All requested shots are recorded.");
    }
    if (AUTO) cue("That is a wrap. Thank you.");
  } finally {
    rl?.close();
    await ctx.close();
  }
}

/** Open the ops room, wait for Gautam to sign in, then save what the room shows for planning. */
async function cmdSignin() {
  const ctx = await launch();
  try {
    const ops = ctx.pages()[0] ?? (await ctx.newPage());
    await ops.goto(`${SITE}/ops`, { waitUntil: "load" });
    if (!(await opsReady(ops))) {
      await ops.bringToFront();
      cue("Please sign in to the operations room in the Chrome window that just opened. I will not type anything.");
      await waitUntil("you to finish signing in", () => opsReady(ops), { timeoutMs: 1_200_000, every: 1000 });
    }
    say("Signed in. Reading the operations room.");
    await sleep(6000);
    const dir = path.join(FOOTAGE, "_inspect");
    await fsp.mkdir(dir, { recursive: true });
    await ops.screenshot({ path: path.join(dir, "ops.png") });
    const text = await ops.evaluate(() => document.body.innerText);
    await fsp.writeFile(path.join(dir, "ops.txt"), text);
    const menu = await menuState(ops);
    await fsp.writeFile(path.join(dir, "menu.json"), JSON.stringify(menu, null, 1));
    const tickets = await ops.locator(".ticket").count();
    say(`Saved ${path.relative(HERE, dir)}: ${tickets} tickets, menu: ${menu.join(" | ")}`);
  } finally {
    await ctx.close();
  }
}

/** The ops room's own Reset the demo (what Shift R opens), done off camera before the nodes start. */
async function cmdResetOps() {
  const ctx = await launch();
  try {
    const ops = ctx.pages()[0] ?? (await ctx.newPage());
    await ops.goto(`${SITE}/ops`, { waitUntil: "load" });
    await waitUntil("the ops room (sign in if asked)", () => opsReady(ops), { timeoutMs: 600_000, every: 1000 });
    await opsMenuButton(ops).click();
    await menuItem(ops, "Reset the demo").click();
    const dialog = ops.locator('[role="alertdialog"]');
    await dialog.waitFor({ state: "visible" });
    await dialog.locator("button", { hasText: "Reset the demo" }).click();
    await waitUntil("the reset to finish", async () => (await ops.locator("body").innerText()).includes("Demo reset."), { timeoutMs: 30_000 });
    say("Ops room reset: every call, reply and notice is cleared.");
  } finally {
    await ctx.close();
  }
}

async function main() {
  if (CMD === "fps") return cmdFps();
  if (CMD === "signin") return cmdSignin();
  if (CMD === "reset-ops") return cmdResetOps();
  if (CMD === "stage") {
    const ctx = await launch();
    await stage(ctx);
    say("Stage is set. Press Enter to close the browser.");
    await ask("");
    rl?.close();
    return ctx.close();
  }
  if (CMD === "shoot") return cmdShoot(Number(ARGS.from ?? 1), Number(ARGS.to ?? SHOTS.length));
  if (CMD === "shot") {
    const n = Number(ARGS.n);
    if (!SHOTS.some((x) => x.n === n)) throw new Error("Use shot n=<1 to 11>");
    return cmdShoot(n, n);
  }
  console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0]);
}

main().catch((e) => {
  console.error(`\n\x1b[1;31mDirector stopped: ${e.message}\x1b[0m`);
  rl?.close();
  process.exit(1);
});
