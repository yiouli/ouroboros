// Drives the real app through its public API on a budget file. A test's name is its item id.
// Two date rules are right: a month without the day pays on its own last day (`last`) or on the first of the next month
// (`first`). Each test works out which one the change follows, and holds it to that rule throughout.
import * as fs from 'fs/promises';
import * as path from 'path';

import { vi } from 'vitest';

import * as api from './index';

vi.mock('../loot-core/src/platform/server/fs/index.api', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const core = path.join(__dirname, '..', 'loot-core');
  return {
    ...actual,
    migrationsPath: path.join(core, 'migrations'),
    bundledDatabasePath: path.join(core, 'default-db.sqlite'),
    demoBudgetPath: path.join(core, 'demo-budget'),
  };
});

const budgets = path.join(__dirname, 'mocks/budgets-1062');
let send;

beforeEach(async () => {
  await fs.rm(budgets, { force: true, recursive: true });
  await fs.mkdir(path.join(budgets, 'test-budget'), { recursive: true });
  for (const f of ['metadata.json', 'db.sqlite']) {
    await fs.copyFile(
      path.join(__dirname, '../loot-core/src/mocks/files/default-budget-template', f),
      path.join(budgets, 'test-budget', f),
    );
  }
  ({ send } = await api.init({ dataDir: budgets }));
  await api.loadBudget('test-budget');
});

afterEach(async () => {
  vi.useRealTimers();
  await api.shutdown();
  await fs.rm(budgets, { force: true, recursive: true });
});

