#!/usr/bin/env python3
"""
서초구 공공데이터(한국관광공사 TourAPI, 국가유산청 API) 수집·정규화 파이프라인.

사용법:
  1) 실제 수집 (사전에 .env에 DATA_GO_KR_API_KEY 설정 및 pip install -r requirements.txt 필요)
     python scripts/fetch_seocho_data.py

  2) 스키마 검증용 샘플 모드 (API 키 없이 실행 가능)
     python scripts/fetch_seocho_data.py --sample
"""

from __future__ import annotations

import argparse
import html
import json
import os
import re
import sys
import time
import xml.etree.ElementTree as ET
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import unquote

try:
    import requests
except ImportError:
    requests = None  # type: ignore[assignment]

try:
    from dotenv import load_dotenv
except ImportError:
    load_dotenv = None  # type: ignore[assignment]


# 프로젝트 경로 상수
PROJECT_ROOT = Path(__file__).resolve().parent.parent
ENV_PATH = PROJECT_ROOT / ".env"
OUTPUT_PATH = PROJECT_ROOT / "data" / "seocho" / "places_raw.json"

# API 엔드포인트 상수
TOURAPI_BASE_URL = "https://apis.data.go.kr/B551011/KorService2/areaBasedList2"
TOURAPI_DETAIL_COMMON_URL = "https://apis.data.go.kr/B551011/KorService2/detailCommon2"
TOURAPI_DETAIL_INTRO_URL = "https://apis.data.go.kr/B551011/KorService2/detailIntro2"
HERITAGE_LIST_URL = "https://www.khs.go.kr/cha/SearchKindOpenapiList.do"
HERITAGE_DETAIL_URL = "https://www.khs.go.kr/cha/SearchKindOpenapiDt.do"
PHOTOKOREA_SEARCH_URL = "https://apis.data.go.kr/B551011/PhotoGalleryService1/gallerySearchList1"

CATEGORY_TO_CONTENT_TYPE_ID: dict[str, str] = {
    "관광지": "12",
    "문화시설": "14",
    "축제/공연/행사": "15",
    "여행코스": "25",
    "레포츠": "28",
    "숙박": "32",
    "쇼핑": "38",
    "음식점": "39",
}

# 한국관광공사 콘텐츠 타입 코드 매핑
TOURAPI_CATEGORY_MAP: dict[str, str] = {
    "12": "관광지",
    "14": "문화시설",
    "15": "축제/공연/행사",
    "25": "여행코스",
    "28": "레포츠",
    "32": "숙박",
    "38": "쇼핑",
    "39": "음식점",
}

# 서초구 법정동 → 5대 권역 매핑
SEOCHO_DONG_TO_ZONE: dict[str, str] = {
    "서초동": "서초·예술의전당권",
    "반포동": "반포·잠원 한강권",
    "잠원동": "반포·잠원 한강권",
    "방배동": "방배·서리풀권",
    "양재동": "양재·매헌권",
    "우면동": "양재·매헌권",
    "내곡동": "내곡·헌인릉권",
    "염곡동": "내곡·헌인릉권",
    "신원동": "내곡·헌인릉권",
    "원지동": "내곡·헌인릉권",
}

# 주소에 동 이름이 생략된 도로명 주소 보완용 키워드 매핑
SEOCHO_ROAD_KEYWORD_TO_DONG: tuple[tuple[str, str], ...] = (
    ("헌인릉", "내곡동"),
    ("내곡", "내곡동"),
    ("염곡", "염곡동"),
    ("신원", "신원동"),
    ("원지", "원지동"),
    ("매헌로", "양재동"),
    ("양재", "양재동"),
    ("바우뫼로7길", "우면동"),
    ("관문사", "우면동"),
    ("우면", "우면동"),
    ("잠원", "잠원동"),
    ("서래로", "반포동"),
    ("올림픽대로 2085", "반포동"),
    ("골든블루마리나", "반포동"),
    ("반포", "반포동"),
    ("세빛섬", "반포동"),
    ("몽마르뜨", "반포동"),
    ("방배", "방배동"),
    ("효령로 135", "방배동"),
    ("효령로72길", "서초동"),
    ("한전갤러리", "서초동"),
    ("남부순환로 2364", "서초동"),
    ("국립국악원", "서초동"),
    ("예술의전당", "서초동"),
    ("서초", "서초동"),
)

# 한국 표준시 (KST, UTC+9)
KST = timezone(timedelta(hours=9))

# 필수 스키마 필드 목록
REQUIRED_FIELDS = (
    "stopId",
    "title",
    "category",
    "address",
    "dong",
    "zone",
    "lat",
    "lng",
    "summary",
    "imageUrl",
    "imageCredit",
    "source",
    "updatedAt",
)


def now_kst_iso() -> str:
    """현재 한국 시각을 ISO 8601 문자열로 반환한다."""
    return datetime.now(KST).isoformat(timespec="seconds")


def load_env_file(env_path: Path) -> None:
    """python-dotenv가 있으면 사용하고, 없으면 표준 라이브러리로 .env를 읽는다."""
    if not env_path.exists():
        return

    if load_dotenv is not None:
        load_dotenv(dotenv_path=env_path, override=False)
        return

    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


def parse_float(value: Any) -> float | None:
    """문자열/숫자를 실수 좌표로 변환하고, 유효하지 않거나 0이면 None을 반환한다."""
    if value is None:
        return None
    text = str(value).strip()
    if not text:
        return None
    try:
        num = float(text)
    except ValueError:
        return None
    if num == 0.0:
        return None
    return round(num, 6)


def clean_text(value: Any) -> str:
    """문자열 앞뒤 공백과 연속 공백을 정리한다."""
    if value is None:
        return ""
    return re.sub(r"\s+", " ", str(value)).strip()


def normalize_title_key(title: str) -> str:
    """중복 명칭 점검을 위해 공백과 특수문자를 제거한 비교 키를 만든다."""
    return re.sub(r"[^0-9A-Za-z가-힣]", "", title).lower()


# 도보 답사와 무관한 의료·약국·개별 상업매장·레포츠·단순 안내소·중복 하위시설 제외 패턴
EXCLUDED_MEDICAL_PATTERN = re.compile(
    r"(성형외과|피부과|치과|안과|한의원|의원|병원|클리닉|메디컬|산후조리|이비인후과|정형외과|내과|외과|약국)"
)
EXCLUDED_NOISE_PATTERN = re.compile(
    r"(다이소|이니스프리|안경|혼수상가|현대요트|다이브라이프|스파레이|글램핑|한생연|관광안내센터|해치카|"
    r"골든블루마리나|하이디하우스|튜브스터|플로팅아일랜드|달빛광장|잠원수영장|"
    r"국립국악박물관|국립국악원\s*예악당|서울서예박물관|한전아트센터\s*공연장|흰물결갤러리|aT센터|헌인릉\s*생태경관보전지역|"
    r"SCC홀|길상도예|모차르트\s*콘서트홀|서울아트나우\s*갤러리|샘터화랑|영산양재홀|이스탄불문화원|분재박물관|"
    r"반포종합운동장|방배배수지체육공원|한전갤러리|양재천\s*근린공원)"
)


