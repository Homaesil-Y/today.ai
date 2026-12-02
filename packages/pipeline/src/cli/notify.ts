import { createHmac } from "node:crypto";
import { loadWorkspaceEnvironment, meteredClientOptions, withRetry } from "@ai-trend-radar/collectors";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import { publishDailyReport, reportDateFor } from "../daily-report";
import { DIGEST_DEDUPE_STATUSES, isDigestDue, isReservationWinner, parseDigestSendHour } from "../digest-due";
import { chunkForFilter } from "../query-chunks";

const env = loadWorkspaceEnvironment();
const url = env.NEXT_PUBLIC_SUPABASE_URL;
const secretKey = env.SUPABASE_SECRET_KEY ?? env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !secretKey) throw new Error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY are required");

const emailFrom = env.EMAIL_FROM;
// GitHub Actions에서 secret 미설정 시 빈 문자열이 들어오므로 `??`가 아니라 `||`로 fallback 처리한다.
// (빈 문자열이면 이메일의 링크가 호스트 없는 상대경로가 되어 오류가 난다.)
const appUrl = (env.NEXT_PUBLIC_APP_URL || "https://oh-ai-news.vercel.app").replace(/\/$/, "");
const timeZone = env.APP_TIMEZONE ?? "Asia/Seoul";

// Gmail API(OAuth2) 우선, 없으면 Resend, 둘 다 없으면 blocked.
const gmailClientId = env.GMAIL_CLIENT_ID;
const gmailClientSecret = env.GMAIL_CLIENT_SECRET;
const gmailRefreshToken = env.GMAIL_REFRESH_TOKEN;
const resendApiKey = env.RESEND_API_KEY;
const provider: "gmail" | "resend" | null =
  gmailClientId && gmailClientSecret && gmailRefreshToken ? "gmail" : resendApiKey ? "resend" : null;

const client = createClient(url, secretKey, { auth: { persistSession: false, autoRefreshToken: false }, ...meteredClientOptions("notify") });

const now = new Date();
const reportDate = reportDateFor(now, timeZone);

/**
 * --if-due: 수집·분석·뉴스 워크플로 끝에서 부르는 방식. 발송 시각(기본 오전 8시)이 지났고 아직 받지 못한
 * 구독자가 있을 때만 보낸다. 오늘 리포트가 없으면 만들어서 보낸다.
 *
 * 메일을 daily-email 워크플로의 하루 한 번 예약에만 맡겼더니 GitHub 예약 지연이 그대로 메일 지연이 됐다
 * (2026-12-01 에는 12.6시간 늦게 도착). 배경과 측정값은 digest-due.ts.
 */
const ifDue = process.argv.includes("--if-due");
// 어떤 실행이 보냈는지 로그로 구분한다(schedule = GitHub 예약, workflow_dispatch = 직접 호출).
const trigger = `${process.env.GITHUB_WORKFLOW ?? "local"} (${process.env.GITHUB_EVENT_NAME ?? "manual"})`;

// 발송 자격증명이 없으면 실패가 아니라 blocked로 안전하게 종료한다.
if (!emailFrom || !provider) {
  process.stdout.write(`${JSON.stringify({ status: "blocked", reason: "발송 자격증명(GMAIL_* 또는 RESEND_API_KEY) 및 EMAIL_FROM 미설정", reportDate, sent: 0 }, null, 2)}\n`);
  process.exit(0);
}
const senderFrom = emailFrom;

const sendHour = parseDigestSendHour(env.DIGEST_SEND_HOUR);
if (ifDue && !isDigestDue(now, timeZone, sendHour)) {
  process.stdout.write(`${JSON.stringify({ status: "skipped", reason: `발송 시각 전입니다(${timeZone} ${sendHour}시부터 발송).`, reportDate, sent: 0 }, null, 2)}\n`);
  process.exit(0);
}

// apps/web의 unsubscribe-token.ts와 동일한 서명 방식(HMAC-SHA256, SUPABASE_SECRET_KEY 재사용).
function signUnsubscribeToken(userId: string): string {
  return createHmac("sha256", secretKey!).update(userId).digest("base64url");
}

