"""Edits a recorded tutorial into a finished MP4 with MoviePy and FFmpeg.

    python render.py build  manifest.json   # cut, cards, transitions, narration -> edit.mp4 + narration.wav + thumbnails
    python render.py finish manifest.json   # burn the captions, encode the final MP4 (faststart)

The manifest is written by studio/recorder.ts. Every picture in the video is a
frame the browser produced while the steps ran (CDP screencast), apart from
the title and summary cards, which are drawn here from the plan and the
verification result.
"""
import json
import os
import subprocess
import sys

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

FONT_CANDIDATES = {
    "bold": [
        "/usr/share/fonts/truetype/inter/Inter-Bold.ttf",
        "/usr/share/fonts/opentype/inter/Inter-Bold.otf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    ],
    "regular": [
        "/usr/share/fonts/truetype/inter/Inter-Regular.ttf",
        "/usr/share/fonts/opentype/inter/Inter-Regular.otf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ],
}
ACCENT = (124, 92, 255)
INK = (14, 11, 31)


def font(kind: str, size: int):
    for p in FONT_CANDIDATES[kind]:
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()


def wrap(draw, text, fnt, width):
    words, lines, cur = text.split(), [], ""
    for w in words:
        t = (cur + " " + w).strip()
        if draw.textlength(t, font=fnt) <= width:
            cur = t
        else:
            if cur:
                lines.append(cur)
            cur = w
    if cur:
        lines.append(cur)
    return lines


def backdrop(w, h, base_frame=None):
    if base_frame is not None:
        img = Image.open(base_frame).convert("RGB").resize((w, h))
        img = img.filter(ImageFilter.GaussianBlur(18))
        dark = Image.new("RGB", (w, h), INK)
        img = Image.blend(img, dark, 0.78)
    else:
        img = Image.new("RGB", (w, h), INK)
    glow = Image.new("RGB", (w, h), (0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse((int(w * 0.55), int(-h * 0.35), int(w * 1.25), int(h * 0.55)), fill=ACCENT)
    gd.ellipse((int(-w * 0.2), int(h * 0.6), int(w * 0.35), int(h * 1.3)), fill=(40, 120, 255))
    glow = glow.filter(ImageFilter.GaussianBlur(min(w, h) // 5))
    return Image.blend(img, glow, 0.32)


def chip(draw, xy, text, fnt):
    x, y = xy
    tw = draw.textlength(text, font=fnt)
    draw.rounded_rectangle((x, y, x + tw + 28, y + fnt.size + 16), radius=(fnt.size + 16) // 2, fill=ACCENT)
    draw.text((x + 14, y + 7), text, font=fnt, fill=(255, 255, 255))


def intro_card(m, path):
    w, h = m["width"], m["height"]
    s = h / 720
    img = backdrop(w, h, m.get("introFrame"))
    d = ImageDraw.Draw(img)
    pad = int(80 * s)
    chip(d, (pad, int(150 * s)), "PORTOL TUTORIAL", font("bold", int(18 * s)))
    tf = font("bold", int(58 * s))
    y = int(215 * s)
    for line in wrap(d, m["title"], tf, w - pad * 2)[:3]:
        d.text((pad, y), line, font=tf, fill=(255, 255, 255))
        y += int(70 * s)
    if m.get("summary"):
        sf_ = font("regular", int(26 * s))
        y += int(14 * s)
        for line in wrap(d, m["summary"], sf_, w - pad * 2)[:3]:
            d.text((pad, y), line, font=sf_, fill=(214, 208, 240))
            y += int(36 * s)
    d.text((pad, h - int(70 * s)), "Recorded live on portol.me", font=font("regular", int(20 * s)), fill=(170, 160, 210))
    img.save(path)


def outro_card(m, path):
    w, h = m["width"], m["height"]
    s = h / 720
    img = backdrop(w, h, m.get("outroFrame"))
    d = ImageDraw.Draw(img)
    pad = int(80 * s)
    ok = m.get("verified", False)
    chip(d, (pad, int(110 * s)), "VERIFIED AFTER RELOAD" if ok else "SUMMARY", font("bold", int(18 * s)))
    d.text((pad, int(170 * s)), m["title"], font=font("bold", int(44 * s)), fill=(255, 255, 255))
    y = int(250 * s)
    lf = font("regular", int(26 * s))
    for item in m.get("outroLines", [])[:7]:
        mark = "✓" if item.get("ok") else "✗"
        color = (120, 230, 160) if item.get("ok") else (255, 140, 140)
        d.text((pad, y), mark, font=font("bold", int(26 * s)), fill=color)
        for i, line in enumerate(wrap(d, item["text"], lf, w - pad * 2 - int(44 * s))[:2]):
            d.text((pad + int(44 * s), y + i * int(34 * s)), line, font=lf, fill=(236, 232, 250))
        y += int(34 * s) * min(2, len(wrap(d, item["text"], lf, w - pad * 2 - int(44 * s)))) + int(14 * s)
    d.text((pad, h - int(70 * s)), "portol.me", font=font("bold", int(22 * s)), fill=(190, 180, 240))
    img.save(path)


def thumbnail(m, frame, out_big, out_small):
    w, h = 1280, 720
    img = Image.open(frame).convert("RGB")
    # Fill 16:9 from the frame (a phone capture is centred on a blurred copy).
    if abs(img.width / img.height - w / h) > 0.05:
        bg = img.resize((w, h)).filter(ImageFilter.GaussianBlur(24))
        fg = img.copy()
        fg.thumbnail((w, h))
        bg.paste(fg, ((w - fg.width) // 2, (h - fg.height) // 2))
        img = bg
    else:
        img = img.resize((w, h))
    shade = Image.new("L", (w, h), 0)
    sd = ImageDraw.Draw(shade)
    for x in range(w):
        sd.line([(x, 0), (x, h)], fill=int(245 * max(0.0, 1 - x / (w * 0.9)) ** 0.55))
    img = Image.composite(Image.new("RGB", (w, h), INK), img, shade)
    d = ImageDraw.Draw(img)
    chip(d, (60, 70), "PORTOL TUTORIAL", font("bold", 22))
    tf = font("bold", 64)
    y = 140
    for line in wrap(d, m["title"], tf, 700)[:4]:
        d.text((60, y), line, font=tf, fill=(255, 255, 255), stroke_width=2, stroke_fill=INK)
        y += 76
    d.rounded_rectangle((60, h - 110, 300, h - 56), radius=27, fill=(255, 255, 255))
    d.text((84, h - 99), "▶  Watch", font=font("bold", 26), fill=INK)
    img.save(out_big, quality=88)
    small = img.resize((480, 270), Image.LANCZOS)
    small.save(out_small, quality=78)


def frame_clip(frames, start, end, w, h):
    from moviepy import ImageSequenceClip

    times = [f["t"] for f in frames]
    # The picture on screen at `start` is the last frame delivered before it.
    i0 = 0
    for i, t in enumerate(times):
        if t <= start:
            i0 = i
        else:
            break
    paths, durs = [], []
    i = i0
    while i < len(frames) and frames[i]["t"] < end:
        t0 = max(frames[i]["t"], start)
        t1 = min(frames[i + 1]["t"], end) if i + 1 < len(frames) else end
        if t1 > t0:
            paths.append(frames[i]["path"])
            durs.append((t1 - t0) / 1000.0)
        i += 1
    if not paths:
        paths, durs = [frames[i0]["path"]], [(end - start) / 1000.0]
    clip = ImageSequenceClip(paths, durations=durs)
    if clip.w != w or clip.h != h:
        clip = clip.resized((w, h))
    return clip


def build(m):
    from moviepy import AudioFileClip, CompositeAudioClip, CompositeVideoClip, ImageClip, vfx

    w, h, work = m["width"], m["height"], m["work"]
    frames = m["frames"]
    intro_png, outro_png = os.path.join(work, "intro.png"), os.path.join(work, "outro.png")
    intro_card(m, intro_png)
    outro_card(m, outro_png)
    layers, audio = [], []
    for item in m["edl"]["items"]:
        start = item["outStart"] / 1000.0
        dur = item["duration"] / 1000.0
        if item["kind"] == "card":
            clip = ImageClip(intro_png if item["card"] == "intro" else outro_png).with_duration(dur)
            wav = m["narration"].get(item["card"])
        else:
            clip = frame_clip(frames, item["srcStart"], item["srcEnd"], w, h)
            wav = m["narration"].get(str(item["index"]))
        if item["fadeIn"]:
            clip = clip.with_effects([vfx.CrossFadeIn(item["fadeIn"] / 1000.0)])
        layers.append(clip.with_start(start))
        if wav and item.get("audioAt") is not None and os.path.exists(wav):
            audio.append(AudioFileClip(wav).with_start(item["audioAt"] / 1000.0))
    total = m["edl"]["totalMs"] / 1000.0
    video = CompositeVideoClip(layers, size=(w, h), bg_color=INK).with_duration(total)
    track = CompositeAudioClip(audio).with_duration(total)
    track.write_audiofile(m["out"]["narration"], fps=24000, nbytes=2, codec="pcm_s16le", logger=None)
    video = video.with_audio(track)
    video.write_videofile(
        m["out"]["edit"], fps=30, codec="libx264", preset="veryfast", audio_codec="aac", audio_bitrate="128k",
        threads=os.cpu_count() or 2, ffmpeg_params=["-crf", "18", "-pix_fmt", "yuv420p"], logger=None,
    )
    thumbnail(m, m.get("thumbFrame") or frames[len(frames) // 2]["path"], m["out"]["thumb"], m["out"]["thumbSmall"])
    print(json.dumps({"ok": True, "seconds": round(total, 2)}))


def finish(m):
    out = m["out"]
    srt = out["srt"]
    style = (
        "FontName=Inter,FontSize=%d,PrimaryColour=&H00FFFFFF,OutlineColour=&H99140F28,BackColour=&H99140F28,"
        "BorderStyle=3,Outline=6,Shadow=0,MarginV=%d,Bold=1" % (17 if m["height"] <= 720 else 22, 26)
    )
    vf = f"subtitles='{srt}':force_style='{style}'" if os.path.exists(srt) and os.path.getsize(srt) > 0 else "null"
    for crf in (24, 28, 32):
        cmd = [
            "ffmpeg", "-y", "-loglevel", "error", "-i", out["edit"], "-vf", vf,
            "-c:v", "libx264", "-preset", "medium", "-crf", str(crf), "-pix_fmt", "yuv420p", "-r", "30",
            "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", out["final"],
        ]
        subprocess.run(cmd, check=True)
        size = os.path.getsize(out["final"])
        # The artifact keeps the file in its own asset store (20 MiB cap).
        if size <= 18 * 1024 * 1024:
            break
    print(json.dumps({"ok": True, "bytes": os.path.getsize(out["final"]), "crf": crf}))


if __name__ == "__main__":
    mode, path = sys.argv[1], sys.argv[2]
    with open(path) as f:
        manifest = json.load(f)
    if mode == "build":
        build(manifest)
    elif mode == "finish":
        finish(manifest)
    else:
        raise SystemExit(f"unknown mode {mode}")