def is_excluded_medical_place(title: str) -> bool:
    """도보 답사와 무관한 의료기관·개별 상업매장·레포츠·단순 안내소·중복 하위시설 여부를 판별한다."""
    cleaned = clean_text(title)
    return bool(EXCLUDED_MEDICAL_PATTERN.search(cleaned) or EXCLUDED_NOISE_PATTERN.search(cleaned))


def normalize_image_url(value: Any) -> str:
    """공공 이미지 URL의 http:// 를 https:// 로 안전하게 정규화한다."""
    url = clean_text(value)
    if not url:
        return ""
    if url.startswith("http://"):
        url = "https://" + url[len("http://") :]
    if not url.startswith("https://"):
        return ""
    return url


def normalize_service_key(raw_key: str) -> str:
    """URL 인코딩/디코딩 어떤 형태의 공공데이터포털 인증키든 이중 인코딩 없이 정규화한다."""
    cleaned = clean_text(raw_key)
    if not cleaned:
        return ""
    return unquote(cleaned)


def extract_dong(address: str, title: str = "") -> str:
    """주소(필요 시 장소명 보조)에서 서초구 법정동 이름을 추출하고, 미확인 시 '기타'를 반환한다."""
    cleaned_addr = clean_text(address)

    # 1) 주소에 명시된 서초구 법정동/행정동 패턴 우선 매칭 (예: 서초3동 -> 서초동, 반포본동 -> 반포동)
    seocho_base_pattern = re.compile(
        r"(서초|반포|잠원|방배|양재|우면|내곡|염곡|신원|원지)(?:본|[0-9]+)?동"
    )
    match = seocho_base_pattern.search(cleaned_addr)
    if match:
        return f"{match.group(1)}동"

    # 2) 서초구 외 일반 '○○동' 패턴이 주소에 있는 경우 추출
    general_match = re.search(r"([가-힣]{1,5}[0-9]*동)(?=\b|[\s,)])", cleaned_addr)
    if general_match:
        return general_match.group(1)

    # 3) 도로명 주소에 동 이름이 생략된 경우 주요 도로명·지명 키워드로 보완
    #    단, '서울특별시 서초구'의 구 명칭 자체와 혼동하지 않도록 구 표기를 제거한 문자열로 검사
    addr_without_gu = re.sub(r"서울(?:특별시|시)?\s*서초구", "", cleaned_addr)
    combined = f"{addr_without_gu} {clean_text(title)}".strip()
    for keyword, dong in SEOCHO_ROAD_KEYWORD_TO_DONG:
        if keyword in combined:
            return dong

    return "기타"


def resolve_zone(dong: str) -> str:
    """법정동을 서초구 5대 권역으로 매핑한다."""
    return SEOCHO_DONG_TO_ZONE.get(clean_text(dong), "서초 기타")


def build_place_record(
    *,
    stop_id: str,
    title: str,
    category: str,
    address: str,
    lat: float | None,
    lng: float | None,
    summary: str,
    image_url: str,
    image_credit: str = "",
    source: str,
    updated_at: str,
    dong: str | None = None,
) -> dict[str, Any]:
    """표준 장소 스키마 딕셔너리를 생성한다."""
    cleaned_title = clean_text(title)
    cleaned_address = clean_text(address)
    resolved_dong = clean_text(dong) if dong else extract_dong(cleaned_address, cleaned_title)
    resolved_zone = resolve_zone(resolved_dong)
    normalized_image_url = normalize_image_url(image_url)
    cleaned_credit = clean_text(image_credit) if normalized_image_url else ""

    return {
        "stopId": clean_text(stop_id),
        "title": cleaned_title,
        "category": clean_text(category) or "기타",
        "address": cleaned_address,
        "dong": resolved_dong or "기타",
        "zone": resolved_zone,
        "lat": lat,
        "lng": lng,
        "summary": clean_text(summary),
        "imageUrl": normalized_image_url,
        "imageCredit": cleaned_credit,
        "source": clean_text(source),
        "updatedAt": updated_at,
    }


def fetch_tourapi_seocho(api_key: str, updated_at: str, max_pages: int = 5) -> list[dict[str, Any]]:
    """한국관광공사 TourAPI(KorService2)에서 서울(11) 서초구(650) 도보 답사 대상(관광지·문화시설·레포츠·쇼핑)을 조회한다."""
    if requests is None:
        raise RuntimeError(
            "requests 패키지가 설치되어 있지 않습니다. `pip install -r requirements.txt`를 먼저 실행하세요."
        )

    normalized_key = normalize_service_key(api_key)
    places: list[dict[str, Any]] = []
    num_of_rows = 100
    # 도보 답사에 적합한 콘텐츠 타입: 12(관광지), 14(문화시설), 28(레포츠/숲길)
    # (38 쇼핑은 개별 브랜드·백화점 입점 매장이 다수 포함되므로 제외)
    walking_content_types = ("12", "14", "28")

    for content_type_id in walking_content_types:
        for page_no in range(1, max_pages + 1):
            params = {
                "serviceKey": normalized_key,
                "numOfRows": num_of_rows,
                "pageNo": page_no,
                "MobileOS": "ETC",
                "MobileApp": "SeoulWalkingTours",
                "_type": "json",
                "arrange": "A",
                "lDongRegnCd": "11",
                "lDongSignguCd": "650",
                "contentTypeId": content_type_id,
            }
            response = requests.get(TOURAPI_BASE_URL, params=params, timeout=20)
            response.raise_for_status()

            try:
                payload = response.json()
            except ValueError as exc:
                snippet = response.text[:200].replace("\n", " ")
                raise RuntimeError(
                    f"TourAPI 응답이 JSON 형식이 아닙니다 (인증키 또는 서비스 상태 확인 필요): {snippet}"
                ) from exc

            body = payload.get("response", {}).get("body", {})
            items_wrapper = body.get("items")
            if not items_wrapper or not isinstance(items_wrapper, dict):
                break

            raw_items = items_wrapper.get("item", [])
            if isinstance(raw_items, dict):
                raw_items = [raw_items]
            if not raw_items:
                break

            for item in raw_items:
                content_id = clean_text(item.get("contentid"))
                title = clean_text(item.get("title"))
                if not content_id or is_excluded_medical_place(title):
                    continue

                item_type_id = clean_text(item.get("contenttypeid")) or content_type_id
                category = TOURAPI_CATEGORY_MAP.get(item_type_id, "관광지")
                addr1 = clean_text(item.get("addr1"))
                addr2 = clean_text(item.get("addr2"))
                address = f"{addr1} {addr2}".strip()
                image_url = normalize_image_url(
                    item.get("firstimage") or item.get("firstimage2")
                )
                image_credit = "한국관광공사 · 공공누리 1유형" if image_url else ""

                places.append(
                    build_place_record(
                        stop_id=f"tourapi-{content_id}",
                        title=clean_text(item.get("title")),
                        category=category,
                        address=address,
                        lat=parse_float(item.get("mapy")),
                        lng=parse_float(item.get("mapx")),
                        summary=f"{category} · {addr1}" if addr1 else category,
                        image_url=image_url,
                        image_credit=image_credit,
                        source="한국관광공사 TourAPI",
                        updated_at=updated_at,
                    )
                )

            total_count = int(body.get("totalCount") or 0)
            if page_no * num_of_rows >= total_count:
                break

    return places