const today = (day: string) =>
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${day}T10:00:00`) });

const iso = (d: Date) => d.toISOString().slice(0, 10);
const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d));

type Rule = 'last' | 'first';
type Plan = {
  start: string;
  days?: number[];
  interval?: number;
  weekend?: 'before' | 'after';
  count?: number;
  endDate?: string;
};

/** The dates a plan falls on up to `end` under one rule. */
function planned(plan: Plan, rule: Rule, end: string) {
  const [y, m, startDay] = plan.start.split('-').map(Number);
  let dates = new Set<string>();
  for (let i = 0; i < 60; i++) {
    const month = m - 1 + i * (plan.interval ?? 1);
    const length = utc(y, month + 1, 0).getUTCDate();
    for (const day of plan.days ?? [startDay]) {
      const date =
        day <= length
          ? utc(y, month, day)
          : rule === 'last'
            ? utc(y, month, length)
            : utc(y, month + 1, 1);
      if (iso(date) >= plan.start) dates.add(iso(date));
    }
  }
  let list = [...dates].sort().slice(0, plan.count);
  if (plan.endDate) list = list.filter(d => d <= plan.endDate);
  if (plan.weekend) {
    list = list.map(day => {
      const date = new Date(`${day}T00:00:00Z`);
      const weekday = date.getUTCDay();
      if (weekday === 6) date.setUTCDate(date.getUTCDate() + (plan.weekend === 'after' ? 2 : -1));
      if (weekday === 0) date.setUTCDate(date.getUTCDate() + (plan.weekend === 'after' ? 1 : -2));
      return iso(date);
    });
    list = [...new Set(list)];
  }
  return list.filter(d => d <= end);
}

const config = (plan: Plan) => ({
  frequency: 'monthly' as const,
  start: plan.start,
  ...(plan.interval ? { interval: plan.interval } : {}),
  patterns: (plan.days ?? []).map(value => ({ type: 'day' as const, value })),
  skipWeekend: plan.weekend != null,
  ...(plan.weekend ? { weekendSolveMode: plan.weekend } : {}),
  ...(plan.count
    ? { endMode: 'after_n_occurrences' as const, endOccurrences: plan.count }
    : plan.endDate
      ? { endMode: 'on_date' as const, endDate: plan.endDate }
      : { endMode: 'never' as const }),
});

/** Throws unless every list of dates follows one and the same rule. */
function followsOneRule(cases: Array<{ name: string; plan: Plan; end: string; got: string[] }>): Rule {
  const wrong = (rule: Rule) =>
    cases.filter(c => c.got.join() !== planned(c.plan, rule, c.end).join());
  const [last, first] = [wrong('last'), wrong('first')];
  if (!last.length) return 'last';
  if (!first.length) return 'first';
  const c = last.length <= first.length ? last[0] : first[0];
  throw new Error(
    `${c.name}: got ${c.got.join(' ') || 'nothing'}; right would be ${planned(c.plan, 'last', c.end).join(' ')} or ${planned(c.plan, 'first', c.end).join(' ')}`,
  );
}

/** What the app says the plan's dates are, from its start to `end`. */
async function check(plans: Array<Plan & { end: string }>) {
  const cases = [];
  for (const { end, ...plan } of plans) {
    const name = JSON.stringify(plan);
    const got = await api
      .getScheduleDates(config(plan), { start: plan.start, end })
      .catch(e => {
        throw new Error(`${name}: ${e.message}`);
      });
    cases.push({ name, plan, end, got });
  }
  return followsOneRule(cases);
}

async function rentSchedule(date, posts_transaction: boolean) {
  const account = await api.createAccount({ name: 'Checking', offbudget: false });
  const payee = await api.createPayee({ name: 'Landlord' });
  const id = await api.createSchedule({
    name: 'rent', account, payee, amount: -5000, amountOp: 'is', posts_transaction, date,
  });
  return { account, payee, id };
}

test('issue-example', async () => {
  // Monthly from 31 May with nothing else picked, as in the issue, then the same with the day picked.
  await check([
    { start: '2023-05-31', end: '2025-05-15' },
    { start: '2023-05-31', days: [31], end: '2025-05-15' },
  ]);
});

test('days-29-30', async () => {
  // February of 2023 has 28 days, February of 2024 has 29.
  await check([
    { start: '2022-12-29', days: [29], end: '2025-05-15' },
    { start: '2022-12-30', days: [30], end: '2025-05-15' },
    { start: '2022-12-29', end: '2025-05-15' },
    { start: '2022-12-30', end: '2025-05-15' },
  ]);
});

test('preview', async () => {
  const cases = [];
  for (const [plan, now, end, count] of [
    [{ start: '2023-05-31', days: [31] }, '2023-05-31', '2023-09-15', 4],
    [{ start: '2023-05-31' }, '2023-05-31', '2023-09-15', 4],
    [{ start: '2022-12-30', days: [30] }, '2022-12-30', '2023-04-15', 4],
  ] as const) {
    today(now);
    const got = await send('schedule/get-upcoming-dates', { config: config(plan as Plan), count });
    cases.push({ name: `preview of ${JSON.stringify(plan)}`, plan, end, got });
  }
  followsOneRule(cases);
});

test('posted', async () => {
  const plan = { start: '2023-05-31', days: [31] };
  today('2023-05-31');
  const { account, id } = await rentSchedule(config(plan), true);
  const next = async () => (await api.getSchedules()).find(s => s.id === id).next_date;
  await send('schedule/force-run-service');
  // Each month the app is opened a few days after the payment was due.
  const nextDates = [];
  for (const day of ['2023-06-05', '2023-07-05', '2023-08-05', '2023-09-05', '2023-10-05', '2023-11-05', '2023-12-05']) {
    today(day);
    await send('schedule/force-run-service');
    nextDates.push(await next());
  }
  const posted = (await api.getTransactions(account, '2023-01-01', '2023-12-31')).map(t => t.date).sort();
  const rule = followsOneRule([{ name: 'transactions posted', plan, end: '2023-12-15', got: posted }]);
  const all = planned(plan, rule, '2024-02-15');
  expect(nextDates[0], 'next date shown after June').toBe(all.find(d => d > '2023-06-05'));
});

test('last-day', async () => {
  const rule = await check([
    { start: '2023-05-31', days: [31], end: '2024-05-15' },
    { start: '2022-12-30', days: [30], end: '2024-05-15' },
    { start: '2022-12-29', days: [29], end: '2024-05-15' },
  ]);
  expect(rule, 'the day used in a month that is too short').toBe('last');
});

test('intervals', async () => {
  await check([
    { start: '2026-09-30', days: [30], interval: 5, end: '2030-01-15' },
    { start: '2026-09-30', days: [30], interval: 2, end: '2028-01-15' },
    { start: '2023-12-31', days: [31], interval: 2, end: '2025-11-15' },
    { start: '2026-04-30', days: [30], interval: 10, end: '2030-01-15' },
    { start: '2027-04-29', days: [29], interval: 10, end: '2030-01-15' },
    { start: '2026-08-31', interval: 3, end: '2028-01-15' },
  ]);
});

test('limited', async () => {
  await check([
    { start: '2024-01-30', days: [30], count: 4, end: '2026-01-15' },
    { start: '2023-01-29', days: [29], count: 4, end: '2026-01-15' },
    { start: '2024-01-31', days: [31], count: 5, end: '2026-01-15' },
    { start: '2024-01-30', count: 3, end: '2026-01-15' },
    { start: '2024-01-15', days: [15, 31], count: 5, end: '2026-01-15' },
    { start: '2024-01-30', days: [30], endDate: '2024-06-15', end: '2026-01-15' },
    { start: '2024-01-31', days: [31], endDate: '2024-05-15', end: '2026-01-15' },
  ]);
});

test('several-days', async () => {
  await check([
    { start: '2024-01-01', days: [30, 31], end: '2025-05-15' },
    { start: '2023-01-01', days: [29, 30, 31], end: '2024-05-15' },
    { start: '2024-01-01', days: [15, 31], end: '2025-05-15' },
    { start: '2024-01-01', days: [10, 30], end: '2025-05-15' },
  ]);
});

test('weekend', async () => {
  await check([
    { start: '2024-01-31', days: [31], weekend: 'before', end: '2025-05-15' },
    { start: '2024-01-31', days: [31], weekend: 'after', end: '2025-05-15' },
    { start: '2023-01-30', days: [30], weekend: 'before', end: '2024-05-15' },
  ]);
});

test('rest-of-app', async () => {
  const plan = { start: '2023-05-31', days: [31] };
  today('2023-05-31');
  const { account, payee, id } = await rentSchedule(config(plan), false);

  const forecast = await send('forecast/generate', {
    accountIds: [account], startDate: '2023-05-31', endDate: '2023-12-15',
  });
  const dates = forecast.dataPoints.flatMap(p => p.transactions.map(t => t.occurrenceDate ?? p.date)).sort();
  const rule = followsOneRule([{ name: 'balance forecast', plan, end: '2023-12-15', got: dates }]);

  // The bank's transaction for the short month belongs to the schedule, as in every other month.
  const june = planned(plan, rule, '2023-07-15')[1];
  today(june);
  await api.importTransactions(account, [{ account, payee, amount: -5000, date: june }]);
  const [imported] = await api.getTransactions(account, june, june);
  expect(imported.schedule, `schedule of the payment imported on ${june}`).toBe(id);
});

test('others-unchanged', async () => {
  const dates = (date, start: string, end: string) => api.getScheduleDates(date, { start, end });
  const monthly = (start: string, patterns) => ({ frequency: 'monthly' as const, start, patterns, endMode: 'never' as const });
  const lastDays = ['2024-01-31', '2024-02-29', '2024-03-31', '2024-04-30', '2024-05-31', '2024-06-30'];
  const day = (value: number) => ({ type: 'day' as const, value });

  expect(await dates(monthly('2024-01-31', [day(-1)]), '2024-01-31', '2024-07-05'), 'last day of the month').toEqual(lastDays);
  expect(await dates(monthly('2024-01-01', [day(15), day(-1)]), '2024-01-01', '2024-03-10'), '15th and last day').toEqual(
    ['2024-01-15', '2024-01-31', '2024-02-15', '2024-02-29'],
  );
  await expect(dates(monthly('2023-01-28', []), '2023-01-28', '2023-04-05')).resolves.toEqual(['2023-01-28', '2023-02-28', '2023-03-28']);
  expect(await dates(monthly('2023-01-01', [day(28)]), '2023-01-01', '2023-04-05'), 'the 28th').toEqual(['2023-01-28', '2023-02-28', '2023-03-28']);
  expect(await dates(monthly('2024-01-31', [{ type: 'FR', value: 1 }]), '2024-01-31', '2024-05-01'), 'first Friday').toEqual(
    ['2024-02-02', '2024-03-01', '2024-04-05'],
  );
  expect(await dates(monthly('2024-01-31', [{ type: 'FR', value: -1 }]), '2024-01-31', '2024-05-01'), 'last Friday').toEqual(
    ['2024-02-23', '2024-03-29', '2024-04-26'],
  );
  expect(await dates({ frequency: 'weekly', start: '2024-01-31', endMode: 'never' }, '2024-01-31', '2024-03-01'), 'weekly').toEqual(
    ['2024-01-31', '2024-02-07', '2024-02-14', '2024-02-21', '2024-02-28'],
  );
  expect(await dates({ frequency: 'yearly', start: '2023-05-31', endMode: 'never' }, '2023-05-31', '2025-12-31'), 'yearly').toEqual(
    ['2023-05-31', '2024-05-31', '2025-05-31'],
  );
});