const contentSchema = z.object({
  topServices: z.array(z.object({
    rank: z.number(),
    slug: z.string(),
    name: z.string(),
    category: z.string().default("기타"),
    trendScore: z.coerce.number().default(0),
    summary: z.string().nullable().default(null),
  })).default([]),
});

// 구독자와 오늘 발송 여부를 리포트보다 먼저 본다 — 이미 다 보냈으면 리포트 읽기와 발송 토큰 발급을 하지 않는다.
const { data: prefRows, error: prefError } = await client
  .from("user_preferences")
  .select("user_id")
  .eq("daily_digest_enabled", true);
if (prefError) throw new Error(`구독 설정 조회 실패: ${prefError.message}`);
const subscriberIds = z.array(z.object({ user_id: z.string() })).parse(prefRows ?? []).map((row) => row.user_id);

const subscribers: Array<{ userId: string; email: string }> = [];
// 구독자가 늘면 id 목록을 한 요청에 다 넣을 수 없다(요청 헤드 한도 → fetch 실패).
for (const chunk of chunkForFilter(subscriberIds)) {
  const { data: profileRows, error: profileError } = await client
    .from("user_profiles")
    .select("id, email")
    .in("id", chunk);
  if (profileError) throw new Error(`구독자 이메일 조회 실패: ${profileError.message}`);
  for (const row of z.array(z.object({ id: z.string(), email: z.string() })).parse(profileRows ?? [])) {
    subscribers.push({ userId: row.id, email: row.email });
  }
}

// 오늘 이미 발송한 사용자는 건너뛴다(중복 방지).
const startOfDay = new Date(`${reportDate}T00:00:00+09:00`).toISOString();
const { data: alreadySent, error: alreadySentError } = await client
  .from("notifications")
  .select("user_id")
  .eq("type", "daily_report")
  .in("status", [...DIGEST_DEDUPE_STATUSES])
  .gte("sent_at", startOfDay);
// 발송 여부를 확인하지 못하면 보내지 않는다. 예전엔 이 오류를 무시해, 조회가 실패하면 전원에게 다시 보냈다
// (하루 한 번 실행일 땐 드러나지 않았지만, 실행마다 시도하는 지금은 중복 메일이 된다).
if (alreadySentError) throw new Error(`발송 기록 조회 실패: ${alreadySentError.message}`);
const sentUserIds = new Set((alreadySent ?? []).map((row) => row.user_id));

const pendingCount = subscribers.filter((subscriber) => !sentUserIds.has(subscriber.userId)).length;
if (ifDue && pendingCount === 0) {
  process.stdout.write(`${JSON.stringify({ status: "skipped", reason: subscribers.length > 0 ? "오늘 메일은 이미 발송했습니다." : "구독자가 없습니다.", reportDate, subscribers: subscribers.length, sent: 0 }, null, 2)}\n`);
  process.exit(0);
}

const { data: report, error: reportError } = await client
  .from("reports")
  .select("title, summary, report_date, content_json")
  .eq("report_type", "daily")
  .eq("report_date", reportDate)
  .eq("status", "published")
  .maybeSingle();
if (reportError) throw new Error(`리포트 조회 실패: ${reportError.message}`);

let activeReport: { title: string; summary: string | null; content_json: unknown };
if (report) {
  activeReport = { title: String(report.title), summary: report.summary === null ? null : String(report.summary), content_json: report.content_json };
} else if (ifDue) {
  // 오늘 리포트를 만드는 파이프라인 실행이 아직 없었던 날(예약이 오래 밀린 날)에도 메일은 나가야 한다.
  const published = await publishDailyReport(client, { now, timeZone });
  activeReport = { title: published.title, summary: published.summary, content_json: published.contentJson };
} else {
  process.stdout.write(`${JSON.stringify({ status: "skipped", reason: "오늘 발행된 리포트 없음", reportDate, sent: 0 }, null, 2)}\n`);
  process.exit(0);
}
const content = contentSchema.catch({ topServices: [] }).parse(activeReport.content_json);

const idResponseSchema = z.object({ id: z.string() });

