# 서울 도보 투어 (seoul-walking-tours)

서울을 걸으며 볼 수 있는 도보 코스를 한 페이지씩 담은 공개 저장소입니다.
GitHub Pages로 바로 열리며, 휴대폰·PC 어디서든 설치 없이 볼 수 있습니다.

- 사이트: https://geniusyj0626.github.io/seoul-walking-tours/
- 목록 페이지: 저장소 루트 `index.html`

## 코스

| 코스 | 폴더 | 지점 | 거리·시간 |
| --- | --- | --- | --- |
| 프랑스대사관 출발 10곳 도보 투어 | `france-embassy-10/` | 10곳 | 10:45~16:30 |
| 경희궁에서 경교장까지 | `gyeonghuigung-gyeonggyojang/` | 7곳 | 약 3.5km · 4시간 30분 |
| 북한산 우이동 · 수유 4.19로 · 방학동 인문 답사 | `bukhansan-ui-banghak/` | 13곳 | 1박 2일 |

## 구조

```
index.html                        코스 목록 페이지
france-embassy-10/index.html      1장 동선 지도 · 시간표 · 장소별 해설 · 방문 체크
gyeonghuigung-gyeonggyojang/      날짜·출발시각 맞춤 시간표 · 노선도 · 지점별 해설
bukhansan-ui-banghak/             1박 2일 일차별 동선 · 식당 선택지 · 방문 체크
```

각 코스는 외부 라이브러리 없이 HTML 한 장으로 되어 있습니다. 지도는 페이지 안의
SVG 동선도로 그리고, 장소 위치는 네이버 지도·카카오맵·구글 지도 링크로 엽니다.
방문 체크는 브라우저 `localStorage`에만 저장되어 서버로 전송되지 않습니다.

## 코스 추가하기

1. `코스이름/index.html` 파일을 만듭니다.
2. 루트 `index.html`의 목록에 카드를 하나 더 추가하고 위 표에도 한 줄 넣습니다.
3. `main` 브랜치에 푸시하면 GitHub Pages에 바로 반영됩니다.

## 안내

- 장소 운영시간·휴관일은 바뀔 수 있으니 방문 전에 확인하세요.
- 거주 건물·종교 시설은 외관 위주로, 조용히 둘러봅니다.
