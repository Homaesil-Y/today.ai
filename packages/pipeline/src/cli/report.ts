import { loadWorkspaceEnvironment, meteredClientOptions } from "@ai-trend-radar/collectors";
import { createClient } from "@supabase/supabase-js";
import { publishDailyReport } from "../daily-report";

const env = loadWorkspaceEnvironment();
const url = env.NEXT_PUBLIC_SUPABASE_URL;
const secretKey = env.SUPABASE_SECRET_KEY ?? env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !secretKey) throw new Error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY are required");

const timeZone = env.APP_TIMEZONE ?? "Asia/Seoul";
const client = createClient(url, secretKey, { auth: { persistSession: false, autoRefreshToken: false }, ...meteredClientOptions("report") });

// 가장 최근 채점일의 상위 10건으로 오늘자 리포트를 만든다(읽는 범위의 배경은 daily-report.ts 참고).
const { reportDate, scoreDate, totalPublic, topCount } = await publishDailyReport(client, { now: new Date(), timeZone });

process.stdout.write(`${JSON.stringify({ reportDate, scoreDate, totalPublic, topCount, status: "published" }, null, 2)}\n`);
