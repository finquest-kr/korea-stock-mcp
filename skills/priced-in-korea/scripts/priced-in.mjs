#!/usr/bin/env node
// 지금 주가는 앞으로 몇 % 성장을 전제로 하나 (역DCF)
// 자료: FinQuest 국내 주식 MCP 공개판. 인증키와 설치할 패키지가 없다.
import { pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";

const ENDPOINT = process.env.FINQUEST_KR_MCP ?? "https://mcp.finquest.space/public/mcp";

// ---------- 계산 ----------

/** 해마다 g 로 n 년 늘고 그 뒤로는 terminal 로 늘어나는 현금흐름의 지금 가치. */
export function presentValue(base, g, { rate, terminal, years }) {
  let pv = 0;
  let cash = base;
  for (let t = 1; t <= years; t++) {
    cash *= 1 + g;
    pv += cash / (1 + rate) ** t;
  }
  return pv + (cash * (1 + terminal)) / (rate - terminal) / (1 + rate) ** years;
}

/** 지금 가치가 시가총액과 같아지는 연 성장률. 답이 없으면 null. */
export function impliedGrowth(marketCap, base, assumptions) {
  if (!(marketCap > 0) || !(base > 0)) return null;
  let lo = -0.9;
  let hi = 3;
  if (presentValue(base, lo, assumptions) > marketCap || presentValue(base, hi, assumptions) < marketCap) return null;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (presentValue(base, mid, assumptions) < marketCap) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

// ---------- 서버가 준 표 읽기 ----------

const UNITS = { 조: 1e12, 억: 1e8, 만: 1e4 };

/** "16조 402억‡" -> 1.60402e13, "-720억" -> -7.2e10, "기록 없음" -> null. 원화가 아니면 null. */
export function parseWon(cell) {
  const text = cell.replace(/\(.*?\)/g, "").replace(/[‡†§※,]/g, "").trim();
  if (!/^-?\d[\d.조억만\s]*원?$/.test(text) || !/[조억만원]/.test(text)) return text === "0" ? 0 : null;
  let sum = 0;
  for (const [, n, unit] of text.matchAll(/(\d+(?:\.\d+)?)\s*([조억만])?/g)) sum += Number(n) * (UNITS[unit] ?? 1);
  return text.startsWith("-") ? -sum : sum;
}

/** heading 다음에 처음 나오는 표. */
export function parseTable(text, heading) {
  const start = text.indexOf(heading);
  if (start < 0) return null;
  const lines = text.slice(start).split("\n");
  const first = lines.findIndex((l) => l.startsWith("|"));
  if (first < 0) return null;
  const split = (l) => l.split("|").slice(1, -1).map((c) => c.trim());
  const rows = new Map();
  for (const line of lines.slice(first + 2)) {
    if (!line.startsWith("|")) break;
    const [label, ...cells] = split(line);
    rows.set(label.replace(/[†‡§]/g, ""), cells);
  }
  return { columns: split(lines[first]).slice(1), rows };
}

const row = (table, prefix) => [...(table?.rows ?? [])].find(([label]) => label.startsWith(prefix))?.[1];

function monthIndex(column) {
  const [, year, month, quarter] = column.match(/^(\d{4})(?:\.(\d{2})|Q([1-4]))/) ?? [];
  return year ? Number(year) * 12 + (month ? Number(month) : Number(quarter) * 3) : NaN;
}

/** 최근 네 분기 합. 하나라도 비었거나 이어지지 않으면 null. */
export function lastFourQuarters(table, prefix) {
  const cells = row(table, prefix)?.slice(-4).map(parseWon);
  if (cells?.length !== 4 || cells.includes(null)) return null;
  const months = table.columns.slice(-4).map(monthIndex);
  if (!months.every((m, i) => i === 0 || Math.abs(m - months[i - 1] - 3) <= 1)) return null;
  return cells.reduce((a, b) => a + b, 0);
}

export function readCompany(income, cashFlow) {
  const head = income.match(/^# (.+?)\((\w{6})\)/m);
  if (!head) return null;
  const quarterly = parseTable(income, "분기 재무");
  const annual = parseTable(income, "연간 재무");
  const cash = parseTable(cashFlow, "분기 재무");
  const lastQuarter = quarterly?.columns.at(-1) ?? null;
  const revenue = row(annual, "매출액")?.map(parseWon) ?? [];
  const from = revenue.at(-4);
  const to = revenue.at(-1);
  return {
    name: head[1].trim(),
    code: head[2],
    lastQuarter,
    financial: /금융업/.test(cashFlow),
    // 현금흐름표가 손익보다 한 분기 늦으면 기간이 섞이므로 쓰지 않는다.
    freeCashFlow: cash?.columns.at(-1) === lastQuarter ? lastFourQuarters(cash, "FCF") : null,
    // 지배주주 줄이 있는데 비어 있으면 당기순이익으로 대신하지 않는다. 지주회사는 둘이 크게 다르다.
    netIncome: lastFourQuarters(quarterly, row(quarterly, "지배주주 순이익") ? "지배주주 순이익" : "당기순이익"),
    revenueGrowth3y: from > 0 && to > 0 ? (to / from) ** (1 / 3) - 1 : null,
  };
}

/** compare 답에서 종목코드별 시가총액(우선주 포함)과 종가 기준일. */
export function readMarketCaps(text) {
  const table = parseTable(text, "| 지표");
  const cells = row(table, "시가총액(우선주 포함)") ?? [];
  const caps = new Map();
  table?.columns.forEach((c, i) => {
    const code = c.match(/\((\w{6})\)$/)?.[1];
    const value = Number(cells[i]?.replace(/,/g, ""));
    if (code && value > 0) caps.set(code, value * 1e8);
  });
  return { asOf: text.match(/기준일 (\d{4}-\d{2}-\d{2})/)?.[1] ?? null, caps };
}

// ---------- MCP ----------

export async function connect(endpoint = ENDPOINT) {
  let session;
  let id = 0;
  const send = async (method, params, notify = false) => {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(session ? { "mcp-session-id": session } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...(notify ? {} : { id: ++id }), method, params }),
    });
    session = res.headers.get("mcp-session-id") ?? session;
    const text = await res.text();
    if (notify) return null;
    if (!res.ok) throw new Error(`${endpoint} 응답 ${res.status}`);
    const message = JSON.parse(text.match(/^data: (.*)$/m)?.[1] ?? text);
    if (message.error) throw new Error(message.error.message);
    return message.result;
  };
  await send("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "priced-in-korea", version: "1.0.0" },
  });
  await send("notifications/initialized", {}, true);
  return async (name, args) => {
    const result = await send("tools/call", { name, arguments: args });
    return result.content.map((c) => c.text ?? "").join("\n");
  };
}