async function fetchGmailAccessToken(): Promise<string> {
  return withRetry(async () => {
    const response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: gmailClientId!,
        client_secret: gmailClientSecret!,
        refresh_token: gmailRefreshToken!,
        grant_type: "refresh_token",
      }),
    });
    if (response.status === 429 || response.status >= 500) throw new Error(`Google token HTTP ${response.status}`);
    if (!response.ok) throw new Error(`Google token HTTP ${response.status}: ${await response.text()}`);
    return z.object({ access_token: z.string() }).parse(await response.json()).access_token;
  });
}

// 헤더의 비ASCII 표시 이름(예: "오늘의AI")은 RFC 2047 encoded-word로 감싸지 않으면
// 여러 메일 클라이언트가 라틴-1로 오해석해 발신자 이름이 깨져 보인다. 주소 부분은 그대로 둔다.
function encodeHeaderDisplayName(from: string): string {
  const match = from.match(/^(.*?)\s*<([^>]+)>\s*$/);
  if (!match) return from;
  const [, name, address] = match;
  if (!name || /^[\x00-\x7F]*$/.test(name)) return from;
  return `=?UTF-8?B?${Buffer.from(name, "utf-8").toString("base64")}?= <${address}>`;
}

async function sendViaGmail(accessToken: string, to: string, subject: string, html: string) {
  const encodedSubject = `=?UTF-8?B?${Buffer.from(subject, "utf-8").toString("base64")}?=`;
  const mime = [
    `From: ${encodeHeaderDisplayName(senderFrom)}`,
    `To: ${to}`,
    `Subject: ${encodedSubject}`,
    "MIME-Version: 1.0",
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(html, "utf-8").toString("base64"),
  ].join("\r\n");
  const raw = Buffer.from(mime, "utf-8").toString("base64url");
  await withRetry(async () => {
    const response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ raw }),
    });
    if (response.status === 429 || response.status >= 500) throw new Error(`Gmail HTTP ${response.status}`);
    if (!response.ok) throw new Error(`Gmail HTTP ${response.status}: ${await response.text()}`);
    idResponseSchema.parse(await response.json());
  });
}

async function sendViaResend(to: string, subject: string, html: string) {
  await withRetry(async () => {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${resendApiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: senderFrom, to: [to], subject, html }),
    });
    if (response.status === 429 || response.status >= 500) throw new Error(`Resend HTTP ${response.status}`);
    if (!response.ok) throw new Error(`Resend HTTP ${response.status}: ${await response.text()}`);
    idResponseSchema.parse(await response.json());
  });
}

const gmailAccessToken = provider === "gmail" ? await fetchGmailAccessToken() : "";

async function sendEmail(to: string, subject: string, html: string) {
  if (provider === "gmail") return sendViaGmail(gmailAccessToken, to, subject, html);
  return sendViaResend(to, subject, html);
}

function buildHtml(userId: string) {
  const unsubscribeUrl = `${appUrl}/unsubscribe?u=${userId}&t=${signUnsubscribeToken(userId)}`;
  const rows = content.topServices.slice(0, 10).map((service) => `
    <tr>
      <td style="padding:8px 0;color:#667085;font-variant-numeric:tabular-nums;width:32px;">${String(service.rank).padStart(2, "0")}</td>
      <td style="padding:8px 0;">
        <a href="${appUrl}/services/${service.slug}" style="color:#111;font-weight:700;text-decoration:none;">${escapeHtml(service.name)}</a>
        <span style="color:#667085;font-size:13px;"> · ${escapeHtml(service.category)}</span>
        ${service.summary ? `<div style="color:#475467;font-size:13px;margin-top:2px;">${escapeHtml(service.summary)}</div>` : ""}
      </td>
      <td style="padding:8px 0;text-align:right;font-weight:700;font-variant-numeric:tabular-nums;">${service.trendScore.toFixed(1)}</td>
    </tr>`).join("");
  return `<!doctype html><html lang="ko"><body style="margin:0;background:#f5f6f8;padding:24px;font-family:-apple-system,'Segoe UI',sans-serif;">
    <div style="max-width:560px;margin:0 auto;background:#fff;border-radius:14px;padding:28px;">
      <p style="margin:0 0 4px;color:#6d5dfb;font-weight:700;">오늘의AI</p>
      <h1 style="margin:0 0 6px;font-size:20px;">${escapeHtml(activeReport.title)}</h1>
      <p style="margin:0 0 18px;color:#667085;font-size:14px;">${escapeHtml(activeReport.summary ?? "")}</p>
      <table style="width:100%;border-collapse:collapse;font-size:14px;">${rows}</table>
      <a href="${appUrl}/reports/${reportDate}" style="display:inline-block;margin-top:20px;padding:10px 16px;background:#6d5dfb;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">전체 리포트 보기</a>
      <p style="margin:22px 0 0;color:#98a2b3;font-size:12px;">이 메일은 오늘의AI 알림 설정에서 수신 동의하신 분께 발송됩니다. <a href="${unsubscribeUrl}" style="color:#98a2b3;">더 이상 받고 싶지 않다면 구독 해지</a></p>
    </div></body></html>`;
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch] ?? ch));
}

