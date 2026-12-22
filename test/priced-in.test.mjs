import assert from "node:assert/strict";
import { test } from "node:test";
import {
  impliedGrowth, lastFourQuarters, parseArgs, parseTable, parseWon, presentValue, readCompany, readMarketCaps, render, summarize,
} from "../skills/priced-in-korea/scripts/priced-in.mjs";

const A = { rate: 0.1, terminal: 0.03, years: 10 };

test("금액 칸 읽기", () => {
  assert.equal(parseWon("16조 402억‡"), 1.60402e13);
  assert.equal(parseWon("-720억"), -7.2e10);
  assert.equal(parseWon("57.1억"), 5.71e9);
  assert.equal(parseWon("33,000,000원"), 3.3e7);
  for (const cell of ["기록 없음", "보류", "해당 없음", "", "12억 위안", "13.9%", "120"]) assert.equal(parseWon(cell), null, cell);
});

test("성장률이 일정하면 고든 식과 같다", () => {
  assert.ok(Math.abs(presentValue(100, 0.03, A) - (100 * 1.03) / 0.07) < 1e-6);
});

test("반영된 성장률은 현재 가치 계산을 되돌린다", () => {
  for (const g of [-0.2, 0, 0.089, 0.5]) assert.ok(Math.abs(impliedGrowth(presentValue(50, g, A), 50, A) - g) < 1e-9);
  assert.equal(impliedGrowth(1e12, -5, A), null);
  assert.equal(impliedGrowth(null, 5, A), null);
});

const table = (columns, cells) =>
  parseTable(`분기 재무\n| 항목 | ${columns.join(" | ")} |\n| --- |\n| FCF(영업CF)† | ${cells.join(" | ")} |\n`, "분기 재무");

test("네 분기가 모두 있고 이어져야 더한다", () => {
  const four = ["1억", "2억", "3억", "4억"];
  assert.equal(lastFourQuarters(table(["2025Q4", "2026Q1", "2026Q2", "2026Q3"], four), "FCF"), 1e9);
  assert.equal(lastFourQuarters(table(["2025Q3", "2026Q1", "2026Q2", "2026Q3"], four), "FCF"), null);
  assert.equal(lastFourQuarters(table(["2025Q4", "2026Q1", "2026Q2", "2026Q3"], ["1억", "보류", "3억", "4억"]), "FCF"), null);
});

const income = (controlling = "10억 | 10억 | 10억 | 10억") => `# 가나다(123456) 연간 재무 (연결)
| 항목 | FY2022 | FY2023 | FY2024 | FY2025 |
| --- | ---: | ---: | ---: | ---: |
| 매출액 | 100억 | 120억 | 150억 | 200억 |

# 가나다(123456) 분기 재무 (연결)
| 항목 | 2025Q4 | 2026Q1 | 2026Q2 | 2026Q3 |
| --- | ---: | ---: | ---: | ---: |
| 당기순이익 | 30억 | 30억 | 30억 | 30억 |
| 지배주주 순이익 | ${controlling} |`;
const cashFlow = (last = "2026Q3", extra = "") => `# 가나다(123456) 분기 재무 (연결)
| 항목 | 2025Q4 | 2026Q1 | 2026Q2 | ${last} |
| --- | ---: | ---: | ---: | ---: |
| FCF(영업CF − 설비투자 합계)† | 8억 | 8억 | 8억 | 8억 |
${extra}`;
const withCap = (c) => ({ ...c, marketCap: 1e11, asOf: "2026-12-18" });

test("회사 읽기", () => {
  const c = readCompany(income(), cashFlow());
  assert.equal(c.code, "123456");
  assert.equal(c.netIncome, 4e9);
  assert.equal(c.freeCashFlow, 3.2e9);
  assert.ok(Math.abs(c.revenueGrowth3y - (2 ** (1 / 3) - 1)) < 1e-12);
  assert.equal(readCompany("오류(NOT_FOUND): 종목을 찾을 수 없습니다", ""), null);
});

test("지배주주 순이익이 비면 당기순이익으로 대신하지 않는다", () => {
  assert.equal(readCompany(income("10억 | 보류 | 10억 | 10억"), cashFlow()).netIncome, null);
});

test("현금흐름표가 다른 분기에서 끝나면 쓰지 않는다", () => {
  assert.equal(readCompany(income(), cashFlow("2026Q4")).freeCashFlow, null);
});

test("시가총액은 우선주 포함 값을 종목코드로 찾는다", () => {
  const { asOf, caps } = readMarketCaps(`기준일 2026-12-18 종가

| 지표 | 삼성전자(005930) | 삼성전기(009150) |
| --- | ---: | ---: |
| 시가총액(억원) | 10,412,222 | 729,757 |
| 시가총액(우선주 포함)(억원) | 11,635,838 |  |`);
  assert.equal(asOf, "2026-12-18");
  assert.equal(caps.get("005930"), 1.1635838e15);
  assert.equal(caps.has("009150"), false);
});

test("금융회사는 순이익 기준만 낸다", () => {
  const r = summarize(withCap(readCompany(income(), cashFlow("2026Q3", "금융업의 영업활동현금흐름은 뜻이 다름"))), A);
  assert.equal(r.impliedGrowthOnFreeCashFlow, null);
  assert.ok(r.impliedGrowthOnEarnings > 0);
  assert.match(render([r], A), /금융회사라/);
});

test("옵션", () => {
  assert.deepEqual(parseArgs(["삼성전자", "--rate", "8"]).stocks, ["삼성전자"]);
  assert.throws(() => parseArgs(["삼성전자", "--rate", "3"]));
  assert.throws(() => parseArgs(["삼성전자", "--nope"]));
});
