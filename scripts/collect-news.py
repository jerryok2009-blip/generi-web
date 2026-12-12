#!/usr/bin/env python3
"""제너리 홈페이지 뉴스 수집 스크립트 (Python 표준 라이브러리만 사용).

Google News RSS(한국어)에서 AI / AX·제조 / 보안 관련 기사를 모아
data/news.json 으로 저장한다. GitHub Actions(.github/workflows/news.yml)가
매일 07:00 KST에 실행한다.

- 쿼리: AI 인공지능 / 제조 AI 스마트팩토리 / 정보보안 취약점 / ERP 디지털전환
- 카테고리: AI, AX·제조, 보안
- 중복 제거(제목 정규화), 최근 14일 기사만, 최대 12건(카테고리 균형 선발)
- 요약(summary)은 RSS 설명문에서 추출·정리한 3줄이며 기사 전문을 복사하지 않는다.
- GEMINI_API_KEY 환경변수가 있으면 Gemini API로 요약·관점을 생성해 보고,
  실패하면 규칙 기반 생성으로 폴백한다.
- 네트워크 실패 등으로 수집 결과가 없으면 기존 data/news.json 을 그대로 두고
  종료코드 0으로 끝난다(사이트가 빈 파일로 깨지지 않게).
"""

import hashlib
import html
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUTPUT_PATH = ROOT / "data" / "news.json"

MAX_ITEMS = 12
RECENT_DAYS = 14
USER_AGENT = "GeneriNewsBot/1.0 (+https://www.generi.cloud)"

# (검색어, 기본 카테고리)
QUERIES = [
    ("AI 인공지능", "AI"),
    ("제조 AI 스마트팩토리", "AX·제조"),
    ("정보보안 취약점", "보안"),
    ("ERP 디지털전환", "AX·제조"),
]
CATEGORY_ORDER = ["AI", "AX·제조", "보안"]

# 제목 키워드로 카테고리를 다듬기 위한 규칙(위에서부터 먼저 맞는 것 적용)
CATEGORY_KEYWORDS = [
    ("보안", ["정보보안", "보안", "취약점", "해킹", "랜섬웨어", "악성코드", "개인정보 유출", "사이버 공격"]),
    ("AX·제조", ["스마트팩토리", "제조", "공장", "erp", "디지털전환", "디지털 전환", "생산라인", "설비"]),
    ("AI", ["인공지능", "생성형 ai", "ai", "llm", "머신러닝", "딥러닝"]),
]

TAG_KEYWORDS = [
    "생성형 AI", "인공지능", "AI", "스마트팩토리", "제조", "ERP", "디지털전환",
    "정보보안", "보안", "취약점", "클라우드", "데이터", "자동화", "로봇",
    "반도체", "LLM", "에이전트", "전환", "시스템", "플랫폼",
]

# 카테고리별 제너리 관점 템플릿. {keyword}에 기사와 연결되는 핵심어를 넣는다.
PERSPECTIVE_TEMPLATES = {
    "AI": "제너리 관점: '{keyword}' 흐름은 현장 업무에 AI를 붙일 때 비용·정확도·보안을 함께 설계해야 한다는 점을 보여줍니다.",
    "AX·제조": "제너리 관점: '{keyword}' 사례처럼 제조·ERP 전환은 기존 시스템을 버리는 일이 아니라 데이터부터 정리해 단계적으로 바꾸는 일이 핵심입니다.",
    "보안": "제너리 관점: '{keyword}' 이슈는 취약점 점검과 패치 체계를 평소 운영에 넣어 두어야 사고 비용을 줄일 수 있음을 시사합니다.",
}


def fetch_rss(query):
    params = urllib.parse.urlencode(
        {"q": query, "hl": "ko", "gl": "KR", "ceid": "KR:ko"}
    )
    url = "https://news.google.com/rss/search?" + params
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=20) as response:
        return response.read()


def strip_html(text):
    text = re.sub(r"<[^>]+>", " ", text or "")
    text = html.unescape(text)
    return re.sub(r"\s+", " ", text).strip()


def normalize_title(title):
    """중복 제거용 제목 정규화: 소문자화 + 공백·문장부호 제거."""
    lowered = title.lower()
    return re.sub(r"[^0-9a-z가-힣]+", "", lowered)