/** 이름이나 종목코드 목록 -> { companies, missing } */
export async function lookUp(call, stocks) {
  const companies = [];
  const missing = [];
  for (const stock of stocks) {
    const [income, cashFlow] = await Promise.all([
      call("financials", { stock, freq: "both", years: 5 }),
      call("financials", { stock, freq: "Q", statement: "CF", years: 2 }),
    ]);
    const company = readCompany(income, cashFlow);
    if (!company) missing.push(stock);
    else if (!companies.some((c) => c.code === company.code)) companies.push(company);
  }
  for (let i = 0; i < companies.length; i += 10) {
    const codes = companies.slice(i, i + 10).map((c) => c.code);
    // compare 는 두 종목 이상이어야 답한다.
    if (codes.length === 1) codes.push(codes[0] === "005930" ? "000660" : "005930");
    const { asOf, caps } = readMarketCaps(await call("compare", { stocks: codes, columns: ["mcap_total"] }));
    for (const c of companies.slice(i, i + 10)) Object.assign(c, { asOf, marketCap: caps.get(c.code) ?? null });
  }
  return { companies, missing };
}

// ---------- 출력 ----------

const won = (v) => {
  if (v === null) return "없음";
  const abs = Math.abs(v);
  const text = abs >= 1e13 ? `${Math.round(abs / 1e12).toLocaleString("en-US")}조` : abs >= 1e12 ? `${(abs / 1e12).toFixed(1)}조` : `${Math.round(abs / 1e8).toLocaleString("en-US")}억`;
  return (v < 0 ? "-" : "") + text;
};
const percent = (v) => (v === null ? "없음" : `${(v * 100).toFixed(1)}%`);

export function summarize(company, assumptions) {
  const notes = [];
  const onCash = company.financial ? null : impliedGrowth(company.marketCap, company.freeCashFlow, assumptions);
  const onEarnings = impliedGrowth(company.marketCap, company.netIncome, assumptions);
  if (company.marketCap === null) notes.push("시가총액이 없습니다");
  if (company.financial) notes.push("금융회사라 잉여현금흐름은 쓰지 않습니다. 순이익 기준으로 보세요");
  else if (company.freeCashFlow === null) notes.push("잉여현금흐름이 최근 네 분기 이어서 있지 않습니다");
  else if (company.freeCashFlow <= 0) notes.push(`잉여현금흐름이 적자입니다(${won(company.freeCashFlow)})`);
  if (company.netIncome === null) notes.push("순이익이 최근 네 분기 이어서 있지 않습니다");
  else if (company.netIncome <= 0) notes.push(`순이익이 적자입니다(${won(company.netIncome)})`);
  return { ...company, impliedGrowthOnEarnings: onEarnings, impliedGrowthOnFreeCashFlow: onCash, notes };
}