let sent = 0;
let skipped = 0;
const errors: string[] = [];
for (const subscriber of subscribers) {
  if (sentUserIds.has(subscriber.userId)) { skipped += 1; continue; }

  // 1) 먼저 기록한다(sending). 기록이 안 되면 보내지 않는다 — 기록 없이 보내면 다음 실행이 또 보낸다
  //    (규칙과 배경은 digest-due.ts 의 isReservationWinner).
  const reservation = await client.from("notifications").insert({
    user_id: subscriber.userId,
    type: "daily_report",
    title: activeReport.title,
    body: activeReport.summary ?? "",
    channel: "email",
    status: "sending",
    sent_at: new Date().toISOString(),
  }).select("id").single();
  const reservationId = typeof reservation.data?.id === "string" ? reservation.data.id : null;
  if (reservation.error || !reservationId) {
    errors.push(`${subscriber.userId}: 발송 기록 실패 — 보내지 않음 (${reservation.error?.message ?? "id 없음"})`);
    continue;
  }

  // 2) 같은 순간 다른 실행이 같은 구독자를 잡았으면 먼저 기록한 쪽만 보낸다.
  const rivals = await client
    .from("notifications")
    .select("id, created_at")
    .eq("user_id", subscriber.userId)
    .eq("type", "daily_report")
    .in("status", [...DIGEST_DEDUPE_STATUSES])
    .gte("sent_at", startOfDay);
  if (rivals.error) {
    // 경합 여부를 확인하지 못하면 보내지 않고 기록을 지운다(다음 실행이 다시 시도).
    await client.from("notifications").delete().eq("id", reservationId);
    errors.push(`${subscriber.userId}: 발송 기록 확인 실패 — 보내지 않음 (${rivals.error.message})`);
    continue;
  }
  const rivalRows = z.array(z.object({ id: z.string(), created_at: z.string() })).catch([]).parse(rivals.data ?? []);
  if (!isReservationWinner(rivalRows, reservationId)) {
    await client.from("notifications").delete().eq("id", reservationId);
    skipped += 1;
    continue;
  }

  // 3) 보낸다. 실패하면 기록을 지워 다음 실행이 다시 시도하게 한다.
  try {
    await sendEmail(subscriber.email, activeReport.title, buildHtml(subscriber.userId));
  } catch (error) {
    await client.from("notifications").delete().eq("id", reservationId);
    errors.push(`${subscriber.userId}: ${error instanceof Error ? error.message : "unknown"}`);
    continue;
  }
  // sent 로 바꾸지 못해도 sending 인 채로 중복 방지에는 잡힌다.
  await client.from("notifications").update({ status: "sent", sent_at: new Date().toISOString() }).eq("id", reservationId);
  sent += 1;
}

process.stdout.write(`${JSON.stringify({ status: "sent", provider, reportDate, trigger, sentAt: new Date().toISOString(), subscribers: subscribers.length, sent, skipped, errors }, null, 2)}\n`);
if (errors.length && sent === 0) process.exitCode = 1;
