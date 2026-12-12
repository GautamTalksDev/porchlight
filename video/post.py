"""
Porchlight demo video: post production.

Turns the director's shot folders (footage/screen/shot-NN) and Gautam's phone clips (footage/*.mp4)
into the finished film, in the style of Screen Studio: eased zooms onto declared targets, a smooth
vector cursor on a critically damped spring, amber click ripples, light motion blur on fast pans,
and caption cards in Atkinson Hyperlegible Next. The edit follows the narration, not the other way round.

Arguments are key=value, like the simulator:
  python post.py render                  the film: out/porchlight-demo.mp4, out/captions.srt, out/narration.mp3
  python post.py preview                 10 s of the most complex zoom: out/preview.mp4
  python post.py narration               generate or refresh the narration lines only (ElevenLabs)
  python post.py voices                  list the ElevenLabs voices on the account (names and ids)
  python post.py plan                    print the timeline without rendering
  python post.py test src=<shot folder>  render a short check clip from any capture with a synthetic zoom and click
  python post.py still t=12.5            write one composited frame of the film as out/still.png

Optional: narration=off (estimate line lengths, no audio), ffmpeg=<path>, font=<path>.
"""

from __future__ import annotations

import bisect
import colorsys
import hashlib
import json
import math
import os
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
FOOTAGE = HERE / "footage"
SCREEN = FOOTAGE / "screen"
OUT = HERE / "out"
FONT_DIR = REPO / "apps" / "city" / "public" / "fonts"

ARGS = dict(a.split("=", 1) if "=" in a else (a, "true") for a in sys.argv[2:])
CMD = sys.argv[1] if len(sys.argv) > 1 else "help"

W, H = 1920, 1080
FPS = 30
ZOOM_EASE_S = 0.7
MAX_ZOOM = 1.6
RIPPLE_S = 0.45
AMBER = (0xF4, 0xB5, 0x60)
PAPER = (0xF1, 0xEB, 0xDF)
CARD_BG = (7, 9, 22, int(0.8 * 255))
CARD_BORDER = (241, 235, 223, int(0.12 * 255))
LINE_LEAD_S = 0.35
LINE_GAP_S = 0.3
LINE_TAIL_S = 0.45


# Small helpers


def clamp(v: float, a: float, b: float) -> float:
    return min(b, max(a, v))


def ease_in_out(t: float) -> float:
    t = clamp(t, 0.0, 1.0)
    return 4 * t * t * t if t < 0.5 else 1 - pow(-2 * t + 2, 3) / 2


def ease_out(t: float) -> float:
    t = clamp(t, 0.0, 1.0)
    return 1 - pow(1 - t, 3)


def lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def ffmpeg_bin() -> str:
    exe = ARGS.get("ffmpeg") or os.environ.get("FFMPEG") or shutil.which("ffmpeg")
    if not exe:
        sys.exit("ffmpeg was not found. Put it on PATH or pass ffmpeg=<path>.")
    return exe


def ffprobe_bin() -> str:
    ff = Path(ffmpeg_bin())
    probe = ff.with_name(ff.name.replace("ffmpeg", "ffprobe"))
    return str(probe) if probe.exists() else (shutil.which("ffprobe") or sys.exit("ffprobe was not found next to ffmpeg."))


def media_seconds(path: Path) -> float:
    out = subprocess.run(
        [ffprobe_bin(), "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", str(path)],
        capture_output=True, text=True, check=True,
    )
    return float(out.stdout.strip())


def say(msg: str) -> None:
    print(f">> {msg}", flush=True)


# Screen footage: frames, events and the camera


@dataclass
class Zoom:
    t0: float
    t1: float
    box: tuple[float, float, float, float]
    scale: float
    label: str


class Camera:
    """The crop rectangle over time. Every change of subject eases from wherever the camera is."""

    def __init__(self, zooms: list[Zoom], src_w: int, src_h: int):
        self.sw, self.sh = src_w, src_h
        full = (0.0, 0.0, float(src_w), float(src_h))
        changes: list[tuple[float, tuple[float, float, float, float]]] = []
        zs = sorted(zooms, key=lambda z: z.t0)
        for i, z in enumerate(zs):
            changes.append((z.t0, self.rect_for(z)))
            nxt = zs[i + 1].t0 if i + 1 < len(zs) else math.inf
            if z.t1 is not None and nxt - z.t1 > 0.1:
                changes.append((z.t1, full))
        changes.sort(key=lambda c: c[0])
        self.times = [c[0] for c in changes]
        self.targets = [c[1] for c in changes]
        # The camera value at the moment of each change, so each move starts where the last one was.
        self.starts: list[tuple[float, float, float, float]] = []
        cur = full
        for i, (t, _) in enumerate(changes):
            if i > 0:
                cur = self._blend(self.starts[i - 1], self.targets[i - 1], (t - self.times[i - 1]) / ZOOM_EASE_S)
            self.starts.append(cur)
        self.full = full

    def rect_for(self, z: Zoom) -> tuple[float, float, float, float]:
        bx, by, bw, bh = z.box
        s = clamp(z.scale, 1.0, MAX_ZOOM)
        # Never crop the subject itself: back off the zoom until the box fits with a margin.
        s = min(s, self.sw / max(1.0, bw * 1.12), self.sh / max(1.0, bh * 1.12))
        s = max(1.0, s)
        w, h = self.sw / s, self.sh / s
        cx = clamp(bx + bw / 2, w / 2, self.sw - w / 2)
        cy = clamp(by + bh / 2, h / 2, self.sh - h / 2)
        return (cx - w / 2, cy - h / 2, w, h)

    def _blend(self, a, b, t):
        e = ease_in_out(t)
        x0, y0, w, h = (lerp(a[k], b[k], e) for k in range(4))
        # Between subjects far apart, pull back mid move and push in again rather than whip across.
        ca = (a[0] + a[2] / 2, a[1] + a[3] / 2)
        cb = (b[0] + b[2] / 2, b[1] + b[3] / 2)
        dist = math.hypot(cb[0] - ca[0], cb[1] - ca[1]) / self.sw
        if dist > 0.22:
            bump = min(1.0, (dist - 0.22) / 0.3) * math.sin(math.pi * e) * 0.85
            cx, cy = x0 + w / 2, y0 + h / 2
            w = w + (self.sw - w) * bump
            h = w * self.sh / self.sw
            x0 = clamp(cx - w / 2, 0, self.sw - w)
            y0 = clamp(cy - h / 2, 0, self.sh - h)
        return (x0, y0, w, h)

    def at(self, t: float) -> tuple[float, float, float, float]:
        i = bisect.bisect_right(self.times, t) - 1
        if i < 0:
            return self.full
        return self._blend(self.starts[i], self.targets[i], (t - self.times[i]) / ZOOM_EASE_S)