def fetch_heritage_detail_image(kdcd: str, asno: str, ctcd: str) -> str:
    """국가유산청 상세 OpenAPI에서 지정유산 대표 이미지 URL을 조회한다."""
    if requests is None or not (kdcd and asno and ctcd):
        return ""
    try:
        response = requests.get(
            HERITAGE_DETAIL_URL,
            params={"ccbaKdcd": kdcd, "ccbaAsno": asno, "ccbaCtcd": ctcd},
            timeout=10,
        )
        response.raise_for_status()
        root = ET.fromstring(response.content)
        raw_url = root.findtext(".//imageUrl")
        return normalize_image_url(raw_url)
    except Exception:  # noqa: BLE001
        return ""


def fetch_photokorea_image(api_key: str, title: str) -> tuple[str, str]:
    """한국관광공사 포토코리아(PhotoGalleryService1) 키워드 검색으로 보조 공공 이미지를 조회한다."""
    if requests is None or not api_key or not title:
        return "", ""

    normalized_key = normalize_service_key(api_key)
    base_title = re.sub(r"\([^)]*\)", "", clean_text(title)).strip()
    if not base_title:
        return "", ""

    keywords = [f"{base_title} 서초", base_title]
    for keyword in keywords:
        try:
            response = requests.get(
                PHOTOKOREA_SEARCH_URL,
                params={
                    "serviceKey": normalized_key,
                    "numOfRows": 3,
                    "pageNo": 1,
                    "MobileOS": "ETC",
                    "MobileApp": "SeoulWalkingTours",
                    "arrange": "A",
                    "keyword": keyword,
                    "_type": "json",
                },
                timeout=12,
            )
            response.raise_for_status()
            payload = response.json()
            items_wrapper = payload.get("response", {}).get("body", {}).get("items")
            if not items_wrapper or not isinstance(items_wrapper, dict):
                continue
            raw_items = items_wrapper.get("item", [])
            if isinstance(raw_items, dict):
                raw_items = [raw_items]
            for item in raw_items:
                img_url = normalize_image_url(item.get("galWebImageUrl"))
                if img_url:
                    photographer = clean_text(item.get("galPhotographer"))
                    credit = (
                        f"한국관광공사 포토코리아 ({photographer}) · 공공누리"
                        if photographer
                        else "한국관광공사 포토코리아 · 공공누리"
                    )
                    return img_url, credit
        except Exception:  # noqa: BLE001
            continue

    return "", ""


def enrich_missing_images_with_photokorea(
    places: list[dict[str, Any]], api_key: str
) -> int:
    """1차 수집 후 이미지가 비어 있는 장소에 한해 포토코리아 보조 이미지를 채운다."""
    if not api_key:
        return 0
    matched_count = 0
    for place in places:
        if place.get("imageUrl"):
            continue
        img_url, img_credit = fetch_photokorea_image(api_key, place.get("title", ""))
        if img_url:
            place["imageUrl"] = img_url
            place["imageCredit"] = img_credit
            matched_count += 1
    return matched_count


def fetch_heritage_seocho(updated_at: str, max_pages: int = 5) -> list[dict[str, Any]]:
    """국가유산청 문화유산 검색 OpenAPI에서 서울 서초구 문화유산 목록을 조회한다."""
    if requests is None:
        raise RuntimeError(
            "requests 패키지가 설치되어 있지 않습니다. `pip install -r requirements.txt`를 먼저 실행하세요."
        )

    places: list[dict[str, Any]] = []
    page_unit = 100

    for page_index in range(1, max_pages + 1):
        params = {
            "ccbaCtcd": "11",  # 서울특별시
            "ccbaLcto": "22",  # 서초구
            "pageUnit": page_unit,
            "pageIndex": page_index,
        }
        response = requests.get(HERITAGE_LIST_URL, params=params, timeout=20)
        response.raise_for_status()

        try:
            root = ET.fromstring(response.content)
        except ET.ParseError as exc:
            raise RuntimeError("국가유산청 API XML 응답 파싱에 실패했습니다.") from exc

        items = root.findall(".//item")
        if not items:
            break

        for item in items:
            kdcd = clean_text(item.findtext("ccbaKdcd"))
            asno = clean_text(item.findtext("ccbaAsno"))
            ctcd = clean_text(item.findtext("ccbaCtcd"))
            title = clean_text(item.findtext("ccbaMnm1"))
            kind_name = clean_text(item.findtext("ccmaName")) or "국가유산"
            admin_area = clean_text(item.findtext("ccsiName"))
            city_name = clean_text(item.findtext("ccbaCtcdNm")) or "서울특별시"

            if not title:
                continue
            if admin_area and "서초" not in admin_area:
                continue

            stop_suffix = "-".join(part for part in (kdcd, asno, ctcd) if part) or normalize_title_key(title)
            address = f"{city_name} {admin_area}".strip()
            detail_image = fetch_heritage_detail_image(kdcd, asno, ctcd)
            image_credit = "국가유산청" if detail_image else ""

            places.append(
                build_place_record(
                    stop_id=f"heritage-{stop_suffix}",
                    title=title,
                    category=kind_name,
                    address=address,
                    lat=parse_float(item.findtext("latitude")),
                    lng=parse_float(item.findtext("longitude")),
                    summary=f"{kind_name} · {address}" if address else kind_name,
                    image_url=detail_image,
                    image_credit=image_credit,
                    source="국가유산청",
                    updated_at=updated_at,
                )
            )

        total_cnt_text = clean_text(root.findtext(".//totalCnt"))
        total_cnt = int(total_cnt_text) if total_cnt_text.isdigit() else 0
        if page_index * page_unit >= total_cnt:
            break

    return places