def classify(title, description, default_category):
    haystack = (title + " " + description).lower()
    for category, keywords in CATEGORY_KEYWORDS:
        if any(keyword in haystack for keyword in keywords):
            return category
    return default_category


def extract_tags(title, description, category):
    haystack = (title + " " + description).lower()
    tags = []
    for keyword in TAG_KEYWORDS:
        if keyword.lower() in haystack and keyword not in tags:
            tags.append(keyword)
        if len(tags) >= 5:
            break
    if not tags:
        tags = [category]
    return tags


def split_sentences(text):
    parts = re.split(r"(?<=[.!?。])\s+", text.strip())
    return [part.strip() for part in parts if len(part.strip()) >= 8]


def rule_based_summary(title, description, category):
    """설명문에서 문장을 뽑아 3줄 요약을 만든다(기사 전문 복사 금지)."""
    lines = []
    for sentence in split_sentences(description):
        # 제목을 그대로 반복하는 문장은 건너뛴다.
        if normalize_title(sentence) == normalize_title(title):
            continue
        if len(sentence) > 160:
            sentence = sentence[:157].rstrip() + "…"
        lines.append(sentence)
        if len(lines) >= 3:
            break
    fallbacks = [
        f"'{title}' 관련 보도가 나왔습니다.",
        f"{category} 분야의 최근 동향을 보여주는 기사입니다.",
        "자세한 내용은 원문에서 확인할 수 있습니다.",
    ]
    for fallback in fallbacks:
        if len(lines) >= 3:
            break
        if fallback not in lines:
            lines.append(fallback)
    return "\n".join(lines[:3])


def rule_based_perspective(category, tags):
    keyword = tags[0] if tags else category
    template = PERSPECTIVE_TEMPLATES.get(category, PERSPECTIVE_TEMPLATES["AI"])
    return template.format(keyword=keyword)


def parse_feed(xml_bytes, default_category, now):
    items = []
    root = ET.fromstring(xml_bytes)
    cutoff = now - timedelta(days=RECENT_DAYS)
    for node in root.iter("item"):
        title = strip_html(node.findtext("title") or "")
        url = (node.findtext("link") or "").strip()
        description = strip_html(node.findtext("description") or "")
        source_node = node.find("source")
        source = strip_html(source_node.text if source_node is not None else "")

        # Google News 제목 끝의 " - 언론사명" 접미사를 떼어낸다.
        if source and title.endswith(" - " + source):
            title = title[: -(len(source) + 3)].strip()
        if not title or not url:
            continue
        # 한국어 기사만: 제목에 한글이 충분히 있어야 한다(해외 번역 기사 제외).
        hangul = len(re.findall(r"[가-힣]", title))
        if hangul < 6:
            continue
        # 해외 매체 번역 기사 제외: 출처가 도메인 형태이거나 한글이 없으면 거른다.
        if source and not re.search(r"[가-힣]", source):
            continue

        published = None
        pub_date = node.findtext("pubDate")
        if pub_date:
            try:
                published = parsedate_to_datetime(pub_date)
            except (TypeError, ValueError):
                published = None
        if published is None:
            continue
        if published.tzinfo is None:
            published = published.replace(tzinfo=timezone.utc)
        if published < cutoff or published > now + timedelta(days=1):
            continue

        category = classify(title, description, default_category)
        tags = extract_tags(title, description, category)
        items.append(
            {
                "id": hashlib.sha1((url or title).encode("utf-8")).hexdigest()[:12],
                "title": title,
                "date": published.astimezone(timezone.utc).isoformat(),
                "category": category,
                "summary": rule_based_summary(title, description, category),
                "tags": tags,
                "perspective": rule_based_perspective(category, tags),
                "source": source or "Google News",
                "url": url,
                # Gemini 프롬프트용 원재료(최종 출력에서는 제거)
                "_description": description[:600],
            }
        )
    return items