class Spring:
    """The logged cursor path, smoothed by a critically damped spring so it glides and never jitters."""

    def __init__(self, path: list[dict], omega: float = 16.0, rate: int = 240):
        self.ok = len(path) > 0
        if not self.ok:
            return
        ts = np.array([p["t"] for p in path], dtype=np.float64)
        xs = np.array([p["x"] for p in path], dtype=np.float64)
        ys = np.array([p["y"] for p in path], dtype=np.float64)
        start, end = ts[0], ts[-1] + 3.0
        n = int((end - start) * rate) + 2
        self.t = start + np.arange(n) / rate
        tx = np.interp(self.t, ts, xs)
        ty = np.interp(self.t, ts, ys)
        px, py, vx, vy = tx[0], ty[0], 0.0, 0.0
        ox, oy = np.empty(n), np.empty(n)
        dt = 1.0 / rate
        for i in range(n):
            ax = omega * omega * (tx[i] - px) - 2 * omega * vx
            ay = omega * omega * (ty[i] - py) - 2 * omega * vy
            vx += ax * dt
            vy += ay * dt
            px += vx * dt
            py += vy * dt
            ox[i], oy[i] = px, py
        self.x, self.y = ox, oy

    def at(self, t: float) -> tuple[float, float] | None:
        if not self.ok:
            return None
        return float(np.interp(t, self.t, self.x)), float(np.interp(t, self.t, self.y))


class Shot:
    def __init__(self, folder: Path):
        self.folder = folder
        fr = json.loads((folder / "frames.json").read_text())
        self.ev = json.loads((folder / "events.json").read_text())
        self.frames = sorted(fr["frames"], key=lambda f: f["t"])
        if not self.frames:
            raise SystemExit(f"{folder} has no frames")
        self.ft = [f["t"] for f in self.frames]
        vp = self.ev.get("viewport") or fr.get("viewport") or {"width": 2560, "height": 1440}
        self.sw, self.sh = int(vp["width"]), int(vp["height"])
        zooms = [
            Zoom(z["t0"], z.get("t1") or self.ev["endedAt"], (z["box"]["x"], z["box"]["y"], z["box"]["w"], z["box"]["h"]), z["scale"], z.get("label", ""))
            for z in self.ev.get("zooms", [])
        ]
        self.zooms = zooms
        self.camera = Camera(zooms, self.sw, self.sh)
        self.cursor = Spring(self.ev.get("cursor", []))
        self.clicks = self.ev.get("clicks", [])
        self.click_t = [c["t"] for c in self.clicks]
        self.marks = self.ev.get("marks", [])
        self.start = max(self.ev.get("startedAt") or self.ft[0], self.ft[0])
        self.end = self.ev.get("endedAt") or self.ft[-1]
        self._cache: tuple[int, Image.Image] | None = None
        self._check_scroll_zoom()

    def _check_scroll_zoom(self) -> None:
        for s in self.ev.get("scrolls", []):
            for z in self.zooms:
                for edge in (z.t0, z.t1):
                    if s["t0"] < edge + ZOOM_EASE_S and edge < s["t1"]:
                        say(f"warning: shot {self.ev.get('shot')} changes zoom ({z.label}) while scrolling")

    def mark(self, name: str) -> float | None:
        for m in self.marks:
            if m["name"] == name:
                return m["t"]
        return None

    def frame(self, t: float) -> Image.Image:
        i = max(0, bisect.bisect_right(self.ft, t) - 1)
        if self._cache and self._cache[0] == i:
            return self._cache[1]
        img = Image.open(self.folder / self.frames[i]["file"]).convert("RGB")
        if img.size != (self.sw, self.sh):
            img = img.resize((self.sw, self.sh), Image.LANCZOS)
        self._cache = (i, img)
        return img

    def kept_spans(self, t_in: float, compress_waits: bool) -> list[tuple[float, float]]:
        """Source time spans to keep. Long waits for a real event become a clean cut."""
        spans = [(t_in, self.end)]
        if not compress_waits:
            return spans
        starts = [m for m in self.marks if m["name"] == "wait start"]
        ends = [m for m in self.marks if m["name"] == "wait end"]
        for s in starts:
            e = next((x for x in ends if x["t"] >= s["t"] and x.get("desc") == s.get("desc")), None)
            if not e or e["t"] - s["t"] < 1.6:
                continue
            cut_a, cut_b = s["t"] + 0.5, e["t"] - 0.6
            nxt = []
            for a, b in spans:
                if cut_b <= a or cut_a >= b:
                    nxt.append((a, b))
                    continue
                if cut_a > a:
                    nxt.append((a, cut_a))
                if cut_b < b:
                    nxt.append((cut_b, b))
            spans = nxt
        return spans

    def timed_spans(self, t_in: float, compress_waits: bool, fast: list | None) -> list[tuple[float, float, float]]:
        """Kept spans with a playback speed each. fast holds [from, to, speed] in seconds from the shot start."""
        out = [(a, b, 1.0) for a, b in self.kept_spans(t_in, compress_waits)]
        for f0, f1, speed in fast or []:
            fa, fb = self.start + f0, self.start + f1
            nxt = []
            for a, b, sp in out:
                if fb <= a or fa >= b:
                    nxt.append((a, b, sp))
                    continue
                if fa > a:
                    nxt.append((a, fa, sp))
                nxt.append((max(a, fa), min(b, fb), speed))
                if fb < b:
                    nxt.append((fb, b, sp))
            out = nxt
        return out

    def idle_gaps(self, spans: list[tuple[float, float, float]]) -> list[tuple[float, float]]:
        """Stretches inside kept, normal speed spans where nothing moves on purpose: no zoom easing, click,
        scroll, arrival or cut. These are the director's holds, which can play faster without a cut."""
        busy = []
        for z in self.zooms:
            busy += [(z.t0, z.t0 + ZOOM_EASE_S + 0.1), (z.t1, z.t1 + ZOOM_EASE_S + 0.1)]
        busy += [(c["t"] - 0.9, c["t"] + 0.5) for c in self.clicks]
        busy += [(s["t0"], s["t1"]) for s in self.ev.get("scrolls", [])]
        busy += [(m["t"] - 0.2, m["t"] + 1.0) for m in self.marks if m["name"] not in ("wait start",)]
        busy += [(c["t"] - 0.3, c["t"] + 0.8) for c in self.ev.get("cuts", [])]
        busy.sort()
        gaps = []
        for a, b, sp in spans:
            if sp != 1.0:
                continue
            cur = a
            for x0, x1 in busy:
                if x1 <= cur or x0 >= b:
                    continue
                if x0 > cur:
                    gaps.append((cur, x0))
                cur = max(cur, x1)
            if cur < b:
                gaps.append((cur, b))
        return [(a, b) for a, b in gaps if b - a > 1.3]

    def natural(self, spans: list[tuple[float, float, float]], t_in: float) -> tuple[float, float]:
        """Shortest and longest honest length: all the action, plus up to 2.5 s of held last frame."""
        full = sum((b - a) / sp for a, b, sp in spans)
        last_action = max(
            [z.t1 + ZOOM_EASE_S for z in self.zooms] + [c["t"] + RIPPLE_S for c in self.clicks] + [m["t"] + 0.6 for m in self.marks] + [t_in + 1.5]
        )
        need = 0.0
        for a, b, sp in spans:
            if last_action <= a:
                break
            need += (min(b, last_action) - a) / sp
        return min(full, need + 0.4), full + 2.5