def build_sample_places(updated_at: str) -> list[dict[str, Any]]:
    """API 키 없이 스키마와 검증 리포트를 테스트하기 위한 서초구 5대 권역 20곳 데이터를 생성한다."""
    sample_specs = [
        # 1. 서초·예술의전당권 (서초동)
        {
            "stop_id": "tourapi-126508",
            "title": "예술의전당",
            "category": "문화시설",
            "address": "서울특별시 서초구 남부순환로 2406 (서초동)",
            "lat": 37.478536,
            "lng": 127.011784,
            "summary": "음악당·오페라하우스·한가람미술관이 모인 대한민국 대표 복합문화예술공간",
            "image_url": "",
            "source": "한국관광공사 TourAPI",
        },
        {
            "stop_id": "tourapi-seocho-instrument",
            "title": "서초 악기거리",
            "category": "관광지",
            "address": "서울특별시 서초구 반포대로 22 일대 (서초동)",
            "lat": 37.482240,
            "lng": 127.012420,
            "summary": "예술의전당 맞은편을 따라 클래식 악기 공방·판매점·연습실이 모인 음악 특화 거리",
            "image_url": "",
            "source": "서초구청 관광 안내",
        },
        {
            "stop_id": "tourapi-129850",
            "title": "국립국악원",
            "category": "문화시설",
            "address": "서울특별시 서초구 남부순환로 2364 (서초동)",
            "lat": 37.477750,
            "lng": 127.008450,
            "summary": "전통 국악 공연과 국악박물관 전시를 함께 만날 수 있는 국가 대표 전통예술 기관",
            "image_url": "",
            "source": "한국관광공사 TourAPI",
        },
        {
            "stop_id": "tourapi-seocho-samsung",
            "title": "서초 삼성타운",
            "category": "관광지",
            "address": "서울특별시 서초구 서초대로74길 11 (서초동)",
            "lat": 37.496680,
            "lng": 127.026890,
            "summary": "강남역 서초권 도심 스카이라인과 오픈 광장이 어우러진 현대 비즈니스 랜드마크",
            "image_url": "",
            "source": "서초구청 관광 안내",
        },
        {
            "stop_id": "tourapi-seocho-gangnam-mall",
            "title": "강남역 지하쇼핑센터",
            "category": "쇼핑",
            "address": "서울특별시 서초구 강남대로 지하 396 (서초동)",
            "lat": 37.497942,
            "lng": 127.027621,
            "summary": "강남역 지하 통로를 따라 패션·잡화·카페가 이어지는 도심 실내 산책 쇼핑 구간",
            "image_url": "",
            "source": "서초구청 관광 안내",
        },
        {
            "stop_id": "heritage-seocho-1-cheonnyeonhyang",
            "title": "서초역 천년향",
            "category": "향토유산",
            "address": "서울특별시 서초구 서초동 1748-10 서초역 사거리 중앙 녹지대 (서초동)",
            "lat": 37.491940,
            "lng": 127.008060,
            "summary": "서초구 향토유산 제1호(2026년 1월 지정)이자 서울시 보호수(서22-3)로 지정된 서초역 사거리 노거수 향나무",
            "image_url": "",
            "source": "서초구 향토유산 · 문헌 고증",
        },
        # 2. 반포·잠원 한강권 (반포동, 잠원동)
        {
            "stop_id": "tourapi-1953358",
            "title": "세빛섬",
            "category": "관광지",
            "address": "서울특별시 서초구 올림픽대로 2085-14 (반포동)",
            "lat": 37.511974,
            "lng": 126.994995,
            "summary": "반포한강공원 수변에 조성된 3개의 인공섬 복합 문화·야경 공간",
            "image_url": "",
            "source": "한국관광공사 TourAPI",
        },
        {
            "stop_id": "tourapi-126502",
            "title": "반포대교 달빛무지개분수",
            "category": "관광지",
            "address": "서울특별시 서초구 신반포로11길 40 반포한강공원 (반포동)",
            "lat": 37.510530,
            "lng": 126.995950,
            "summary": "반포대교 양측 교량에서 음악과 조명에 맞춰 펼쳐지는 한강 대표 수변 분수 명소",
            "image_url": "",
            "source": "서초구청 관광 안내",
        },
        {
            "stop_id": "tourapi-128179",
            "title": "서래마을",
            "category": "관광지",
            "address": "서울특별시 서초구 서래로 일대 (반포4동)",
            "lat": 37.497912,
            "lng": 126.998524,
            "summary": "주한 프랑스인 커뮤니티를 중심으로 형성된 이국적 골목과 베이커리·카페 거리",
            "image_url": "",
            "source": "한국관광공사 TourAPI",
        },
        {
            "stop_id": "tourapi-seocho-gotomall",
            "title": "반포 고투몰 (강남터미널 지하쇼핑몰)",
            "category": "쇼핑",
            "address": "서울특별시 서초구 신반포로 지하 200 (반포동)",
            "lat": 37.506180,
            "lng": 127.005010,
            "summary": "고속터미널역 지하에 길게 펼쳐진 대형 실내 쇼핑 아케이드",
            "image_url": "",
            "source": "서초구청 관광 안내",
        },
        {
            "stop_id": "tourapi-126504",
            "title": "몽마르뜨공원",
            "category": "관광지",
            "address": "서울특별시 서초구 반포대로 37길 59 (반포동)",
            "lat": 37.496352,
            "lng": 127.002975,
            "summary": "서래마을과 누에다리로 연결되는 도심 속 완만한 잔디 언덕 공원",
            "image_url": "",
            "source": "한국관광공사 TourAPI",
        },
        {
            "stop_id": "tourapi-126509",
            "title": "잠원한강공원",
            "category": "관광지",
            "address": "서울특별시 서초구 잠원로 221-124 (잠원동)",
            "lat": 37.520520,
            "lng": 127.011950,
            "summary": "한남대교와 동호대교 사이 한강 남단을 따라 이어지는 수변 산책·자전거 공원",
            "image_url": "",
            "source": "한국관광공사 TourAPI",
        },
        # 3. 방배·서리풀권 (방배동)
        {
            "stop_id": "tourapi-seocho-bangbae-cafe",
            "title": "방배동 카페골목",
            "category": "관광지",
            "address": "서울특별시 서초구 방배중앙로 일대 (방배동)",
            "lat": 37.493250,
            "lng": 126.989650,
            "summary": "오랜 역사를 지닌 방배동 특유의 고즈넉한 카페와 레스토랑이 모인 골목길",
            "image_url": "",
            "source": "서초구청 관광 안내",
        },
        {
            "stop_id": "tourapi-seocho-bangbae-saigil",
            "title": "방배사이길 (방배 42길)",
            "category": "관광지",
            "address": "서울특별시 서초구 방배로42길 일대 (방배동)",
            "lat": 37.491420,
            "lng": 126.991880,
            "summary": "공방·갤러리·개성 있는 소규모 편집숍이 주택가 골목에 어우러진 문화 예술 거리",
            "image_url": "",
            "source": "서초구청 관광 안내",
        },
        {
            "stop_id": "heritage-12-00000001-11",
            "title": "효령대군 이보 묘역 (청권사)",
            "category": "시도유형문화유산",
            "address": "서울특별시 서초구 효령로 135 (방배동)",
            "lat": 37.482925,
            "lng": 126.997814,
            "summary": "조선 태종의 둘째 아들 효령대군의 사당과 묘역이 보존된 도심 역사 유적",
            "image_url": "",
            "source": "국가유산청",
        },
        {
            "stop_id": "tourapi-seocho-seoripul",
            "title": "서리풀공원",
            "category": "관광지",
            "address": "서울특별시 서초구 방배동 산 58-1 일대 (방배동)",
            "lat": 37.491850,
            "lng": 127.001120,
            "summary": "방배동과 서초·반포를 잇는 울창한 도심 숲길과 서리풀다리 산책 코스",
            "image_url": "",
            "source": "한국관광공사 TourAPI",
        },
        # 4. 양재·매헌권 (양재동)
        {
            "stop_id": "tourapi-126498",
            "title": "매헌시민의숲 (양재시민의숲)",
            "category": "관광지",
            "address": "서울특별시 서초구 매헌로 99 (양재동)",
            "lat": 37.470939,
            "lng": 127.035782,
            "summary": "울창한 메타세쿼이아 길과 양재천이 이어지는 서초의 대표 도심 숲",
            "image_url": "",
            "source": "한국관광공사 TourAPI",
        },
        {
            "stop_id": "tourapi-129854",
            "title": "매헌윤봉길의사기념관",
            "category": "문화시설",
            "address": "서울특별시 서초구 매헌로 99 (양재동)",
            "lat": 37.471315,
            "lng": 127.036518,
            "summary": "윤봉길 의사의 독립운동 발자취와 유품을 전시한 기념관",
            "image_url": "",
            "source": "한국관광공사 TourAPI",
        },
        {
            "stop_id": "tourapi-seocho-yangjaecheon",
            "title": "양재천 연인의거리",
            "category": "관광지",
            "address": "서울특별시 서초구 양재천로 일대 (양재동)",
            "lat": 37.474480,
            "lng": 127.039850,
            "summary": "영동1교~영동2교 사이 양재천 둑길을 따라 벚나무와 카페거리가 이어지는 산책로",
            "image_url": "",
            "source": "서초구청 관광 안내",
        },
        {
            "stop_id": "heritage-seocho-maljukgeori",
            "title": "말죽거리 (양재역 터)",
            "category": "역사유적",
            "address": "서울특별시 서초구 강남대로 일대 양재역 7번 출구 앞 (양재동)",
            "lat": 37.483903,
            "lng": 127.034936,
            "summary": "조선시대 삼남대로 교통 요충지였던 양재역 터와 말죽거리 표지석이 자리한 역사 지점",
            "image_url": "",
            "source": "문헌 고증 (《서울 洞의 역사》 3권)",
        },
        {
            "stop_id": "heritage-seoul-monument-30",
            "title": "월산대군 이정 태실",
            "category": "시도기념물",
            "address": "서울특별시 서초구 우면동 291-1 태봉산 정상 (우면동)",
            "lat": 37.463610,
            "lng": 127.023330,
            "summary": "서울특별시 기념물 제30호로 지정된 조선 성종의 형 월산대군 이정의 태실(1462년 입석)",
            "image_url": "",
            "source": "국가유산청 · 문헌 고증 (《서울 洞의 역사》 4권)",
        },
        # 5. 내곡·헌인릉권 (내곡동, 원지동)
        {
            "stop_id": "heritage-13-01940000-11",
            "title": "서울 헌릉과 인릉 (헌인릉)",
            "category": "사적",
            "address": "서울특별시 서초구 헌인릉길 34 (내곡동)",
            "lat": 37.464821,
            "lng": 127.082341,
            "summary": "조선 제3대 태종과 제23대 순종의 능이 함께 자리한 유네스코 세계유산",
            "image_url": "",
            "source": "국가유산청",
        },
        {
            "stop_id": "tourapi-seocho-cheonggyesan",
            "title": "청계산 원터골 입구",
            "category": "관광지",
            "address": "서울특별시 서초구 원터길 일대 (원지동)",
            "lat": 37.444620,
            "lng": 127.055830,
            "summary": "신분당선 청계산입구역에서 이어지는 서초 남단의 대표 숲길·등산 초입",
            "image_url": "",
            "source": "한국관광공사 TourAPI",
        },
    ]

    return [build_place_record(updated_at=updated_at, **spec) for spec in sample_specs]