def select_items(items):
    """중복 제거 후 카테고리 균형을 맞춰 최대 MAX_ITEMS건을 고른다."""
    seen = set()
    unique = []
    for item in sorted(items, key=lambda x: x["date"], reverse=True):
        key = normalize_title(item["title"])
        if not key or key in seen:
            continue
        seen.add(key)
        unique.append(item)

    by_category = {category: [] for category in CATEGORY_ORDER}
    for item in unique:
        by_category.setdefault(item["category"], []).append(item)

    selected = []
    while len(selected) < MAX_ITEMS:
        progressed = False
        for category in CATEGORY_ORDER:
            bucket = by_category.get(category) or []
            if bucket and len(selected) < MAX_ITEMS:
                selected.append(bucket.pop(0))
                progressed = True
        if not progressed:
            break
    selected.sort(key=lambda x: x["date"], reverse=True)
    return selected


def gemini_enrich(items):
    """GEMINI_API_KEY가 있으면 요약·관점을 Gemini로 다듬는다. 실패 시 원본 유지."""
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key or not items:
        return items
    model = os.environ.get("GEMINI_MODEL", "gemini-2.5-flash").strip()
    payload_items = [
        {
            "id": item["id"],
            "title": item["title"],
            "category": item["category"],
            "description": item.get("_description", ""),
        }
        for item in items
    ]
    prompt = (
        "아래 뉴스 목록 각각에 대해 한국어 요약과 관점을 만들어라.\n"
        "- summary: 제공된 제목·설명에만 근거한 3줄 요약(줄바꿈으로 구분). "
        "기사 전문을 복사하지 말고, 없는 사실을 지어내지 마라.\n"
        "- perspective: 제너리(GENERI, AI 솔루션·제조 AX·정보보안 컨설팅 회사)의 관점에서 "
        "기사 내용과 연결되는 한 줄 코멘트.\n"
        "- 출력은 JSON 배열만: [{\"id\": \"...\", \"summary\": \"...\", \"perspective\": \"...\"}]\n\n"
        + json.dumps(payload_items, ensure_ascii=False)
    )
    body = json.dumps(
        {
            "contents": [{"parts": [{"text": prompt}]}],
            "generationConfig": {"responseMimeType": "application/json"},
        }
    ).encode("utf-8")
    url = (
        "https://generativelanguage.googleapis.com/v1beta/models/"
        + urllib.parse.quote(model)
        + ":generateContent"
    )
    request = urllib.request.Request(
        url,
        data=body,
        headers={
            "Content-Type": "application/json",
            "x-goog-api-key": api_key,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            data = json.loads(response.read().decode("utf-8"))
        text = data["candidates"][0]["content"]["parts"][0]["text"]
        text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text.strip())
        enriched = {entry["id"]: entry for entry in json.loads(text)}
    except Exception as exc:  # 네트워크·형식 오류 시 규칙 기반 결과로 폴백
        print(f"Gemini 요약 실패, 규칙 기반으로 폴백합니다: {type(exc).__name__}", file=sys.stderr)
        return items

    for item in items:
        entry = enriched.get(item["id"])
        if not entry:
            continue
        summary = str(entry.get("summary") or "").strip()
        perspective = str(entry.get("perspective") or "").strip()
        if summary:
            lines = [line.strip() for line in summary.splitlines() if line.strip()]
            if lines:
                item["summary"] = "\n".join(lines[:3])
        if perspective:
            item["perspective"] = perspective.splitlines()[0].strip()
    return items


def main():
    now = datetime.now(timezone.utc)
    collected = []
    failures = 0
    for query, category in QUERIES:
        try:
            collected.extend(parse_feed(fetch_rss(query), category, now))
        except Exception as exc:
            failures += 1
            print(f"RSS 수집 실패({query}): {type(exc).__name__}", file=sys.stderr)

    selected = select_items(collected)
    if not selected:
        # 네트워크 실패 등으로 결과가 없으면 기존 파일을 유지한다.
        print("수집된 기사가 없어 기존 data/news.json 을 유지합니다.")
        return 0

    selected = gemini_enrich(selected)
    for item in selected:
        item.pop("_description", None)

    output = {
        "updated_at": now.isoformat(),
        "items": selected,
    }
    OUTPUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = OUTPUT_PATH.with_suffix(".json.tmp")
    tmp_path.write_text(
        json.dumps(output, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    tmp_path.replace(OUTPUT_PATH)
    print(f"뉴스 {len(selected)}건을 data/news.json 에 저장했습니다. (실패 쿼리 {failures}건)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
