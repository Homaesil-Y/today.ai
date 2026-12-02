-- 일간 리포트 메일을 정시(한국 오전 8시)에 보내기 위한 직접 호출.
--
-- 왜: 메일 워크플로(daily-email)는 GitHub 예약 실행에 걸려 있는데, GitHub 예약이 점점 늦어졌다.
--   2026-07 약 1시간 → 09월 약 2시간 → 11월 후반 평균 5.3시간 → 12-01 에는 12.6시간(저녁 8시 35분 도착).
-- GitHub 문서도 예약은 부하가 높으면 늦어지거나 빠진다고 적는다. 반면 API 로 직접 호출(workflow_dispatch)한
-- 실행은 지연 없이 바로 시작한다(2026-10 실측 10건 모두 0초).
--
-- 그래서 Supabase 안의 스케줄러(pg_cron)가 매일 23:00 UTC(한국 08:00)에 GitHub API 를 불러 메일 워크플로를
-- 바로 실행시킨다. GitHub 예약과 "다른 워크플로가 돌 때 보내기"(report:send --if-due)는 예비로 남아 있어,
-- 이쪽이 멈춰도(토큰 만료 등) 메일은 늦게라도 간다. 어느 경로가 먼저 보내든 발송 기록으로 중복을 막는다.
--
-- 메일 워크플로만 호출한다. 수집·분석·뉴스까지 정시로 돌리면 실행 횟수가 늘어 Supabase 전송량이 커진다
-- (그쪽 초안은 202610040001_external_workflow_trigger.sql — 적용하지 않았다).
--
-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- 적용 순서 (1 → 2 → 3)
--
-- 1) GitHub 에서 토큰을 만든다.  https://github.com/settings/personal-access-tokens/new
--      Token name        : today-ai-dispatch (아무 이름)
--      Expiration        : 고를 수 있는 가장 긴 기간
--      Repository access : Only select repositories → Homaesil-Y/today.ai
--      Permissions       : Repository permissions → Actions → Read and write   (이것 하나만)
--    만든 토큰은 그 화면에서만 보인다. 복사해 둔다.
--
-- 2) Supabase SQL Editor 에서 토큰을 Vault(암호화 저장소)에 넣는다. 작은따옴표 안에 토큰을 붙여 넣는다.
--      select vault.create_secret('여기에_토큰', 'github_dispatch_token', 'today.ai 워크플로 호출');
--    토큰을 바꿀 때(만료 후 새로 만들었을 때):
--      select vault.update_secret((select id from vault.secrets where name = 'github_dispatch_token'), '새_토큰');
--
-- 3) 이 파일 전체를 SQL Editor 에서 실행한다(여러 번 실행해도 안전하다).
--
-- 바로 확인하기:
--      select public.dispatch_github_workflow('daily-email.yml');
--    몇 초 뒤
--      select status_code, left(content::text, 200) from net._http_response order by created desc limit 1;
--    status_code 가 204 면 GitHub 이 실행을 접수한 것이다. (401 = 토큰이 틀리거나 만료, 403/404 = 토큰 권한·저장소 선택 오류)
--    오늘 메일을 이미 보냈으면 이 확인 실행은 메일을 다시 보내지 않는다. 아직 안 보낸 날이면 지금 보낸다.
--
-- 상태 보기:  select jobname, schedule, active from cron.job where jobname like 'gh-%';
--             select status, return_message, start_time from cron.job_run_details order by start_time desc limit 5;
-- 되돌리기:   select cron.unschedule('gh-daily-email');
--             drop function if exists public.dispatch_github_workflow(text, jsonb);
-- ─────────────────────────────────────────────────────────────────────────────────────────────

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- 워크플로 하나를 실행시킨다. 토큰은 Vault 에서 꺼내므로 함수 정의나 cron.job 에 남지 않는다.
-- security definer: cron 작업이 함수 소유자 권한으로 Vault 를 읽게 한다.
create or replace function public.dispatch_github_workflow(workflow_file text, inputs jsonb default '{}'::jsonb)
returns bigint
language plpgsql
security definer
set search_path = public, extensions, vault
as $$
declare
  token text;
  request_id bigint;
begin
  -- 정해 둔 워크플로 파일만 부른다(임의 경로를 API 주소에 끼워 넣지 못하게).
  if workflow_file not in ('daily-email.yml', 'scheduled-pipeline.yml', 'hourly-analysis.yml', 'news.yml') then
    raise exception '허용되지 않은 워크플로입니다: %', workflow_file;
  end if;

  select decrypted_secret into token from vault.decrypted_secrets where name = 'github_dispatch_token' limit 1;
  if token is null then
    raise warning 'github_dispatch_token 이 Vault 에 없습니다 — 워크플로 % 를 실행하지 못했습니다', workflow_file;
    return null;
  end if;

  select net.http_post(
    url := 'https://api.github.com/repos/Homaesil-Y/today.ai/actions/workflows/' || workflow_file || '/dispatches',
    body := jsonb_build_object('ref', 'main', 'inputs', coalesce(inputs, '{}'::jsonb)),
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || token,
      'Accept', 'application/vnd.github+json',
      'X-GitHub-Api-Version', '2022-11-28',
      'User-Agent', 'today-ai-pg-cron',
      'Content-Type', 'application/json'
    ),
    timeout_milliseconds := 10000
  ) into request_id;
  return request_id;
end;
$$;

-- API(anon·authenticated·service_role)로는 부를 수 없게 한다. cron 은 함수 소유자(postgres) 권한으로 돈다.
revoke all on function public.dispatch_github_workflow(text, jsonb) from public, anon, authenticated, service_role;

-- 기존 작업이 있으면 지우고 다시 만든다(이 파일을 여러 번 실행해도 안전하도록).
select cron.unschedule(jobname) from cron.job where jobname = 'gh-daily-email';

-- 매일 23:00 UTC = 한국 08:00. pg_cron 의 시각은 UTC 기준이다.
select cron.schedule('gh-daily-email', '0 23 * * *', $$select public.dispatch_github_workflow('daily-email.yml')$$);