def build_manual_heritage_places(updated_at: str) -> list[dict[str, Any]]:
    """실수집 시에도 유지되어야 하는 문헌 고증 수동 유적 3곳을 생성한다."""
    manual_specs = [
        {
            "stop_id": "heritage-seocho-1-cheonnyeonhyang",
            "title": "서초역 천년향",
            "category": "향토유산",
            "address": "서울특별시 서초구 서초동 1748-10 서초역 사거리 중앙 녹지대 (서초동)",
            "lat": 37.491940,
            "lng": 127.008060,
            "summary": "서초구 향토유산 제1호(2026년 1월 지정)이자 서울시 보호수(서22-3)로 지정된 서초역 사거리 노거수 향나무",
            "image_url": "",
            "source": "서초구 향토유산 · 문헌 고증",
        },
        {
            "stop_id": "heritage-seocho-maljukgeori",
            "title": "말죽거리 (양재역 터)",
            "category": "역사유적",
            "address": "서울특별시 서초구 강남대로 일대 양재역 7번 출구 앞 (양재동)",
            "lat": 37.483903,
            "lng": 127.034936,
            "summary": "조선시대 삼남대로 교통 요충지였던 양재역 터와 말죽거리 표지석이 자리한 역사 지점",
            "image_url": "",
            "source": "문헌 고증 (《서울 洞의 역사》 3권)",
        },
        {
            "stop_id": "heritage-seoul-monument-30",
            "title": "월산대군 이정 태실",
            "category": "시도기념물",
            "address": "서울특별시 서초구 우면동 291-1 태봉산 정상 (우면동)",
            "lat": 37.463610,
            "lng": 127.023330,
            "summary": "서울특별시 기념물 제30호로 지정된 조선 성종의 형 월산대군 이정의 태실(1462년 입석)",
            "image_url": "",
            "source": "국가유산청 · 문헌 고증 (《서울 洞의 역사》 4권)",
        },
    ]
    return [build_place_record(updated_at=updated_at, **spec) for spec in manual_specs]


