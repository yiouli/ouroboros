// What only the source can show: which props, wrappers and copies are left. Prints one CHECK line for each item.
//   static.mjs <jest report of verifyHighlight.tsx, or - when the rows no longer flash>
import { existsSync, readFileSync, readdirSync } from "node:fs";
const files = readdirSync("src", { recursive: true }).filter((f) => /\.tsx?$/.test(f)).map((f) => `src/${f}`);
const code = (f) => readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const sources = new Map(files.map((f) => [f, code(f)]));
const short = (f) => f.replace("src/components/", "");
const say = (id, wrong) => console.log(wrong.length ? `CHECK ${id} fail ${wrong.join("; ").slice(0, 900)}` : `CHECK ${id} pass`);
const LIST = "src/components/SelectionList/", SEARCH = "src/components/Search/SearchList/ListItem/";
// A prop counts as left where a type declares it or an element is given it.
const uses = (prop, skip = () => false) => files.filter((f) => !skip(f) && new RegExp(`\\b${prop}\\??:\\s|\\b${prop}=[{"]`).test(sources.get(f)));

say("flags-removed", [
  ...uses("shouldDisplayRBR").map((f) => `shouldDisplayRBR in ${short(f)}`),
  ...uses("FooterComponent").map((f) => `FooterComponent in ${short(f)}`),
  // The flag on an item stays, by the issue; the one of a whole list goes.
  ...[`${LIST}types.ts`, `${LIST}SelectionListWithSections/types.ts`].filter((f) => /\bshouldShowRightCaret\??:/.test(sources.get(f) ?? "")).map((f) => `a list still takes shouldShowRightCaret in ${short(f)}`),
  ...files.filter((f) => f.startsWith(LIST) && /typeof children === 'function'|\(hovered\??(: boolean)?\) =>/.test(sources.get(f))).map((f) => `render-prop children in ${short(f)}`),
]);
// Text inputs have a prop of the same name.
const input = (f) => /TextInput|NumberWithSymbolForm|DatePicker|MoneyRequestConfirmationList/.test(f) && !f.startsWith(LIST);
say("right-side-prop-removed", uses("rightHandSideComponent", input).map((f) => `rightHandSideComponent in ${short(f)}`));
const GONE = [`${LIST}components/ListCheckbox.tsx`, `${LIST}components/ListRadioButton.tsx`, `${LIST}ListItem/TableListItem.tsx`];
say("dead-wrappers-removed", [
  ...GONE.filter((f) => existsSync(f)).map((f) => `${short(f)} is still there`),
  ...files.filter((f) => /\b(ListCheckbox|ListRadioButton)\b/.test(sources.get(f)) && !GONE.includes(f)).map((f) => `${short(f)} still uses them`),
]);

const report = process.argv[2] !== "-" && existsSync(process.argv[2]) ? JSON.parse(readFileSync(process.argv[2], "utf8")) : null;
const flash = (title) => {
  if (process.argv[2] === "-") return [];
  const t = report?.testResults.flatMap((r) => r.assertionResults).find((r) => r.title === title);
  return t?.status === "passed" ? [] : [`the rows no longer flash as before: ${(t?.failureMessages[0] ?? report?.testResults[0]?.message ?? "the test run crashed").replace(/\u001b\[[0-9;]*m/g, "").replace(/\s+/g, " ").slice(0, 600)}`];
};
const own = (rows) => rows.map((r) => `${SEARCH}${r}.tsx`).filter((f) => /\buseAnimatedHighlightStyle\(/.test(sources.get(f) ?? "")).map((f) => `${short(f)} still sets up the animation itself`);
say("highlight-task-chat", [...own(["TaskListItem", "ChatListItem"]), ...flash("task-chat")]);
say("highlight-expense-rows", [...own(["TransactionListItem/TransactionListItemWide", "TransactionListItem/TransactionListItemNarrow", "TransactionGroupListItem", "ExpenseReportListItem"]), ...flash("expense")]);
