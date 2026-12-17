#!/usr/bin/env python3
"""Convert `rclone lsjson -R` output JSON to gdu-compatible JSON (`gdu -f`)."""

import argparse
import json
import time
from datetime import datetime, timezone
from pathlib import Path


def parse_mtime_unix(modtime_str: str, default_ts: int) -> int:
    if not modtime_str:
        return default_ts
    try:
        dt = datetime.fromisoformat(modtime_str.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp())
    except ValueError:
        return default_ts


def convert_rclone_to_gdu(
    input_path: Path,
    output_path: Path,
    root_name: str = "gdrive",
) -> None:
    with input_path.open("r", encoding="utf-8") as f:
        items = json.load(f)

    now_ts = int(time.time())
    ino_counter = 1

    def next_ino() -> int:
        nonlocal ino_counter
        val = ino_counter
        ino_counter += 1
        return val

    root_meta: dict[str, object] = {
        "name": root_name,
        "asize": 0,
        "dsize": 0,
        "mtime": now_ts,
        "ino": next_ino(),
    }
    root_dir_arr: list[object] = [root_meta]
    # Map relative dir path -> dir_array ([dir_meta, child1, child2, ...])
    dir_arrays: dict[str, list[object]] = {"": root_dir_arr}

    def ensure_dir(rel_dir: str) -> list[object]:
        arr = dir_arrays.get(rel_dir)
        if arr is not None:
            return arr

        idx = rel_dir.rfind("/")
        parent_path = rel_dir[:idx] if idx != -1 else ""
        name = rel_dir[idx + 1 :] if idx != -1 else rel_dir
        parent_arr = ensure_dir(parent_path)

        meta: dict[str, object] = {
            "name": name,
            "asize": 0,
            "dsize": 0,
            "mtime": now_ts,
            "ino": next_ino(),
        }
        arr = [meta]
        parent_arr.append(arr)
        dir_arrays[rel_dir] = arr
        return arr

    for item in items:
        raw_path = item.get("Path", "").strip("/")
        if not raw_path:
            continue

        is_dir = bool(item.get("IsDir", False))
        mtime = parse_mtime_unix(item.get("ModTime", ""), now_ts)

        if is_dir:
            arr = ensure_dir(raw_path)
            arr[0]["mtime"] = mtime  # type: ignore[index]
        else:
            idx = raw_path.rfind("/")
            parent_path = raw_path[:idx] if idx != -1 else ""
            name = raw_path[idx + 1 :] if idx != -1 else raw_path
            parent_arr = ensure_dir(parent_path)

            size = int(item.get("Size", 0) or 0)
            if size < 0:
                size = 0

            file_node = {
                "name": name,
                "asize": size,
                "dsize": size,
                "mtime": mtime,
                "ino": next_ino(),
            }
            parent_arr.append(file_node)

    # Bottom-up size aggregation (deepest directories first)
    for rel_dir in sorted(dir_arrays.keys(), key=lambda d: d.count("/"), reverse=True):
        arr = dir_arrays[rel_dir]
        total = 0
        for child in arr[1:]:
            if isinstance(child, list):
                total += child[0]["asize"]  # type: ignore[index]
            else:
                total += child["asize"]  # type: ignore[index]
        arr[0]["asize"] = total  # type: ignore[index]
        arr[0]["dsize"] = total  # type: ignore[index]

    gdu_data = [
        1,
        2,
        {"progname": "gdu", "progver": "5.25.0", "timestamp": now_ts},
        root_dir_arr,
    ]

    with output_path.open("w", encoding="utf-8") as f:
        json.dump(gdu_data, f, ensure_ascii=False, separators=(",", ":"))


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Convert rclone lsjson -R output to gdu JSON format (`gdu -f`)."
    )
    parser.add_argument("input", type=Path, help="Path to rclone lsjson JSON file")
    parser.add_argument(
        "-o",
        "--output",
        type=Path,
        default=None,
        help="Output JSON path (default: <input>.gdu.json)",
    )
    parser.add_argument(
        "-r",
        "--root",
        default="gdrive",
        help="Root directory name in gdu (default: gdrive)",
    )
    args = parser.parse_args()

    output_path = args.output or args.input.with_suffix(".gdu.json")
    convert_rclone_to_gdu(args.input, output_path, args.root)
    print(f"Generated: {output_path}")


if __name__ == "__main__":
    main()