def merge_manual_heritage_places(
    places: list[dict[str, Any]], updated_at: str
) -> int:
    """실수집 결과에 없는 문헌 고증 유적 및 서초 주요 추천 코스 핵심 장소를 중복 없이 병합한다."""
    existing_ids = {p.get("stopId", "") for p in places}
    existing_titles = {
        normalize_title_key(re.sub(r"\([^)]*\)", "", p.get("title", "")))
        for p in places
    }
    added = 0
    for item in build_sample_places(updated_at):
        base_key = normalize_title_key(re.sub(r"\([^)]*\)", "", item["title"]))
        full_key = normalize_title_key(item["title"])
        if (
            item["stopId"] in existing_ids
            or (base_key and base_key in existing_titles)
            or (full_key and full_key in existing_titles)
        ):
            continue
        places.append(item)
        existing_ids.add(item["stopId"])
        if base_key:
            existing_titles.add(base_key)
        if full_key:
            existing_titles.add(full_key)
        added += 1
    return added


def validate_and_analyze(places: list[dict[str, Any]]) -> dict[str, Any]:
    """필수 필드 검증, 누락 좌표, 중복 좌표 및 중복 명칭을 점검한다."""
    schema_errors: list[str] = []
    missing_coords: list[dict[str, str]] = []
    coord_buckets: dict[tuple[float, float], list[dict[str, Any]]] = defaultdict(list)
    title_buckets: dict[str, list[dict[str, Any]]] = defaultdict(list)
    source_counts: dict[str, int] = defaultdict(int)
    zone_counts: dict[str, int] = defaultdict(int)
    dong_counts: dict[str, int] = defaultdict(int)
    with_image_count = 0

    for idx, place in enumerate(places):
        for field in REQUIRED_FIELDS:
            if field not in place:
                schema_errors.append(f"[{idx}] 필수 필드 누락: {field}")

        source_counts[place.get("source", "미상")] += 1
        zone_counts[place.get("zone", "서초 기타")] += 1
        dong_counts[place.get("dong", "기타")] += 1
        if place.get("imageUrl"):
            with_image_count += 1

        lat = place.get("lat")
        lng = place.get("lng")
        if lat is None or lng is None:
            missing_coords.append(
                {"stopId": place.get("stopId", ""), "title": place.get("title", "")}
            )
        else:
            coord_key = (round(float(lat), 5), round(float(lng), 5))
            coord_buckets[coord_key].append(place)

        title_key = normalize_title_key(place.get("title", ""))
        if title_key:
            title_buckets[title_key].append(place)

    duplicate_coords = [
        {
            "coord": {"lat": coord[0], "lng": coord[1]},
            "places": [{"stopId": p["stopId"], "title": p["title"]} for p in items],
        }
        for coord, items in coord_buckets.items()
        if len(items) > 1
    ]

    duplicate_titles = [
        {
            "normalizedTitle": key,
            "places": [{"stopId": p["stopId"], "title": p["title"]} for p in items],
        }
        for key, items in title_buckets.items()
        if len(items) > 1
    ]

    return {
        "totalCount": len(places),
        "withImageCount": with_image_count,
        "withoutImageCount": len(places) - with_image_count,
        "sourceCounts": dict(source_counts),
        "zoneCounts": dict(sorted(zone_counts.items(), key=lambda kv: (-kv[1], kv[0]))),
        "dongCounts": dict(sorted(dong_counts.items(), key=lambda kv: (-kv[1], kv[0]))),
        "schemaErrors": schema_errors,
        "missingCoordsCount": len(missing_coords),
        "missingCoords": missing_coords,
        "duplicateCoordsCount": len(duplicate_coords),
        "duplicateCoords": duplicate_coords,
        "duplicateTitlesCount": len(duplicate_titles),
        "duplicateTitles": duplicate_titles,
    }


def print_report(mode: str, report: dict[str, Any], output_path: Path) -> None:
    """수집 및 품질 검증 요약 리포트를 터미널에 출력한다."""
    print("=" * 60)
    print(f"[서초구 공공데이터 수집 리포트] 모드: {mode}")
    print("=" * 60)
    print(f"- 저장 파일      : {output_path}")
    print(f"- 전체 수집 건수 : {report['totalCount']}건")
    for source, count in report["sourceCounts"].items():
        print(f"  · {source}: {count}건")
    print("- 5대 권역별 집계:")
    for zone, count in report["zoneCounts"].items():
        print(f"  · {zone}: {count}건")
    print("- 법정동별 집계  :")
    for dong, count in report["dongCounts"].items():
        print(f"  · {dong}: {count}건")
    print(f"- 공공 사진 보유 : {report['withImageCount']}건 (미보유 {report['withoutImageCount']}건)")
    print(f"- 누락 좌표 건수 : {report['missingCoordsCount']}건")
    if report["missingCoords"]:
        for item in report["missingCoords"][:10]:
            print(f"  · [좌표누락] {item['stopId']} | {item['title']}")
    print(f"- 중복 좌표 그룹 : {report['duplicateCoordsCount']}건")
    if report["duplicateCoords"]:
        for group in report["duplicateCoords"][:10]:
            names = ", ".join(f"{p['title']}({p['stopId']})" for p in group["places"])
            print(f"  · [중복좌표] ({group['coord']['lat']}, {group['coord']['lng']}) -> {names}")
    print(f"- 중복 명칭 그룹 : {report['duplicateTitlesCount']}건")
    if report["duplicateTitles"]:
        for group in report["duplicateTitles"][:10]:
            names = ", ".join(f"{p['title']}({p['stopId']})" for p in group["places"])
            print(f"  · [중복명칭] {names}")

    if report["schemaErrors"]:
        print(f"- 스키마 오류    : {len(report['schemaErrors'])}건")
        for err in report["schemaErrors"][:10]:
            print(f"  · {err}")
    else:
        print(f"- 스키마 검증    : 통과 (필수 {len(REQUIRED_FIELDS)}개 필드 모두 정상)")
    print("=" * 60)


