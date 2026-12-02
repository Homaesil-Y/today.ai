import type { TrendEntity } from "@ai-trend-radar/types";
import { describe, expect, it } from "vitest";
import { logoTextFrom } from "./display-name";
import { sourceSignalLabel } from "./entity-sources";
import {
  cachePayloadUsage,
  expandTrend,
  LIST_SCORE_WINDOW_DAYS,
  mergeSlices,
  NEXT_DATA_CACHE_ITEM_LIMIT,
  scoreWindowStart,
  sliceIndexFor,
  sliceTrends,
  toCompactTrend,
  TREND_CACHE_SLICE_COUNT,
} from "./trend-cache";

/**
 * 2026-10-06 Supabase egress 한도 초과(프로젝트 차단)의 재발 방지 테스트. 배경은 trend-cache.ts.
 */

// 8/26 실제 캐시 항목과 같은 길이의 필드(한국어 요약 약 78자, 이유 3문장, 스파크라인 12점).
function realisticTrend(index: number): TrendEntity {
  const name = `서비스 이름 ${index}`;
  const description = "가".repeat(78);
  const delta = index % 3 === 0 ? null : 1.4;
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    slug: `service-name-${index}`,
    name,
    logoText: logoTextFrom(name),
    tagline: description,
    description,
    category: "AI 에이전트",
    canonicalUrl: `https://example-${index}.com/product/landing`,
    githubUrl: `https://github.com/example/repo-${index}`,
    pricingType: "freemium",
    isOpenSource: false,
    status: "STABLE",
    rank: index + 1,
    ranked: true,
    rankChange: -2,
    trendScore: 41.3,
    trustScore: 77,
    sources: ["hacker_news", "github"],
    signals: [{
      source: "hacker_news",
      label: sourceSignalLabel("hacker_news"),
      value: 41.3,
      delta24h: delta,
      unit: "engagement",
      measuredAt: "2026-10-06T16:57:03.123+00:00",
      reliability: "estimated",
    }],
    whyTrending: ["나".repeat(40), "다".repeat(40), "라".repeat(40)],
    strengths: [],
    weaknesses: [],
    useCases: [],
    targetUsers: [],
    koreaOpportunity: "",
    updatedAt: "2026-10-06T16:57:03.123+00:00",
    firstDetectedAt: "2026-09-01T03:12:44.000+00:00",
    sparkline: [41.3, 40.1, 39.8, 38.2, 37.7, 36.1, 35.5, 34.9, 33.3, 32.8, 31.1, 30.4],
  };
}

describe("점수 이력 기간 창", () => {
  it("창은 가장 최근 채점 시각에서 LIST_SCORE_WINDOW_DAYS 일 전부터다", () => {
    expect(LIST_SCORE_WINDOW_DAYS).toBeGreaterThanOrEqual(12); // 스파크라인 12점
    expect(LIST_SCORE_WINDOW_DAYS).toBeLessThanOrEqual(31); // 창이 길어지면 읽기량이 다시 커진다
    expect(scoreWindowStart("2026-10-06T16:57:03.000Z", 13)).toBe("2026-09-23T16:57:03.000Z");
  });

  it("채점 이력이 없거나 시각이 이상하면 필터를 걸지 않는다", () => {
    expect(scoreWindowStart(null)).toBeNull();
    expect(scoreWindowStart(undefined)).toBeNull();
    expect(scoreWindowStart("nope")).toBeNull();
  });
});

describe("압축형 캐시 항목", () => {
  it("압축했다 복원하면 화면이 쓰는 값이 전부 같다", () => {
    for (const trend of [realisticTrend(0), realisticTrend(1)]) {
      const restored = expandTrend(toCompactTrend(trend));
      expect(restored).toEqual(trend);
    }
  });

  it("githubUrl 이 없는 항목도 키를 새로 만들지 않는다", () => {
    const { githubUrl: _omit, ...withoutGithub } = realisticTrend(2);
    const restored = expandTrend(toCompactTrend(withoutGithub));
    expect("githubUrl" in restored).toBe(false);
    expect(restored).toEqual(withoutGithub);
  });

  it("압축형은 원형보다 25% 이상 작다", () => {
    const trend = realisticTrend(3);
    const full = cachePayloadUsage(trend).size;
    const compact = cachePayloadUsage(toCompactTrend(trend)).size;
    expect(compact).toBeLessThan(full * 0.75);
  });
});

