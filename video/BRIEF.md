# Porchlight demo video: brief for Claude Code

You are directing, recording and editing a 60 to 75 second demo video of Porchlight, in the style of Screen Studio: a smooth animated cursor, automatic zooms onto whatever is being clicked, click ripples, gentle camera moves, and clean captions. Read this whole file before doing anything. Work inside the repo at ~/projects/porchlight, in a new folder `video/`. Do not commit anything inside `video/footage` or `video/out`, and add both to .gitignore.

House rules: no double hyphens, em dashes or en dashes in any caption, narration or on-screen text. Never print or log secrets from .env. Do not install browser extensions. Everything runs locally.

## What the video must show, honestly

Porchlight is an offline-first neighbourhood emergency network. Real hardware (an Arduino beacon) talks Bluetooth to laptop nodes, the nodes gossip calls to each other with no internet, and the City's operations room receives everything when the link returns. The video must never fake an event: every call on screen must come from the real beacon, pressed by Gautam, while his phone films it. The script waits for real events instead of simulating them.

## The pipeline

1. **Director script** (`video/director.mjs`, Node and the `playwright` package, installed only inside `video/` with its own package.json, pinned exact version). It drives a real browser through the shot list below, pauses for Gautam's real actions with clear terminal prompts, and captures frames.
2. **Capture**: use the Chrome DevTools Protocol `Page.startScreencast` (jpeg, quality 92, every frame) at a 2560 by 1440 viewport, saving each frame with its timestamp, plus a JSON event log: cursor positions over time, every click (time, x, y, target bounding box), and every "zoom target" the director declares. Record at 2560 by 1440 so zooms in post stay sharp at 1920 by 1080 output.
3. **Browser and GPU**: the 3D city is WebGL and must be smooth. First try headed Chromium in WSLg with GPU flags. Measure the captured frame rate on the 3D landing page for 10 seconds. If it is below 24 frames per second, run the director on the Windows side instead: check for Node on Windows with `powershell.exe`, install Node LTS with winget only if missing and only after asking Gautam, and use Playwright with `channel: "chrome"` so it drives his installed Chrome with the real GPU. Report which path you used and the measured frame rate.
4. **Post** (`video/post.py`, Python with Pillow and numpy, plus ffmpeg): rebuild a constant 30 fps timeline from the timestamped frames, then for every output frame:
   - apply the zoom and pan from the event log: ease in over 0.7 s with a smooth ease in out curve, hold, ease out; maximum zoom 1.6, centred on the declared target, clamped to the frame edges;
   - draw a smooth macOS style cursor (render it yourself as a vector: white arrow, thin dark outline, soft shadow) following the logged path, smoothed with a critically damped spring so it glides, never jitters;
   - on each click, a soft ring ripple in warm amber (#f4b560) expanding and fading over 0.45 s;
   - a very subtle motion blur only during fast pans (blend 2 or 3 neighbouring frames, weighted);
   - captions (see below) as a lower left card: rounded rectangle, background rgba(7, 9, 22, 0.8), 1 px border rgba(241, 235, 223, 0.12), text #f1ebdf in Atkinson Hyperlegible Next (the woff2 files are in apps/city/public/fonts; convert or use a TTF of the same family if Pillow needs it), fading in over 0.3 s.
   Then encode H.264, CRF 18, yuv420p, 1920 by 1080, 30 fps, faststart.
5. **Phone footage**: Gautam will drop clips into `video/footage/` named `beacon-press.mp4`, `beacon-green.mp4`, `beacon-fall.mp4`, `beacon-mug.mp4`. Trim each to its best 2 to 4 seconds (detect the moment the LED changes colour by brightness and hue if you can, otherwise take the middle), scale and crop to fill 1920 by 1080, and cut them in at the points marked PHONE in the shot list. Keep their natural look; add the same caption card style.
6. **Narration**: generate it with the ElevenLabs text to speech API using ELEVENLABS_API_KEY from the repo .env (read it in code, never print it), a calm, warm English voice, the eleven_multilingual_v2 model. Save `video/out/narration.mp3`. Fit the edit to the narration, not the other way round. No music unless Gautam provides a licensed track.
7. **Output**: `video/out/porchlight-demo.mp4`, plus a 10 second `preview.mp4` of the most complex zoom so Gautam can check quality fast. Also export `video/out/captions.srt` for accessibility and for Devpost.

## Before recording: the stage

- Live site: https://leavethelighton.casa. The operations room needs Auth0 sign in with MFA: open the sign in page in the director's browser, and wait until Gautam has signed in himself (poll until /ops loads). Use a persistent browser profile in `video/.profile` so he signs in once. Never type his credentials.
- Nodes run locally: `CITY_URL=https://leavethelighton.casa npm run demo:local`, node console at http://localhost:7401 (19 Oak Terrace, one of the buddies of 12 Maple Crescent).
- Ask Gautam to reset first (Shift+R in the ops room, then `npm run demo:reset` with the nodes stopped, then start the nodes again) and to connect the beacon by Bluetooth on localhost:7401 in his normal Chrome, which must stay connected during the whole shoot. The director's browser is only for filming, and must not open localhost:7401 in a way that disconnects the beacon: open the node console read only in a second tab and do not click Connect.
- Click once on the ops page at the start so its arrival chime is allowed to play.
- Declare an emergency from the ops Menu before the shoot so the silence list is populated.

## Shot list (about 70 seconds)

Timings are targets; fit them to the narration.

| # | Time | Screen | What the director does | Caption |
| - | - | - | - | - |
| 1 | 0 to 6 s | Landing page hero | Load leavethelighton.casa, wait for the headline animation, slow cursor drift. No zoom. | none |
| 2 | 6 to 12 s | Landing, scroll into the derecho | Smooth wheel scroll through the derecho chapter so the city goes dark and the page dims. Gentle zoom 1.15 on the city. | May 21, 2022: over half of Ottawa loses power |
| 3 | 12 to 16 s | PHONE beacon-press | Gautam presses the real beacon. The director waits until the node console shows a call for 12 Maple Crescent, then continues. | One button. No app, no internet, no signal. |
| 4 | 16 to 24 s | Node console, localhost:7401 | Zoom 1.5 onto the buddy banner "You're a buddy for 12 Maple Crescent", then glide to "On my way" and click it. | Her buddy hears it first, offline |
| 5 | 24 to 27 s | PHONE beacon-green | The beacon turns green. | Help is on the way |
| 6 | 27 to 38 s | Ops room | Before shot 3, the director cut the city link from the Menu (Simulate a city outage). Now: open the Menu, click "Restore the city link". Hold on the moonlight arrival banner (zoom 1.4 on it), then let the camera flight play, then zoom 1.5 onto the drawer's "The call's journey" chain showing "held N s". | The street held her call through the outage |
| 7 | 38 to 44 s | Ops room ranking | Zoom 1.4 onto the ticket and the "Why Gemini ranked this home here" note. | Gemini suggests who to reach first. A person decides. |
| 8 | 44 to 50 s | PHONE beacon-fall, then ops | Gautam drops the beacon onto a folded towel, the purple countdown runs. The director waits for "Possible fall detected", zooms 1.4 onto the purple banner. (The beacon returns to idle 90 s after an acknowledgement, so leave time, or mark safe and wait.) | If she falls and cannot press, the beacon calls for her |
| 9 | 50 to 56 s | PHONE beacon-mug, then ops | Gautam lowers a mug over the beacon. The director waits for the "Power out" tag on 12 Maple Crescent and zooms 1.5 onto it and onto the Lights instrument reading "Out, needs power". | Lights out at a home that needs power moves her up the list |
| 10 | 56 to 64 s | Ops Menu, Send a notice | Type a short English notice, click Draft French, click Send to the street, then show localhost:7401 with the bilingual notice banner (zoom 1.4). | The City can speak back to a street with no internet |
| 11 | 64 to 70 s | Landing end card | Scroll to the last chapter, hold on "When the grid goes dark, the porch lights stay on." Fade to black. | Porchlight. leavethelighton.casa |

Voice calls (the ElevenLabs resident call and Hey Porchlight) need a real human voice, so they are not in the automated run. If Gautam also records one with the Windows Game Bar (Win + Alt + R) into `video/footage/voice-call.mp4`, cut 6 to 8 seconds of it in after shot 7 with a static zoom onto the transcript, captioned "It calls her, in English or French", and shorten shot 10 to keep the total under 80 seconds.

## Narration

Write it so it fits the shots; about 150 words; plain, warm, confident. Starting point, edit freely:

> When the grid goes dark, the porch lights stay on.
> In 2022, a derecho left more than half of Ottawa without power, and with it the phones, the internet and the outage map.
> Porchlight is an emergency network that neighbours run themselves.
> Margaret presses one button. Her beacon signs the call and sends it over Bluetooth.
> Her buddy hears it first, with no internet at all, and taps On my way. Her beacon turns green.
> The street holds her call through the outage, and when the link returns, City Hall receives everything, verified.
> Gemini suggests who to reach first. A coordinator decides.
> If she falls and cannot press, the beacon calls for her. If her lights go out, the City knows she needs power.
> And the City can speak back, in English and French, to a street with no internet.
> Porchlight. Neighbours first, and the City right behind.

## Quality bar

- The cursor must glide, never teleport. Every click lands on the real element.
- Zooms must feel intentional: one subject at a time, never zooming while scrolling.
- No frame may show an error, a loading state, or a dev overlay. If something goes wrong, the director stops, says what happened, and lets Gautam retry that shot only. Keep each shot's frames in its own folder so a single shot can be re-recorded.
- Captions never cover the thing being zoomed onto.

## Report back

When done, tell Gautam: the browser path used and its measured frame rate, the final duration, any shot you had to compromise on, and the exact paths of the outputs.