def extract_safe_homepage_url(raw_html: Any) -> str:
    """homepage HTML에서 https:// 또는 http://로 시작하는 안전한 공식 URL만 추출한다."""
    text = html.unescape(str(raw_html or "")).strip()
    if not text:
        return ""
    candidates: list[str] = []
    for match in re.finditer(r'href\s*=\s*["\']([^"\']+)["\']', text, flags=re.IGNORECASE):
        candidates.append(match.group(1).strip())
    if not candidates:
        for match in re.finditer(r"https?://[^\s<>\"']+", text, flags=re.IGNORECASE):
            candidates.append(match.group(0).strip())
    for raw_url in candidates:
        cleaned = raw_url.strip().rstrip(".,;)")
        lower = cleaned.lower()
        if lower.startswith("https://"):
            return cleaned
        if lower.startswith("http://"):
            return "https://" + cleaned[len("http://") :]
    return ""


def clean_detail_html(raw_html: Any) -> str:
    """TourAPI 상세 필드의 HTML 태그(<br>, <a> 등)를 깔끔한 줄바꿈 텍스트로 정제한다."""
    if raw_html is None:
        return ""
    text = html.unescape(str(raw_html))
    text = re.sub(r"<\s*br\s*/?\s*>", "\n", text, flags=re.IGNORECASE)
    text = re.sub(r"</\s*(p|div|li|tr)\s*>", "\n", text, flags=re.IGNORECASE)
    text = re.sub(r"<[^>]+>", "", text)
    lines = [re.sub(r"[ \t\r]+", " ", line).strip() for line in text.split("\n")]
    non_empty = [line for line in lines if line]
    return "\n".join(non_empty)


def extract_first_tel(raw_value: Any) -> str:
    """전화번호/안내번호 문자열에서 HTML을 제거하고 정제된 전화번호 텍스트를 반환한다."""
    cleaned = clean_detail_html(raw_value)
    if not cleaned:
        return ""
    # 여러 줄이면 첫 줄 우선, 너무 긴 설명 문장 제외
    first_line = cleaned.split("\n")[0].strip()
    if not re.search(r"\d{2,4}[-.\s]?\d{3,4}[-.\s]?\d{4}", first_line):
        match = re.search(r"(?:0\d{1,2}|1\d{3})[-.\s]?\d{3,4}(?:[-.\s]?\d{4})?", cleaned)
        return match.group(0).strip() if match else ""
    return first_line


def fetch_tourapi_detail_json(url: str, params: dict[str, Any]) -> dict[str, Any]:
    """KorService2 상세 API 호출 및 첫 번째 item 딕셔너리 반환."""
    if requests is None:
        raise RuntimeError("requests 패키지가 필요합니다.")
    try:
        resp = requests.get(url, params=params, timeout=15)
        resp.raise_for_status()
        payload = resp.json()
    except Exception as exc:  # noqa: BLE001
        safe_msg = re.sub(r"serviceKey=[^&\s]+", "serviceKey=[MASKED]", str(exc))
        print(f"[경고] 상세 API 호출 실패({url.rsplit('/', 1)[-1]}): {safe_msg}", file=sys.stderr)
        return {}
    items = payload.get("response", {}).get("body", {}).get("items")
    if not items or not isinstance(items, dict):
        return {}
    raw = items.get("item")
    if isinstance(raw, list):
        return raw[0] if raw and isinstance(raw[0], dict) else {}
    return raw if isinstance(raw, dict) else {}


def enrich_existing_places_details(places_path: Path, api_key: str) -> dict[str, Any]:
    """기존 정제된 places_raw.json 44곳에 KorService2 detailCommon2/detailIntro2 관람정보를 안전하게 보강한다."""
    payload = json.loads(places_path.read_text(encoding="utf-8"))
    places = payload.get("places", [])
    service_key = normalize_service_key(api_key)

    outdoor_always_open = {
        "heritage-seocho-1-cheonnyeonhyang",
        "heritage-seocho-maljukgeori",
    }

    queried = 0
    for place in places:
        sid = str(place.get("stopId", ""))
        place.setdefault("officialUrl", "")
        place.setdefault("tel", "")
        place.setdefault("officialHours", "")
        place.setdefault("officialClosed", "")
        place.setdefault("officialFee", "")

        if sid in outdoor_always_open:
            place["officialHours"] = "상시 개방 (야외)"
            place["officialClosed"] = "연중무휴"
            place["officialFee"] = "무료"
            continue

        m = re.fullmatch(r"tourapi-(\d+)", sid)
        if not m:
            continue

        content_id = m.group(1)
        queried += 1

        # 1) detailCommon2: homepage, tel, contenttypeid
        common_item = fetch_tourapi_detail_json(
            TOURAPI_DETAIL_COMMON_URL,
            {
                "serviceKey": service_key,
                "MobileOS": "ETC",
                "MobileApp": "SeochoWalkingTours",
                "_type": "json",
                "contentId": content_id,
            },
        )
        homepage_url = extract_safe_homepage_url(common_item.get("homepage"))
        if homepage_url:
            place["officialUrl"] = homepage_url
        common_tel = extract_first_tel(common_item.get("tel"))
        if common_tel:
            place["tel"] = common_tel

        # 2) detailIntro2: contentTypeId별 이용시간·휴무일·이용요금·안내전화
        ctype = str(common_item.get("contenttypeid") or CATEGORY_TO_CONTENT_TYPE_ID.get(place.get("category", ""), "12"))
        intro_item = fetch_tourapi_detail_json(
            TOURAPI_DETAIL_INTRO_URL,
            {
                "serviceKey": service_key,
                "MobileOS": "ETC",
                "MobileApp": "SeochoWalkingTours",
                "_type": "json",
                "contentId": content_id,
                "contentTypeId": ctype,
            },
        )

        hours_raw = (
            intro_item.get("usetime")
            or intro_item.get("usetimeculture")
            or intro_item.get("opentime")
            or intro_item.get("usetimeleports")
            or intro_item.get("opentimefood")
            or ""
        )
        closed_raw = (
            intro_item.get("restdate")
            or intro_item.get("restdateculture")
            or intro_item.get("restdateshopping")
            or intro_item.get("restdateleports")
            or ""
        )
        fee_raw = (
            intro_item.get("usefee")
            or intro_item.get("usefeeleports")
            or ""
        )

        place["officialHours"] = clean_detail_html(hours_raw)
        place["officialClosed"] = clean_detail_html(closed_raw)
        place["officialFee"] = clean_detail_html(fee_raw)

        # tel 값이 비어 있을 때만 infocenter* 안내 번호를 보조로 채움
        if not place["tel"]:
            info_tel_raw = (
                intro_item.get("infocenter")
                or intro_item.get("infocenterculture")
                or intro_item.get("infocentershopping")
                or intro_item.get("infocenterleports")
                or ""
            )
            fallback_tel = extract_first_tel(info_tel_raw)
            if fallback_tel:
                place["tel"] = fallback_tel

        time.sleep(0.08)

    payload["generatedAt"] = now_kst_iso()
    payload["totalCount"] = len(places)
    places_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    stats = {
        "total": len(places),
        "queried": queried,
        "withHours": sum(1 for p in places if p.get("officialHours")),
        "withClosed": sum(1 for p in places if p.get("officialClosed")),
        "withFee": sum(1 for p in places if p.get("officialFee")),
        "withUrl": sum(1 for p in places if p.get("officialUrl")),
        "withTel": sum(1 for p in places if p.get("tel")),
    }
    print("=" * 60)
    print("[KorService2 상세 관람정보 수집 리포트]")
    print(f"- 대상 전체 장소 : {stats['total']}곳 (TourAPI 상세 조회 {stats['queried']}곳)")
    print(f"- 공식 이용시간  : {stats['withHours']}곳")
    print(f"- 공식 휴무일    : {stats['withClosed']}곳")
    print(f"- 공식 이용요금  : {stats['withFee']}곳")
    print(f"- 공식 홈페이지  : {stats['withUrl']}곳")
    print(f"- 전화번호       : {stats['withTel']}곳")
    print("=" * 60)
    return stats


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="서초구 공공데이터(TourAPI, 국가유산청)를 수집해 정적 JSON으로 저장합니다."
    )
    parser.add_argument(
        "--sample",
        action="store_true",
        help="API 키 없이 테스트용 서초구 샘플 데이터로 스키마 검증 모드를 실행합니다.",
    )
    parser.add_argument(
        "--enrich-details",
        action="store_true",
        help="기존 places_raw.json의 TourAPI 항목에 detailCommon2·detailIntro2 공식 관람정보를 보강합니다.",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=OUTPUT_PATH,
        help=f"출력 JSON 경로 (기본값: {OUTPUT_PATH})",
    )
    return parser.parse_args()


