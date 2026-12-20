#!/usr/bin/env python3
"""서초구 답사 데이터 정합성·중복좌표·블랙리스트·표시개수 통합 검증 스크립트."""

from __future__ import annotations

import json
import re
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PLACES_PATH = ROOT / "data" / "seocho" / "places_raw.json"
STORIES_PATH = ROOT / "data" / "seocho" / "stories.json"
COURSES_PATH = ROOT / "data" / "seocho" / "courses.json"
INDEX_PATH = ROOT / "index.html"
APP_PATH = ROOT / "app.js"

BLACKLIST_PATTERN = re.compile(
    r"(다이소|이니스프리|안경|혼수상가|현대요트|다이브라이프|스파레이|글램핑|한생연|관광안내센터|해치카|골든블루마리나|하이디하우스|튜브스터|플로팅아일랜드|"
    r"SCC홀|길상도예|모차르트\s*콘서트홀|서울아트나우\s*갤러리|샘터화랑|영산양재홀|이스탄불문화원|분재박물관|반포종합운동장|방배배수지체육공원|한전갤러리|양재천\s*근린공원)"
)


def main() -> int:
    places_payload = json.loads(PLACES_PATH.read_text(encoding="utf-8"))
    stories_payload = json.loads(STORIES_PATH.read_text(encoding="utf-8"))
    courses_payload = json.loads(COURSES_PATH.read_text(encoding="utf-8"))

    places = places_payload["places"]
    stories = stories_payload["stories"]
    courses = courses_payload["courses"]

    place_ids = {p["stopId"] for p in places}

    # 1) stopId 누락 점검
    missing_story_ids = [s["stopId"] for s in stories if s["stopId"] not in place_ids]
    missing_course_ids = [
        f"{c['courseId']}:{st['stopId']}"
        for c in courses
        for st in c.get("stops", [])
        if st["stopId"] not in place_ids
    ]

    # 2) 중복 좌표 점검 (소수점 4자리 기준 동일 좌표)
    coord_map: dict[tuple[float, float], list[str]] = defaultdict(list)
    for p in places:
        key = (round(float(p["lat"]), 4), round(float(p["lng"]), 4))
        coord_map[key].append(f"{p['stopId']}({p['title']})")
    dup_coords = {k: v for k, v in coord_map.items() if len(v) > 1}

    ALLOWED_STOP_IDS = {"tourapi-4061724"}

    # 3) 블랙리스트 상업시설 잔존 점검
    blacklist_hits = [
        f"{p['stopId']}({p['title']})"
        for p in places
        if p["stopId"] not in ALLOWED_STOP_IDS and BLACKLIST_PATTERN.search(p["title"])
    ]

    # 4) (샘플) 문구 및 totalCount / zoneSummary / HTML 하드코딩 불일치 점검
    sample_hits = [
        p["stopId"]
        for p in places
        if "(샘플)" in str(p.get("source", "")) or "(샘플)" in str(p.get("summary", ""))
    ]
    for src in places_payload.get("sources", []):
        if "(샘플)" in str(src):
            sample_hits.append(f"top-level-source:{src}")
    zone_sum = sum(places_payload.get("zoneSummary", {}).values())
    dong_sum = sum(places_payload.get("dongSummary", {}).values())
    total_count_mismatch = (
        0
        if (
            places_payload.get("totalCount") == len(places)
            and zone_sum == len(places)
            and dong_sum == len(places)
        )
        else 1
    )
    index_text = INDEX_PATH.read_text(encoding="utf-8")
    app_text = APP_PATH.read_text(encoding="utf-8")
    hardcoded_mismatch = 0
    if re.search(r"(84곳|81곳|56곳)", index_text):
        hardcoded_mismatch += 1
    if "photoCount" not in app_text or "state.places.length" not in app_text:
        hardcoded_mismatch += 1

    photo_count = sum(1 for p in places if str(p.get("imageUrl", "")).strip())
    story_ids = {s["stopId"] for s in stories}
    no_story = [p for p in places if p["stopId"] not in story_ids]

    print("=== 서초구 데이터 정합성 검증 결과 ===")
    print(f"총 장소 수: {len(places)}곳 (실사진: {photo_count}곳, 상세 해설: {len(stories)}곳, 미해설: {len(no_story)}곳)")
    print(f"1) courses/stories 중 places_raw에 없는 stopId: {len(missing_story_ids) + len(missing_course_ids)}건 (stories={len(missing_story_ids)}, courses={len(missing_course_ids)})")
    print(f"2) 중복 좌표(동일 lat, lng): {len(dup_coords)}건")
    print(f"3) 블랙리스트 상업시설 잔존: {len(blacklist_hits)}건")
    print(f"4) 표시 개수/사진 수 불일치 및 (샘플) 잔존: {total_count_mismatch + hardcoded_mismatch + len(sample_hits)}건")

    if missing_story_ids or missing_course_ids or dup_coords or blacklist_hits or total_count_mismatch or hardcoded_mismatch or sample_hits:
        print("DETAIL_FAIL:", {
            "missing_story_ids": missing_story_ids,
            "missing_course_ids": missing_course_ids,
            "dup_coords": dup_coords,
            "blacklist_hits": blacklist_hits,
            "sample_hits": sample_hits,
            "total_count_mismatch": total_count_mismatch,
            "hardcoded_mismatch": hardcoded_mismatch,
        })
        return 1

    print("ALL_CHECKS_ZERO_ERRORS_OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
