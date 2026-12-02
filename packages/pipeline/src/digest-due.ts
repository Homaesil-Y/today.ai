/**
 * 일간 리포트 메일을 지금 보내도 되는지(발송 시각이 지났는지).
 *
 * 왜 있나: 메일은 daily-email 워크플로의 하루 한 번 예약(오전 8시)에만 걸려 있었다. GitHub 예약 실행이
 * 점점 늦어져(7월 약 1시간 → 2026-11 후반 평균 5.3시간 → 12-01 12.6시간) 메일이 저녁에야 도착했다.
 * 그래서 수집·분석·뉴스 워크플로가 돌 때마다 "발송 시각이 지났고 아직 안 보냈으면 보내기"를 끼워
 * 넣었다(report:send --if-due). 하루 한 번의 기회가 약 15번으로 늘어난다. 이 함수는 그 "발송 시각이
 * 지났는지"를 정한다 — 이게 없으면 자정 직후 실행이 새벽에 메일을 보낸다.
 *
 * 2026-11-10 ~ 12-02 실행 기록에 대입하면 지연이 평균 5.3시간 → 1.4시간(최대 12.6 → 4.7시간)이 된다.
 * 정시 발송은 supabase/migrations/202612020001_daily_email_trigger.sql(pg_cron 직접 호출)이 맡는다.
 */
export const DEFAULT_DIGEST_SEND_HOUR = 8;

export function parseDigestSendHour(value: string | undefined | null): number {
  if (value === undefined || value === null || value.trim() === "") return DEFAULT_DIGEST_SEND_HOUR;
  const hour = Number(value);
  return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : DEFAULT_DIGEST_SEND_HOUR;
}

/** timeZone 기준 지금 시(0~23). */
export function localHour(now: Date, timeZone: string): number {
  const hour = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" }).format(now);
  return Number(hour) % 24;
}

/** 발송 시각(sendHour 시 정각)이 지났으면 true. 그날 자정까지 유효하다. */
export function isDigestDue(now: Date, timeZone: string, sendHour = DEFAULT_DIGEST_SEND_HOUR): boolean {
  return localHour(now, timeZone) >= sendHour;
}

/**
 * 발송 예약(reservation) 경합 판정 — 같은 구독자에게 같은 날 두 번 보내지 않기 위한 규칙.
 *
 * 메일을 하루 한 번이 아니라 워크플로가 돌 때마다 시도하게 되면서 중복 위험이 생겼다.
 * - 예전엔 "발송 → 기록" 순서였고 기록 실패를 확인하지 않았다. 기록이 실패하면 다음 실행(하루 약 15회)이
 *   매번 다시 보낸다. 그래서 "기록(sending) → 발송 → sent 로 변경" 순서로 바꿨다. 기록이 안 되면 보내지 않는다.
 * - 뉴스 워크플로는 수집·분석과 다른 동시 실행 그룹이라 두 실행이 거의 같은 순간에 발송 단계에 올 수 있다.
 *   둘 다 예약 행을 넣은 뒤, 그날 그 구독자의 예약 중 가장 먼저 만들어진 행의 주인만 보낸다.
 */
export const DIGEST_DEDUPE_STATUSES = ["sent", "sending"] as const;

export function isReservationWinner(rows: Array<{ id: string; created_at: string }>, myId: string): boolean {
  if (rows.length === 0) return true; // 내 예약이 조회되지 않으면(읽기 지연) 보내는 쪽으로 둔다.
  const first = [...rows].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))[0];
  return first?.id === myId;
}