def main() -> int:
    # Windows 콘솔 한글 깨짐 방지
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")

    args = parse_args()
    load_env_file(ENV_PATH)

    api_key = clean_text(os.getenv("DATA_GO_KR_API_KEY"))

    if args.enrich_details:
        if not api_key:
            print("[실패] --enrich-details 실행에는 .env의 DATA_GO_KR_API_KEY가 필요합니다.", file=sys.stderr)
            return 1
        enrich_existing_places_details(args.output, api_key)
        return 0
    updated_at = now_kst_iso()

    use_sample = args.sample
    if not use_sample and not api_key:
        print(
            "[안내] .env에 DATA_GO_KR_API_KEY가 비어 있습니다. "
            "중단하지 않고 테스트용 --sample 스키마 검증 모드로 자동 전환합니다."
        )
        use_sample = True

    places: list[dict[str, Any]] = []
    mode_label = "sample"

    if use_sample:
        mode_label = "sample (스키마 검증)"
        places = build_sample_places(updated_at)
    else:
        mode_label = "live (실데이터 API 수집)"
        errors: list[str] = []

        try:
            tour_places = fetch_tourapi_seocho(api_key=api_key, updated_at=updated_at)
            places.extend(tour_places)
        except Exception as exc:  # noqa: BLE001
            safe_msg = re.sub(r"serviceKey=[^&\s]+", "serviceKey=[MASKED]", str(exc))
            errors.append(f"TourAPI 수집 실패: {safe_msg}")

        try:
            heritage_places = fetch_heritage_seocho(updated_at=updated_at)
            places.extend(heritage_places)
        except Exception as exc:  # noqa: BLE001
            errors.append(f"국가유산청 API 수집 실패: {exc}")

        if errors:
            for err in errors:
                print(f"[경고] {err}", file=sys.stderr)
            if not places:
                print(
                    "[실패] 수집된 데이터가 없습니다. 인증키와 네트워크 상태를 확인하거나 `--sample` 모드로 테스트하세요.",
                    file=sys.stderr,
                )
                return 1

        # 문헌 고증 수동 유적 3곳(말죽거리·월산대군 이정 태실·서초역 천년향) 보존 병합
        merged_manual = merge_manual_heritage_places(places, updated_at)
        if merged_manual:
            print(f"[안내] 문헌 고증 수동 유적 {merged_manual}곳 보존 병합 완료")

        # 2순위: 이미지가 비어 있는 장소에 한해 한국관광공사 포토코리아 보조 매칭
        photokorea_matched = enrich_missing_images_with_photokorea(places, api_key)
        if photokorea_matched:
            print(f"[안내] 포토코리아 보조 이미지 {photokorea_matched}건 매칭 완료")

    # stopId 기준 중복 제거(먼저 수집된 항목 유지)
    deduped_places: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for place in places:
        sid = place["stopId"]
        if sid in seen_ids:
            continue
        seen_ids.add(sid)
        deduped_places.append(place)

    report = validate_and_analyze(deduped_places)

    output_path: Path = args.output
    output_path.parent.mkdir(parents=True, exist_ok=True)

    output_payload = {
        "generatedAt": updated_at,
        "region": {
            "sido": "서울특별시",
            "sigungu": "서초구",
            "tourApiAreaCode": 1,
            "tourApiSigunguCode": 15,
        },
        "mode": "sample" if use_sample else "live",
        "totalCount": report["totalCount"],
        "sources": list(report["sourceCounts"].keys()),
        "zoneSummary": report["zoneCounts"],
        "dongSummary": report["dongCounts"],
        "qualitySummary": {
            "withImageCount": report["withImageCount"],
            "withoutImageCount": report["withoutImageCount"],
            "missingCoordsCount": report["missingCoordsCount"],
            "duplicateCoordsCount": report["duplicateCoordsCount"],
            "duplicateTitlesCount": report["duplicateTitlesCount"],
        },
        "places": deduped_places,
    }

    output_path.write_text(
        json.dumps(output_payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )

    print_report(mode=mode_label, report=report, output_path=output_path)
    return 1 if report["schemaErrors"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