# Drawing: cursor, ripple, caption card


def load_font(size: int) -> ImageFont.FreeTypeFont:
    path = ARGS.get("font") or str(FONT_DIR / "atkinson-next.woff2")
    try:
        f = ImageFont.truetype(path, size)
    except OSError as e:
        sys.exit(f"Could not load the caption font {path}: {e}. Pass font=<a TTF of Atkinson Hyperlegible Next>.")
    try:
        axes = f.get_variation_axes()
        if axes:
            f.set_variation_by_axes([clamp(560 if a.get("name", b"") in (b"Weight", "Weight") else a["default"], a["minimum"], a["maximum"]) for a in axes])
    except (OSError, AttributeError):
        pass
    return f


def cursor_sprite(height: int) -> tuple[Image.Image, tuple[int, int]]:
    """A macOS style arrow drawn as a vector: white fill, thin dark outline, soft shadow. Returns sprite and tip offset."""
    ss = 4
    shape = [(0, 0), (0, 16.6), (3.9, 12.9), (6.6, 19.2), (9.3, 18.1), (6.7, 11.9), (11.9, 11.9)]
    unit = height / 19.5
    pad = int(height * 0.6)
    size = (int(12.5 * unit) + pad * 2, int(19.8 * unit) + pad * 2)
    big = (size[0] * ss, size[1] * ss)
    pts = [((x * unit + pad) * ss, (y * unit + pad) * ss) for x, y in shape]
    shadow = Image.new("L", big, 0)
    ImageDraw.Draw(shadow).polygon([(x + 0.9 * unit * ss, y + 1.6 * unit * ss) for x, y in pts], fill=110)
    shadow = shadow.filter(ImageFilter.GaussianBlur(1.6 * unit * ss))
    img = Image.new("RGBA", big, (0, 0, 0, 0))
    img.putalpha(shadow)
    img = Image.merge("RGBA", (Image.new("L", big, 0), Image.new("L", big, 0), Image.new("L", big, 0), shadow))
    d = ImageDraw.Draw(img)
    d.polygon(pts, fill=(255, 255, 255, 255), outline=(24, 24, 28, 255), width=max(1, int(0.95 * unit * ss)))
    img = img.resize(size, Image.LANCZOS)
    return img, (pad, pad)