describe("조각 캐시(id 해시)", () => {
  // 실제 id 처럼 고르게 퍼지는 값. realisticTrend 의 id 는 끝자리만 달라 분포 검사에 쓰기엔 단조롭다.
  const uuidLike = (index: number) => {
    const hex = (Math.imul(index + 1, 2654435761) >>> 0).toString(16).padStart(8, "0");
    return `${hex}-${hex.slice(0, 4)}-4${hex.slice(1, 4)}-8${hex.slice(2, 5)}-${hex}${hex.slice(0, 4)}`;
  };
  const build = (count: number, scoreShift = 0) => Array.from({ length: count }, (_, i) => {
    const trend = realisticTrend(i);
    return toCompactTrend({ ...trend, id: uuidLike(i), name: `서비스 ${String(i).padStart(5, "0")}`, trendScore: 90 - (i % 700) / 10 + scoreShift, ranked: i % 3 !== 0, rank: 0 });
  });
  const allSlices = (trends: ReturnType<typeof build>) =>
    Array.from({ length: TREND_CACHE_SLICE_COUNT }, (_, index) => sliceTrends(trends, index));

  it("같은 id 는 언제나 같은 조각에 들어가고, 모든 항목이 정확히 한 조각에 있다", () => {
    const trends = build(2_400);
    const slices = allSlices(trends);
    expect(slices.reduce((sum, slice) => sum + slice.items.length, 0)).toBe(2_400);
    for (const trend of trends.slice(0, 50)) {
      const index = sliceIndexFor(trend.id);
      expect(sliceIndexFor(trend.id)).toBe(index);
      expect(slices[index]?.items.some((item) => item.id === trend.id)).toBe(true);
    }
  });

  it("조각 크기가 고르게 나뉜다(가장 큰 조각이 평균의 1.3배 이내)", () => {
    const slices = allSlices(build(2_400));
    const largest = Math.max(...slices.map((slice) => slice.items.length));
    expect(largest).toBeLessThanOrEqual((2_400 / TREND_CACHE_SLICE_COUNT) * 1.3);
  });

  it("공개 엔티티가 지금의 2.5배(6,000건)여도 조각 하나가 Next 캐시 상한의 75% 안이다", () => {
    const slices = allSlices(build(6_000));
    for (const slice of slices) expect(cachePayloadUsage(slice).ratio).toBeLessThan(0.75);
    expect(NEXT_DATA_CACHE_ITEM_LIMIT).toBe(2 * 1024 * 1024);
  });

  it("합치면 점수 순으로 정렬되고 순위 번호가 1부터 빠짐없이 붙는다", () => {
    const merged = mergeSlices(allSlices(build(1_234)));
    expect(merged).toHaveLength(1_234);
    for (let i = 1; i < merged.length; i += 1) expect(merged[i - 1]!.trendScore).toBeGreaterThanOrEqual(merged[i]!.trendScore);
    const ranks = merged.filter((trend) => trend.ranked).map((trend) => trend.rank);
    expect(ranks).toEqual(Array.from({ length: ranks.length }, (_, i) => i + 1));
    expect(merged.filter((trend) => !trend.ranked).every((trend) => trend.rank === 0)).toBe(true);
  });

  // 2026-12-02 회귀: 예전엔 조각들의 빌드가 다르면 인스턴스마다 전체를 다시 읽었고(하루 53~112회, 71~155MB),
  // 캐시 구간이 바뀔 때 요청이 겹치면 거의 항상 빌드가 섞였다. 이제는 섞여도 그대로 합쳐져야 한다.
  it("서로 다른 빌드의 조각이 섞여도 항목이 겹치거나 빠지지 않는다", () => {
    const a = allSlices(build(2_000));
    const b = allSlices(build(2_000, 0.3)); // 몇 초 뒤 다시 만든 빌드(점수가 조금 다르다)
    const mixed = a.map((slice, index) => (index % 2 === 0 ? slice : b[index]!));

    const merged = mergeSlices(mixed);

    expect(merged).toHaveLength(2_000);
    expect(new Set(merged.map((trend) => trend.id)).size).toBe(2_000);
    const ranks = merged.filter((trend) => trend.ranked).map((trend) => trend.rank);
    expect(ranks).toEqual(Array.from({ length: ranks.length }, (_, i) => i + 1));
  });

  it("빈 목록·빈 조각도 그대로 다룬다", () => {
    expect(mergeSlices(allSlices(build(0)))).toEqual([]);
    expect(mergeSlices([])).toEqual([]);
  });
});