/** 한글은 터미널에서 두 칸을 차지한다. */
const columns = (s) => [...s].reduce((n, ch) => n + (/[\u1100-\u11ff\u3000-\u9fff\uac00-\ud7af\uff00-\uff60]/.test(ch) ? 2 : 1), 0);
const pad = (s, width, left) => (left ? s + " ".repeat(width - columns(s)) : " ".repeat(width - columns(s)) + s);

export function render(results, { rate, terminal, years }) {
  const header = ["", "시가총액", "순이익(4분기)", "반영된 성장(순이익)", "잉여현금(4분기)", "반영된 성장(현금)", "지난 3년 매출"];
  const body = results.map((r) => [
    r.name,
    won(r.marketCap),
    won(r.netIncome),
    r.impliedGrowthOnEarnings === null ? "없음" : `연 ${percent(r.impliedGrowthOnEarnings)}`,
    r.financial ? "없음" : won(r.freeCashFlow),
    r.impliedGrowthOnFreeCashFlow === null ? "없음" : `연 ${percent(r.impliedGrowthOnFreeCashFlow)}`,
    r.revenueGrowth3y === null ? "없음" : `연 ${percent(r.revenueGrowth3y)}`,
  ]);
  const width = header.map((h, i) => Math.max(columns(h), ...body.map((b) => columns(b[i]))));
  const line = (cells) => cells.map((c, i) => pad(c, width[i], i === 0)).join("  ").trimEnd();
  const out = [line(header), line(width.map((w) => "-".repeat(w))), ...body.map(line), ""];
  out.push(`반영된 성장: 순이익이나 잉여현금흐름이 앞으로 ${years}년 동안 해마다 이 비율로 변하면 지금 시가총액이 나옵니다.`);
  out.push(`요구수익률 ${percent(rate)}, ${years}년 뒤 성장률 ${percent(terminal)} 기준. 시가총액은 우선주를 포함합니다.`);
  for (const r of results) for (const n of r.notes) out.push(`${r.name}: ${n}`);
  out.push(`${[...new Set(results.map((r) => r.asOf).filter(Boolean))].join(", ")} 종가. 출처: DART, 금융위원회`);
  return out.join("\n");
}

const USAGE = `사용법: priced-in 종목 [종목 ...] [옵션]   (종목명이나 6자리 코드)

  --rate 10       요구수익률, 연 %
  --terminal 3    예측 기간 뒤의 성장률, 연 %
  --years 10      예측 기간, 년
  --json          JSON 으로 출력`;

export function parseArgs(argv) {
  const options = { rate: 10, terminal: 3, years: 10, json: false, stocks: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") options.json = true;
    else if (["--rate", "--terminal", "--years"].includes(a)) {
      const v = Number(argv[++i]);
      if (!Number.isFinite(v)) throw new Error(`${a} 뒤에 숫자가 필요합니다`);
      options[a.slice(2)] = v;
    } else if (a.startsWith("-")) throw new Error(`모르는 옵션: ${a}`);
    else options.stocks.push(a);
  }
  if (options.rate <= options.terminal) throw new Error("--rate 는 --terminal 보다 커야 합니다");
  if (!Number.isInteger(options.years) || options.years < 1 || options.years > 50) throw new Error("--years 는 1~50 입니다");
  return options;
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv.includes("--help") || argv.includes("-h")) return console.log(USAGE);
  const options = parseArgs(argv);
  if (!options.stocks.length) throw new Error("종목을 하나 이상 적으세요");
  const assumptions = { rate: options.rate / 100, terminal: options.terminal / 100, years: options.years };
  const { companies, missing } = await lookUp(await connect(), options.stocks);
  for (const stock of missing) {
    console.error(`${stock}: 찾을 수 없습니다`);
    process.exitCode = 1;
  }
  if (!companies.length) return;
  const results = companies.map((c) => summarize(c, assumptions));
  console.log(options.json ? JSON.stringify({ assumptions, results }, null, 2) : render(results, assumptions));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
}