class Overlay:
    def __init__(self):
        self.cursor_cache: dict[int, tuple[Image.Image, tuple[int, int]]] = {}
        self.card_cache: dict[str, Image.Image] = {}
        self.font = load_font(38)

    def cursor(self, frame: Image.Image, x: float, y: float, scale: float) -> None:
        h = int(round(31 * scale))
        if h not in self.cursor_cache:
            self.cursor_cache[h] = cursor_sprite(h)
        spr, (ox, oy) = self.cursor_cache[h]
        frame.alpha_composite(spr, (int(round(x - ox)), int(round(y - oy))))

    def ripple(self, frame: Image.Image, x: float, y: float, p: float, scale: float) -> None:
        r = lerp(10, 64, ease_out(p)) * scale
        alpha = int(235 * (1 - p) ** 1.4)
        width = lerp(6, 1.5, p) * scale
        ss = 3
        box = int(r + width + 4)
        patch = Image.new("RGBA", (box * 2 * ss, box * 2 * ss), (0, 0, 0, 0))
        d = ImageDraw.Draw(patch)
        c = box * ss
        d.ellipse((c - r * ss, c - r * ss, c + r * ss, c + r * ss), outline=(*AMBER, alpha), width=max(1, int(width * ss)))
        inner = r * 0.55 * ss
        d.ellipse((c - inner, c - inner, c + inner, c + inner), fill=(*AMBER, int(alpha * 0.18)))
        patch = patch.resize((box * 2, box * 2), Image.LANCZOS)
        frame.alpha_composite(patch, (int(x - box), int(y - box)))

    def card(self, text: str) -> Image.Image:
        if text in self.card_cache:
            return self.card_cache[text]
        ss = 2
        pad_x, pad_y, radius = 30, 20, 16
        l, t, r, b = self.font.getbbox(text)
        w = int(r - l + pad_x * 2)
        h = int(self.font.size * 1.18 + pad_y * 2)
        big = Image.new("RGBA", (w * ss, h * ss), (0, 0, 0, 0))
        d = ImageDraw.Draw(big)
        d.rounded_rectangle((0, 0, w * ss - 1, h * ss - 1), radius=radius * ss, fill=CARD_BG, outline=CARD_BORDER, width=ss)
        img = big.resize((w, h), Image.LANCZOS)
        ImageDraw.Draw(img).text((pad_x - l, (h - self.font.size * 1.18) / 2 + self.font.size * 0.93), text, font=self.font, fill=(*PAPER, 255), anchor="ls")
        self.card_cache[text] = img
        return img


CAPTION_SPOTS = ("lower-left", "lower-right", "upper-left")


def caption_xy(card: Image.Image, spot: str) -> tuple[int, int]:
    m = 56
    if spot == "lower-right":
        return W - m - card.width, H - m - card.height
    if spot == "upper-left":
        return m, m + 40
    return m, H - m - card.height


def rects_overlap(a, b) -> bool:
    return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]


# Phone clips


def led_moment(clip: Path) -> float | None:
    """When the beacon LED changes colour: the biggest jump in hue or brightness of the brightest pixels."""
    w, h, rate = 96, 54, 15
    proc = subprocess.run(
        [ffmpeg_bin(), "-v", "error", "-i", str(clip), "-vf", f"fps={rate},scale={w}:{h}", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        capture_output=True, check=True,
    )
    frames = np.frombuffer(proc.stdout, dtype=np.uint8)
    n = frames.size // (w * h * 3)
    if n < 4:
        return None
    frames = frames[: n * w * h * 3].reshape(n, w * h, 3).astype(np.float32) / 255
    feats = []
    for f in frames:
        lum = f @ np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)
        top = f[lum >= np.quantile(lum, 0.985)]
        r, g, b = top.mean(axis=0)
        hh, _, vv = colorsys.rgb_to_hsv(float(r), float(g), float(b))
        feats.append((hh, vv, float(lum.mean())))
    score = np.zeros(n)
    for i in range(1, n):
        dh = abs(feats[i][0] - feats[i - 1][0])
        dh = min(dh, 1 - dh)
        score[i] = dh * 2.5 + abs(feats[i][1] - feats[i - 1][1]) + abs(feats[i][2] - feats[i - 1][2]) * 0.5
    score = np.convolve(score, np.ones(3) / 3, mode="same")
    i = int(np.argmax(score))
    if score[i] < 0.06:
        return None
    return i / rate


@dataclass
class Phone:
    path: Path
    start: float
    avail: float


def prepare_phone(name: str, start: float | None = None) -> Phone | None:
    clip = FOOTAGE / name
    if not clip.exists():
        return None
    total = media_seconds(clip)
    if start is not None:
        return Phone(clip, start, total - start)
    moment = led_moment(clip)
    if moment is None:
        say(f"{name}: no clear LED change found, using the middle")
        start = max(0.0, total / 2 - 1.5)
    else:
        say(f"{name}: LED changes at {moment:.2f} s")
        start = clamp(moment - 1.1, 0.0, max(0.0, total - 2.0))
    return Phone(clip, start, total - start)


