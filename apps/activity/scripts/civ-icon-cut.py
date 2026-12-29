"""Cuts icons out of Civ VI DDS atlases and writes them as webp. Usage: civ-icon-cut.py jobs.json"""

import json
import struct
import sys

from PIL import Image


def load_atlas(path):
    with open(path, "rb") as file:
        header = file.read(128)
        height, width = struct.unpack("<II", header[12:20])
        bits = struct.unpack("<I", header[88:92])[0]
        red_mask = struct.unpack("<I", header[92:96])[0]
        if (
            header[84:88] == b"\x00\x00\x00\x00"
            and bits == 32
            and red_mask in (0xFF, 0xFF0000)
        ):
            mode = "RGBA" if red_mask == 0xFF else "BGRA"
            return Image.frombytes(
                "RGBA", (width, height), file.read(width * height * 4), "raw", mode
            )
    return Image.open(path).convert("RGBA")


with open(sys.argv[1], encoding="utf-8") as jobs_file:
    jobs = json.load(jobs_file)
atlases = {}
results = []


def cut(job, candidate):
    atlas = atlases.get(candidate["src"])
    if atlas is None:
        atlas = load_atlas(candidate["src"])
        atlases[candidate["src"]] = atlas
    width, height = atlas.size
    if candidate.get("whole"):
        side = min(width, height)
        left, top = (width - side) // 2, (height - side) // 2
        cell = atlas.crop((left, top, left + side, top + side))
    else:
        cw = width // candidate["perRow"]
        if cw > height or width == candidate["size"]:
            cw = candidate["size"]
        x = (candidate["index"] % candidate["perRow"]) * cw
        y = (candidate["index"] // candidate["perRow"]) * cw
        if y + cw > height:
            raise ValueError(
                f"index {candidate['index']} outside atlas {width}x{height}"
            )
        cell = atlas.crop((x, y, x + cw, y + cw))
    if cell.getchannel("A").getextrema()[1] == 0:
        raise ValueError("cell is fully transparent")
    return cell


for job in jobs:
    error = None
    cell = None
    for candidate in job["candidates"]:
        try:
            cell = cut(job, candidate)
            break
        except (OSError, ValueError) as exc:
            error = str(exc)
    if cell is None:
        results.append({"name": job["name"], "ok": False, "error": error})
        continue
    peak = cell.getchannel("A").getextrema()[1]
    if peak < 200:
        cell.putalpha(
            cell.getchannel("A").point(
                lambda value, peak=peak: min(255, round(value * 255 / peak))
            )
        )
    target = min(job["size"], max(cell.size))
    if cell.size != (target, target):
        cell = cell.resize((target, target), Image.LANCZOS)
    cell.save(job["out"], "WEBP", quality=90, method=4, alpha_quality=100)
    results.append({"name": job["name"], "ok": True, "size": target})

json.dump(results, sys.stdout)
