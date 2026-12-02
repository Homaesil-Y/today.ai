import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { BOOTSTRAP_SCORING_VERSION } from "./initial-score";

/**
 * 일간 리포트의 상위 서비스 목록.
 *
 * 예전엔 공개 엔티티 전부를 읽으면서 엔티티마다 trend_scores 와 ai_analyses 를 **전체 이력**으로 붙여
 * 받은 뒤, 클라이언트에서 최신 1건씩만 골랐다. 2026-10-06 기준 점수 7만 행·분석 1.6만 행(한국어 요약
 * 포함)을 파이프라인 실행마다(하루 5~8회) 받은 셈이다 — Supabase egress 한도 초과로 프로젝트가 차단된
 * 원인 중 하나다. 실제로 필요한 건 "가장 최근 채점일의 상위 N건 + 그 N건의 요약 + 공개 수"뿐이라 그것만
 * 읽는다. 이력이 쌓여도 읽는 양이 늘지 않는다(약 10KB).
 */
export type DailyReportService = {
  rank: number;
  slug: string;
  name: string;
  category: string;
  trendScore: number;
  trustScore: number;
  status: string;
  summary: string | null;
};

const topRowSchema = z.object({
  entity_id: z.string(),
  total_score: z.coerce.number(),
  trust_score: z.coerce.number(),
  status: z.string(),
  entities: z.object({
    slug: z.string(),
    name: z.string(),
    categories: z.object({ name: z.string() }).nullable().catch(null),
  }),
});

const summaryRowSchema = z.object({ entity_id: z.string(), summary: z.string() });

export async function loadDailyReportTop(client: SupabaseClient, topN: number, scoringVersion = BOOTSTRAP_SCORING_VERSION) {
  const publicCount = await client
    .from("entities")
    .select("id", { count: "exact", head: true })
    .eq("visibility", "public");
  if (publicCount.error) throw new Error(`공개 엔티티 수 조회 실패: ${publicCount.error.message}`);
  const totalPublic = publicCount.count ?? 0;

  // 가장 최근 채점일. 오늘(UTC) 채점이 아직 없어도 직전 날의 순위로 리포트를 만든다.
  const anchor = await client
    .from("trend_scores")
    .select("score_date")
    .eq("scoring_version", scoringVersion)
    .order("score_date", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (anchor.error) throw new Error(`최근 채점일 조회 실패: ${anchor.error.message}`);
  const scoreDate = z.object({ score_date: z.string() }).nullable().catch(null).parse(anchor.data)?.score_date ?? null;
  if (!scoreDate || totalPublic === 0) return { totalPublic, scoreDate, topServices: [] as DailyReportService[] };

  const top = await client
    .from("trend_scores")
    .select("entity_id,total_score,trust_score,status,entities!inner(slug,name,visibility,categories(name))")
    .eq("scoring_version", scoringVersion)
    .eq("score_date", scoreDate)
    .eq("entities.visibility", "public")
    .order("total_score", { ascending: false })
    .order("trust_score", { ascending: false })
    .limit(topN);
  if (top.error) throw new Error(`상위 서비스 조회 실패: ${top.error.message}`);
  const rows = z.array(topRowSchema).parse(top.data ?? []);

  const summaries = new Map<string, string>();
  if (rows.length > 0) {
    // 엔티티별 최신 1행 뷰. ai_analyses 를 직접 읽으면 재분석 이력까지 온다.
    const analyses = await client
      .from("latest_ai_analyses")
      .select("entity_id,summary")
      .in("entity_id", rows.map((row) => row.entity_id));
    if (analyses.error) throw new Error(`요약 조회 실패: ${analyses.error.message}`);
    for (const row of z.array(summaryRowSchema).parse(analyses.data ?? [])) summaries.set(row.entity_id, row.summary);
  }

  const topServices: DailyReportService[] = rows.map((row, index) => ({
    rank: index + 1,
    slug: row.entities.slug,
    name: row.entities.name,
    category: row.entities.categories?.name ?? "기타",
    trendScore: row.total_score,
    trustScore: row.trust_score,
    status: row.status,
    summary: summaries.get(row.entity_id) ?? null,
  }));
  return { totalPublic, scoreDate, topServices };
}

/** timeZone 기준 오늘 날짜(YYYY-MM-DD). 리포트·메일이 같은 날짜를 쓰도록 한곳에 둔다. */
export function reportDateFor(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/**
 * 오늘자 일간 리포트를 만들어 공개한다(같은 날짜면 덮어쓴다).
 * report:daily CLI 와, 메일 발송(report:send --if-due)이 오늘 리포트가 아직 없을 때 함께 쓴다.
 */
export async function publishDailyReport(client: SupabaseClient, options: { now: Date; timeZone: string; topN?: number }) {
  const { now, timeZone } = options;
  const { totalPublic, scoreDate, topServices } = await loadDailyReportTop(client, options.topN ?? 10);
  const reportDate = reportDateFor(now, timeZone);
  const title = `${reportDate} 오늘의 AI 트렌드 리포트`;
  const summary = totalPublic > 0
    ? `공개된 AI 서비스 ${totalPublic}개 중 트렌드 점수 상위 ${topServices.length}개를 정리했습니다.`
    : "아직 공개된 AI 서비스가 없습니다.";
  const contentJson = { generatedAt: now.toISOString(), timezone: timeZone, totalPublic, topServices };

  const { error } = await client.from("reports").upsert({
    report_type: "daily",
    report_date: reportDate,
    title,
    summary,
    content_json: contentJson,
    status: "published",
    generated_at: now.toISOString(),
    published_at: now.toISOString(),
  }, { onConflict: "report_type,report_date" });
  if (error) throw new Error(`리포트 저장 실패: ${error.message}`);

  return { reportDate, scoreDate, totalPublic, topCount: topServices.length, title, summary, contentJson };
}