def phone_frames(p: Phone, seconds: float, zoom: dict | None, fit: str = "fill"):
    if fit == "blur":
        # Portrait footage: the whole frame, centred over a soft, darkened fill of itself.
        vf = (
            f"split[a][b];[a]scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},boxblur=40:4,eq=brightness=-0.18[bg];"
            f"[b]scale=-2:{H}:flags=lanczos[fg];[bg][fg]overlay=(W-w)/2:0,fps={FPS}"
        )
    else:
        vf = f"scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},fps={FPS}"
    if zoom:
        s = float(zoom.get("scale", 1.0))
        cx, cy = zoom.get("center", [0.5, 0.5])
        cw, ch = W / s, H / s
        x = clamp(cx * W - cw / 2, 0, W - cw)
        y = clamp(cy * H - ch / 2, 0, H - ch)
        vf += f",crop={int(cw)}:{int(ch)}:{int(x)}:{int(y)},scale={W}:{H}:flags=lanczos"
    proc = subprocess.Popen(
        [ffmpeg_bin(), "-v", "error", "-ss", f"{p.start:.3f}", "-t", f"{seconds + 0.5:.3f}", "-i", str(p.path), "-vf", vf, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        stdout=subprocess.PIPE,
    )
    last = None
    size = W * H * 3
    for _ in range(int(round(seconds * FPS))):
        buf = proc.stdout.read(size)
        if len(buf) == size:
            last = Image.frombuffer("RGB", (W, H), buf, "raw", "RGB", 0, 1)
        yield (last or Image.new("RGB", (W, H))).copy()
    proc.stdout.close()
    proc.wait()


# Narration


def env_value(name: str) -> str | None:
    """Read one value from the repo .env without ever printing it."""
    if os.environ.get(name):
        return os.environ[name]
    env = REPO / ".env"
    if not env.exists():
        return None
    for line in env.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line.startswith(f"{name}="):
            return line.split("=", 1)[1].strip().strip('"').strip("'")
    return None


def tts_line(text: str, voice: dict) -> Path:
    OUT.joinpath("narration").mkdir(parents=True, exist_ok=True)
    key = hashlib.sha256(json.dumps([text, voice], sort_keys=True).encode()).hexdigest()[:16]
    path = OUT / "narration" / f"{key}.mp3"
    if path.exists() and path.stat().st_size > 1000:
        return path
    api_key = env_value("ELEVENLABS_API_KEY")
    if not api_key:
        sys.exit("ELEVENLABS_API_KEY is not set in the repo .env; use narration=off to plan without audio.")
    body = json.dumps({
        "text": text,
        "model_id": voice.get("model_id", "eleven_multilingual_v2"),
        "voice_settings": {k: voice[k] for k in ("stability", "similarity_boost", "style") if k in voice},
    }).encode()
    req = urllib.request.Request(
        f"https://api.elevenlabs.io/v1/text-to-speech/{voice['voice_id']}?output_format=mp3_44100_128",
        data=body, method="POST",
        headers={"xi-api-key": api_key, "content-type": "application/json", "accept": "audio/mpeg"},
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            path.write_bytes(r.read())
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:300]
        sys.exit(f"ElevenLabs refused the line ({e.code}): {detail}")
    say(f"narration line generated: {text[:50]}")
    return path


def line_seconds(text: str, voice: dict) -> tuple[float, Path | None]:
    if ARGS.get("narration") == "off":
        return len(text.split()) / 2.55 + 0.3, None
    p = tts_line(text, voice)
    return media_seconds(p), p


# The timeline


@dataclass
class Seg:
    spec: dict
    kind: str
    start: float = 0.0
    dur: float = 0.0
    shot: Shot | None = None
    phone: Phone | None = None
    t_in: float = 0.0
    spans: list = field(default_factory=list)
    lo: float = 2.0
    hi: float = 4.0
    line: str | None = None
    line_s: float = 0.0
    line_path: Path | None = None
    line_at: float | None = None
    caption_spot: str = "lower-left"


def load_edit() -> dict:
    return json.loads((HERE / "edit.json").read_text(encoding="utf-8"))


def build_timeline(edit: dict) -> list[Seg]:
    voice = edit["voice"]
    segs: list[Seg] = []
    for spec in edit["segments"]:
        if "shot" in spec:
            folder = SCREEN / f"shot-{spec['shot']:02d}"
            if not folder.exists():
                say(f"missing screen footage for shot {spec['shot']} ({folder.relative_to(HERE)}), skipped")
                continue
            sh = Shot(folder)
            restage_zooms(sh, spec)
            t_in = sh.start + float(spec.get("in", 0.25))
            if spec.get("from_mark"):
                m = sh.mark(spec["from_mark"])
                if m is not None:
                    t_in = max(t_in, m - float(spec.get("lead", 1.0)))
            seg = Seg(spec, "screen", shot=sh, t_in=t_in)
            seg.spans = sh.timed_spans(t_in, bool(spec.get("compress_waits")), spec.get("fast"))
            seg.lo, seg.hi = sh.natural(seg.spans, t_in)
            if spec.get("min_seconds"):
                seg.lo = max(seg.lo, min(float(spec["min_seconds"]), seg.hi))
        else:
            ph = prepare_phone(spec["phone"], spec.get("start"))
            if ph is None:
                if not spec.get("optional"):
                    say(f"missing phone clip footage/{spec['phone']}, skipped")
                continue
            lo, hi = spec.get("seconds", [2, 4])
            seg = Seg(spec, "phone", phone=ph, lo=min(lo, ph.avail), hi=min(hi, ph.avail))
        if spec.get("narration"):
            seg.line = spec["narration"]
            seg.line_s, seg.line_path = line_seconds(seg.line, voice)
        if seg.kind == "screen" and spec.get("tighten", True):
            tighten(seg, max(4.0, seg.line_s + LINE_LEAD_S + LINE_TAIL_S + 0.6))
        segs.append(seg)

    # Lay the narration first, then let each segment stretch within its honest range to fit it.
    t = 0.0
    prev_end = 0.0
    for seg in segs:
        seg.start = t
        need = seg.lo
        if seg.line:
            seg.line_at = max(t + LINE_LEAD_S, prev_end + LINE_GAP_S)
            prev_end = seg.line_at + seg.line_s
            need = max(need, prev_end + LINE_TAIL_S - t)
        seg.dur = clamp(need, seg.lo, seg.hi)
        if seg.spec.get("fade_out"):
            seg.dur = clamp(max(seg.dur, prev_end + LINE_TAIL_S + seg.spec["fade_out"] - t), seg.lo, seg.hi + 1.5)
        t += seg.dur

    # Keep under the cap by shortening the segment marked shrink_first.
    cap = float(edit.get("max_total_seconds", 1e9))
    over = t - cap
    if over > 0:
        for seg in segs:
            if seg.spec.get("shrink_first"):
                cut = min(over, seg.dur - seg.lo)
                seg.dur -= cut
                over -= cut
        t = 0.0
        for seg in segs:
            seg.start = t
            t += seg.dur
        if over > 0:
            say(f"warning: the film is {over:.1f} s over the {cap:.0f} s cap")

    for seg in segs:
        place_caption(seg)
    return segs


def restage_zooms(sh: Shot, spec: dict) -> None:
    """Edit time camera choices: recentre a recorded zoom (zoom_boxes, by label) or add a push onto a
    region at a marked moment (add_zooms). The frames themselves are never touched."""
    boxes = spec.get("zoom_boxes") or {}
    for z in sh.zooms:
        if z.label in boxes:
            z.box = tuple(boxes[z.label])
    for a in spec.get("add_zooms") or []:
        m = sh.mark(a["mark"])
        if m is None:
            say(f"warning: shot {spec.get('shot')} has no mark {a['mark']!r}; extra zoom skipped")
            continue
        t0 = m + float(a.get("after", 0.0))
        t1 = sh.end + 5 if a.get("until_end") else t0 + float(a.get("hold", 3.0))
        sh.zooms.append(Zoom(t0, t1, tuple(a["box"]), float(a["scale"]), a.get("label", "edit zoom")))
    if boxes or spec.get("add_zooms"):
        sh.camera = Camera(sh.zooms, sh.sw, sh.sh)


def tighten(seg: Seg, target: float) -> None:
    """When the action outlasts the narration, play the idle holds faster (at most 3x, never under
    1.3 s each) until the segment fits the voice. Speed, not cuts, so the live 3D scene stays continuous."""
    excess = seg.lo - target
    if excess <= 0.3:
        return
    sh = seg.shot
    gaps = [(a, b) for a, b in sh.idle_gaps(seg.spans) if a < sh.end]
    room = [(a, b, (b - a) - max(1.3, (b - a) / 3.0)) for a, b in gaps]
    total_room = sum(r for _, _, r in room)
    if total_room <= 0:
        return
    k = min(1.0, excess / total_room)
    fast = [[a - sh.start, b - sh.start, (b - a) / ((b - a) - r * k)] for a, b, r in room if r * k > 0.05]
    extra = seg.spec.get("fast") or []
    seg.spans = sh.timed_spans(seg.t_in, bool(seg.spec.get("compress_waits")), extra + fast)
    seg.lo, seg.hi = sh.natural(seg.spans, seg.t_in)


def src_time(seg: Seg, local: float) -> float:
    left = local
    for a, b, sp in seg.spans:
        d = (b - a) / sp
        if left <= d:
            return a + left * sp
        left -= d
    return seg.spans[-1][1] if seg.spans else seg.t_in + local


def out_rect_of(box, rect) -> tuple[float, float, float, float]:
    x0, y0, w, h = rect
    k = W / w
    bx, by, bw, bh = box
    return ((bx - x0) * k, (by - y0) * k, (bx + bw - x0) * k, (by + bh - y0) * k)


def place_caption(seg: Seg) -> None:
    text = seg.spec.get("caption")
    if not text or seg.kind != "screen":
        return
    card = OVERLAY.card(text)
    busy = []
    sh = seg.shot
    for z in sh.zooms:
        # A gentle whole scene push (like the city in shot 2) has no subject a caption could hide.
        if z.t1 < seg.t_in or z.scale < 1.2:
            continue
        rect = sh.camera.rect_for(z)
        busy.append(out_rect_of(z.box, rect))
    for c in sh.clicks:
        if c["t"] >= seg.t_in:
            b = c["box"]
            busy.append(out_rect_of((b["x"], b["y"], b["w"], b["h"]), sh.camera.at(c["t"])))
    for spot in CAPTION_SPOTS:
        x, y = caption_xy(card, spot)
        mine = (x - 12, y - 12, x + card.width + 12, y + card.height + 12)
        if not any(rects_overlap(mine, b) for b in busy):
            seg.caption_spot = spot
            return
    say(f"warning: no caption spot clears every zoom target in shot {seg.spec.get('shot')}; using lower-left")


# Rendering


OVERLAY: Overlay


def compose_screen(seg: Seg, local: float) -> Image.Image:
    sh = seg.shot
    ts = src_time(seg, local)
    src = sh.frame(ts)
    rect = sh.camera.at(ts)
    dt = 1.0 / FPS
    before, after = sh.camera.at(ts - dt), sh.camera.at(ts + dt)
    k = W / rect[2]
    speed = (math.hypot((after[0] + after[2] / 2) - (before[0] + before[2] / 2), (after[1] + after[3] / 2) - (before[1] + before[3] / 2)) + abs(after[2] - before[2])) * k / 2
    frame = crop(src, rect)
    # Subtle motion blur only on fast pans: blend the camera a third of a frame either side.
    strength = clamp((speed - 24) / 60, 0.0, 1.0)
    if strength > 0:
        a = np.asarray(crop(src, sh.camera.at(ts - dt / 4)), dtype=np.float32)
        b = np.asarray(crop(src, sh.camera.at(ts + dt / 4)), dtype=np.float32)
        c = np.asarray(frame, dtype=np.float32)
        side = 0.13 * strength
        frame = Image.fromarray(np.clip(c * (1 - 2 * side) + (a + b) * side, 0, 255).astype(np.uint8))
    frame = frame.convert("RGBA")
    zoom = sh.sw / rect[2]
    ui = 1 + (zoom - 1) * 0.55
    # Click ripples, then the cursor on top.
    i = bisect.bisect_right(sh.click_t, ts)
    for c in sh.clicks[max(0, i - 3): i]:
        p = (ts - c["t"]) / RIPPLE_S
        if 0 <= p < 1:
            frame_x = (c["x"] - rect[0]) * k
            frame_y = (c["y"] - rect[1]) * k
            OVERLAY.ripple(frame, frame_x, frame_y, p, ui)
    pos = sh.cursor.at(ts)
    if pos:
        press = 1.0
        for c in sh.clicks[max(0, i - 2): min(len(sh.clicks), i + 1)]:
            d = abs(ts - c["t"])
            if d < 0.14:
                press = min(press, 0.86 + 0.14 * (d / 0.14))
        OVERLAY.cursor(frame, (pos[0] - rect[0]) * k, (pos[1] - rect[1]) * k, ui * press)
    return frame


def crop(src: Image.Image, rect) -> Image.Image:
    x0, y0, w, h = rect
    return src.resize((W, H), Image.LANCZOS, box=(x0, y0, x0 + w, y0 + h))


def draw_caption(frame: Image.Image, seg: Seg, local: float, prev: Seg | None, nxt: Seg | None) -> None:
    text = seg.spec.get("caption")
    if not text:
        return
    card = OVERLAY.card(text)
    same_prev = prev is not None and prev.spec.get("caption") == text
    same_next = nxt is not None and nxt.spec.get("caption") == text
    a_in = 1.0 if same_prev else clamp((local - 0.15) / 0.3, 0, 1)
    a_out = 1.0 if same_next else clamp((seg.dur - local - 0.05) / 0.3, 0, 1)
    alpha = min(a_in, a_out)
    if alpha <= 0:
        return
    spot = seg.caption_spot if seg.kind == "screen" else (prev.caption_spot if same_prev and prev else "lower-left")
    if alpha < 1:
        card = card.copy()
        card.putalpha(card.getchannel("A").point(lambda v: int(v * alpha)))
    frame.alpha_composite(card, caption_xy(card, spot))


def render(segs: list[Seg], out_path: Path, t_from: float = 0.0, t_to: float | None = None, audio: Path | None = None) -> None:
    total = sum(s.dur for s in segs)
    t_to = min(total, t_to if t_to is not None else total)
    n0, n1 = int(round(t_from * FPS)), int(round(t_to * FPS))
    out_path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [ffmpeg_bin(), "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-"]
    if audio:
        cmd += ["-ss", f"{t_from:.3f}", "-i", str(audio), "-map", "0:v", "-map", "1:a", "-c:a", "aac", "-b:a", "192k", "-shortest"]
    cmd += [
        "-vf", "scale=out_color_matrix=bt709:out_range=tv", "-c:v", "libx264", "-preset", "slow", "-crf", "18",
        "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
        "-r", str(FPS), "-movflags", "+faststart", str(out_path),
    ]
    enc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    phone_iter = None
    phone_seg = None
    for n in range(n0, n1):
        t = n / FPS
        idx = max(0, min(len(segs) - 1, bisect.bisect_right([s.start for s in segs], t) - 1))
        seg = segs[idx]
        local = t - seg.start
        if seg.kind == "screen":
            frame = compose_screen(seg, local)
        else:
            if phone_seg is not seg:
                skip = int(round(local * FPS))
                phone_iter = phone_frames(seg.phone, seg.dur, seg.spec.get("zoom"), seg.spec.get("fit", "fill"))
                for _ in range(skip):
                    next(phone_iter, None)
                phone_seg = seg
            img = next(phone_iter, None) or Image.new("RGB", (W, H))
            frame = img.convert("RGBA")
        draw_caption(frame, seg, local, segs[idx - 1] if idx > 0 else None, segs[idx + 1] if idx + 1 < len(segs) else None)
        fade = seg.spec.get("fade_out")
        if fade and seg.dur - local < fade:
            k = clamp((seg.dur - local) / fade, 0, 1)
            frame = Image.blend(Image.new("RGBA", (W, H), (0, 0, 0, 255)), frame, k)
        enc.stdin.write(frame.convert("RGB").tobytes())
        if (n - n0) % (FPS * 5) == 0:
            print(f"   {t:6.1f} s of {t_to:.1f} s", flush=True)
    enc.stdin.close()
    if enc.wait() != 0:
        sys.exit("ffmpeg failed while encoding")
    say(f"wrote {out_path.relative_to(HERE)} ({t_to - t_from:.1f} s)")


def mix_narration(segs: list[Seg], total: float) -> Path | None:
    lines = [s for s in segs if s.line_path]
    if not lines:
        return None
    out = OUT / "narration.mp3"
    cmd = [ffmpeg_bin(), "-y", "-v", "error"]
    for s in lines:
        cmd += ["-i", str(s.line_path)]
    parts = [f"[{i}:a]adelay={int(s.line_at * 1000)}:all=1[a{i}]" for i, s in enumerate(lines)]
    mix = "".join(f"[a{i}]" for i in range(len(lines)))
    # Web video loudness: about -16 LUFS integrated, peaks under -1.5 dBTP.
    graph = ";".join(parts) + f";{mix}amix=inputs={len(lines)}:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=11,apad,atrim=0:{total:.3f}[out]"
    cmd += ["-filter_complex", graph, "-map", "[out]", "-c:a", "libmp3lame", "-q:a", "2", str(out)]
    subprocess.run(cmd, check=True)
    say(f"wrote {out.relative_to(HERE)}")
    return out


def srt_time(t: float) -> str:
    ms = int(round(t * 1000))
    return f"{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d},{ms % 1000:03d}"


def write_srt(segs: list[Seg]) -> None:
    """Captions for accessibility: the narration, timed to the voice. The arrow between times is SRT syntax."""
    rows = []
    for s in segs:
        if s.line and s.line_at is not None:
            rows.append((s.line_at, s.line_at + s.line_s, s.line))
    text = "\n".join(f"{i}\n{srt_time(a)} --> {srt_time(b)}\n{line}\n" for i, (a, b, line) in enumerate(rows, 1))
    (OUT / "captions.srt").write_text(text, encoding="utf-8")
    say(f"wrote out/captions.srt ({len(rows)} lines)")


def busiest_window(segs: list[Seg], length: float = 10.0) -> float:
    """Start of the 10 s with the most camera work: zoom changes, strength of zoom and clicks."""
    events = []
    for s in segs:
        if s.kind != "screen":
            continue
        for z in s.shot.zooms:
            for edge, w in ((z.t0, z.scale), (z.t1, 0.5)):
                local = edge - s.t_in
                if 0 <= local <= s.dur:
                    events.append((s.start + local, w))
        for c in s.shot.clicks:
            local = c["t"] - s.t_in
            if 0 <= local <= s.dur:
                events.append((s.start + local, 0.6))
    total = sum(s.dur for s in segs)
    best, best_score = 0.0, -1.0
    t = 0.0
    while t + length <= total + 0.01:
        score = sum(w for (e, w) in events if t <= e <= t + length)
        if score > best_score:
            best, best_score = t, score
        t += 0.5
    return best


def print_plan(segs: list[Seg]) -> None:
    for s in segs:
        what = f"shot {s.spec['shot']}" if s.kind == "screen" else s.spec["phone"]
        line = f", voice {s.line_at:5.1f}+{s.line_s:.1f}" if s.line_at is not None else ""
        print(f"   {s.start:5.1f} s  {s.dur:4.1f} s  {what:18} caption {s.caption_spot if s.spec.get('caption') else 'none':11}{line}")
    print(f"   total {sum(s.dur for s in segs):.1f} s")


# A check render from any capture, before the real shoot


def cmd_test(src: Path) -> None:
    sh = Shot(src)
    t0 = sh.start + 0.5
    # Synthetic direction for a pipeline check only: a zoom onto the headline, a click on the first button.
    sh.zooms = [Zoom(t0 + 1.5, t0 + 5.0, (170, 580, 800, 470), 1.5, "test headline")]
    sh.camera = Camera(sh.zooms, sh.sw, sh.sh)
    sh.clicks = [{"t": t0 + 3.4, "x": 280, "y": 1230, "box": {"x": 180, "y": 1210, "w": 200, "h": 44}, "label": "test"}]
    sh.click_t = [t0 + 3.4]
    path = [{"t": p["t"], "x": p["x"], "y": p["y"]} for p in sh.ev.get("cursor", []) if p["t"] < t0 + 2.6]
    path += [{"t": t0 + 3.2, "x": 280, "y": 1230}, {"t": t0 + 7.5, "x": 330, "y": 1180}]
    sh.cursor = Spring(path)
    seg = Seg({"caption": "Test: the caption card, lower left", "shot": 0}, "screen", shot=sh, t_in=t0)
    seg.spans = [(t0, sh.end, 1.0)]
    seg.dur = min(7.5, sh.end - t0)
    place_caption(seg)
    render([seg], OUT / "test-post.mp4")
    for at in (0.5, 3.0, 3.55, 5.9):
        compose_and_caption(seg, at).convert("RGB").save(OUT / f"test-still-{at:.2f}.png")
    say("wrote out/test-still-*.png")


def compose_and_caption(seg: Seg, local: float) -> Image.Image:
    f = compose_screen(seg, local)
    draw_caption(f, seg, local, None, None)
    return f


def main() -> None:
    global OVERLAY
    if CMD in ("help", "-h"):
        print(__doc__)
        return
    OUT.mkdir(parents=True, exist_ok=True)
    OVERLAY = Overlay()
    if CMD == "test":
        cmd_test((HERE / ARGS["src"]).resolve() if "src" in ARGS else sys.exit("pass src=<shot folder>"))
        return
    if CMD == "voices":
        key = env_value("ELEVENLABS_API_KEY") or sys.exit("ELEVENLABS_API_KEY is not set in the repo .env")
        req = urllib.request.Request("https://api.elevenlabs.io/v1/voices", headers={"xi-api-key": key})
        with urllib.request.urlopen(req, timeout=60) as r:
            for v in json.load(r)["voices"]:
                print(f"   {v['voice_id']}  {v['name']}  {v.get('labels', {})}")
        return
    edit = load_edit()
    segs = build_timeline(edit)
    if not segs:
        sys.exit("No footage yet: record shots with the director first.")
    total = sum(s.dur for s in segs)
    if CMD == "plan":
        print_plan(segs)
        return
    if CMD == "narration":
        print_plan(segs)
        mix_narration(segs, total)
        return
    if CMD == "still":
        t = float(ARGS.get("t", 1.0))
        idx = max(0, bisect.bisect_right([s.start for s in segs], t) - 1)
        seg = segs[idx]
        if seg.kind != "screen":
            sys.exit("That moment is a phone clip; pick a screen moment.")
        compose_and_caption(seg, t - seg.start).convert("RGB").save(OUT / "still.png")
        say("wrote out/still.png")
        return
    audio = mix_narration(segs, total)
    if CMD == "render":
        print_plan(segs)
        render(segs, OUT / "porchlight-demo.mp4", audio=audio)
        write_srt(segs)
        start = busiest_window(segs)
        render(segs, OUT / "preview.mp4", start, start + 10.0, audio=audio)
        return
    if CMD == "preview":
        start = busiest_window(segs)
        say(f"preview window starts at {start:.1f} s")
        render(segs, OUT / "preview.mp4", start, start + 10.0, audio=audio)
        return
    sys.exit(f"Unknown command {CMD}. Run python post.py help")


if __name__ == "__main__":
    main()
