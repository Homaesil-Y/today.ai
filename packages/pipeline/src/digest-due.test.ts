import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isDigestDue, isReservationWinner, localHour, parseDigestSendHour } from "./digest-due";

/**
 * 일간 리포트 메일이 늦게 오던 문제(2026-12-02)의 재발 방지 테스트.
 * GitHub 예약 지연이 12.6시간까지 늘면서 하루 한 번 예약에만 걸린 메일이 저녁에 도착했다. 배경은 digest-due.ts.
 */
describe("발송 시각", () => {
  it("한국 시간 오전 8시부터 그날 자정 전까지 발송 대상이다", () => {
    expect(isDigestDue(new Date("2026-12-01T22:59:00Z"), "Asia/Seoul")).toBe(false); // 07:59
    expect(isDigestDue(new Date("2026-12-01T23:00:00Z"), "Asia/Seoul")).toBe(true); // 08:00
    expect(isDigestDue(new Date("2026-12-02T11:35:00Z"), "Asia/Seoul")).toBe(true); // 20:35 — 늦어도 보낸다
    expect(isDigestDue(new Date("2026-12-02T14:59:00Z"), "Asia/Seoul")).toBe(true); // 23:59
    expect(isDigestDue(new Date("2026-12-02T15:00:00Z"), "Asia/Seoul")).toBe(false); // 다음 날 00:00 — 새벽엔 보내지 않는다
  });

  it("시간대 기준으로 시를 읽는다", () => {
    expect(localHour(new Date("2026-12-01T15:00:00Z"), "Asia/Seoul")).toBe(0);
    expect(localHour(new Date("2026-12-01T15:00:00Z"), "UTC")).toBe(15);
  });

  it("발송 시각 설정이 비었거나 이상하면 8시", () => {
    expect(parseDigestSendHour(undefined)).toBe(8);
    expect(parseDigestSendHour("")).toBe(8);
    expect(parseDigestSendHour("24")).toBe(8);
    expect(parseDigestSendHour("7.5")).toBe(8);
    expect(parseDigestSendHour("9")).toBe(9);
    expect(isDigestDue(new Date("2026-12-01T23:30:00Z"), "Asia/Seoul", 9)).toBe(false);
  });
});

describe("중복 발송 방지 — 같은 순간 두 실행이 같은 구독자를 잡았을 때", () => {
  it("가장 먼저 기록한 쪽만 보낸다", () => {
    const rows = [
      { id: "b", created_at: "2026-12-02T00:00:01.500Z" },
      { id: "a", created_at: "2026-12-02T00:00:01.200Z" },
    ];
    expect(isReservationWinner(rows, "a")).toBe(true);
    expect(isReservationWinner(rows, "b")).toBe(false);
  });

  it("기록 시각이 같으면 id 순으로 한쪽만 고른다", () => {
    const rows = [
      { id: "b", created_at: "2026-12-02T00:00:01.000Z" },
      { id: "a", created_at: "2026-12-02T00:00:01.000Z" },
    ];
    expect([isReservationWinner(rows, "a"), isReservationWinner(rows, "b")]).toEqual([true, false]);
  });

  it("이미 보낸 기록이 앞에 있으면 새 기록은 진다", () => {
    const rows = [
      { id: "sent-earlier", created_at: "2026-12-01T23:00:40.000Z" },
      { id: "mine", created_at: "2026-12-02T02:52:10.000Z" },
    ];
    expect(isReservationWinner(rows, "mine")).toBe(false);
  });
});

describe("워크플로 설정", () => {
  const workflow = (name: string) => readFileSync(new URL(`../../../.github/workflows/${name}.yml`, import.meta.url), "utf8");

  it("수집·분석·뉴스 워크플로가 메일 발송을 시도하고, 그 뒤에 전송량을 기록한다", () => {
    for (const name of ["scheduled-pipeline", "hourly-analysis", "news"]) {
      const text = workflow(name);
      const mail = text.indexOf("pnpm report:send -- --if-due");
      expect(mail, `${name} 에 메일 단계가 없다`).toBeGreaterThan(-1);
      expect(text.indexOf("pnpm egress:report"), `${name} 의 메일 단계가 전송량 기록보다 뒤에 있다`).toBeGreaterThan(mail);
    }
  });

  // 2026-11-24: 상태 확인 작업이 3분 제한에 걸려 취소되자 본 작업까지 건너뛰어 그날 메일이 나가지 않았다.
  it("상태 확인 작업이 실패·취소돼도 본 작업은 실행한다", () => {
    for (const name of ["scheduled-pipeline", "hourly-analysis", "news", "daily-email"]) {
      const text = workflow(name);
      expect(text, name).toContain("if: ${{ always() && needs.supabase-status.outputs.available != 'false' }}");
      expect(text, name).not.toMatch(/^\s+if: needs\.supabase-status\.outputs\.available == 'true'/mu);
    }
  });

  it("메일 워크플로 예약은 정각(:00)을 피한다 — GitHub 이 가장 붐빈다고 밝힌 시각이다", () => {
    const minutes = [...workflow("daily-email").matchAll(/^\s+- cron: "(\d+) /gmu)].map((match) => Number(match[1]));
    expect(minutes.length).toBeGreaterThan(0);
    expect(minutes).not.toContain(0);
  });
});
