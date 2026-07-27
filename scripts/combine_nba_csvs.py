"""Combine the project's distinct NBA CSV datasets into one source-labeled CSV."""

from __future__ import annotations

import csv
import hashlib
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "public" / "combined_nba_data.csv"
SOURCES = [
    ROOT / "public" / "current_nba_players.csv",
    ROOT / "public" / "archive" / "current_nba_players.csv",
    ROOT / "public" / "archive" / "nba_player_stats_2026.csv",
    ROOT / "public" / "archive" / "machine_learning.csv",
]


def file_hash(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def unique_headers(headers: list[str]) -> list[str]:
    """Make blank or repeated CSV headers unique without losing any fields."""
    seen: dict[str, int] = {}
    result: list[str] = []
    for index, header in enumerate(headers, start=1):
        base = header.strip() or f"unnamed_{index}"
        seen[base] = seen.get(base, 0) + 1
        result.append(base if seen[base] == 1 else f"{base}_{seen[base]}")
    return result


def main() -> None:
    distinct_sources: list[Path] = []
    seen_hashes: set[str] = set()
    for source in SOURCES:
        digest = file_hash(source)
        if digest not in seen_hashes:
            distinct_sources.append(source)
            seen_hashes.add(digest)

    datasets: list[tuple[Path, list[str]]] = []
    all_fields = ["source_file"]
    for source in distinct_sources:
        with source.open("r", encoding="utf-8-sig", newline="") as handle:
            headers = unique_headers(next(csv.reader(handle)))
        datasets.append((source, headers))
        for header in headers:
            if header not in all_fields:
                all_fields.append(header)

    rows_written = 0
    with OUTPUT.open("w", encoding="utf-8", newline="") as out_handle:
        writer = csv.DictWriter(out_handle, fieldnames=all_fields, extrasaction="ignore")
        writer.writeheader()
        for source, headers in datasets:
            with source.open("r", encoding="utf-8-sig", newline="") as in_handle:
                reader = csv.reader(in_handle)
                next(reader)
                for values in reader:
                    row = dict(zip(headers, values))
                    row["source_file"] = source.relative_to(ROOT).as_posix()
                    writer.writerow(row)
                    rows_written += 1

    print(f"Wrote {rows_written} rows from {len(distinct_sources)} distinct files to {OUTPUT}")


if __name__ == "__main__":
    main()
