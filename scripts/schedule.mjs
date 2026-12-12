import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { draftUrl } from "../app/lib/cli-draft.ts";

const help = `イベント下書きのURLを出力します。ログイン済みのブラウザで開き、確認して保存してください。
node scripts/schedule.mjs draft <サークルURL> --title 展示 --start 2026-12-12 [--end 2026-12-20] [--venue 会場] [--kind exhibition|other] [--open 10:00 --close 18:00] [--deadline 2026-12-10T17:00]
node scripts/schedule.mjs batch <サークルURL> <下書きのJSON配列ファイルまたは ->`;

try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: Object.fromEntries(["title", "start", "end", "venue", "kind", "open", "close", "deadline"].map(key => [key, { type: "string" }])),
  });
  const [command, circle, file] = positionals;
  if (command === "draft" && positionals.length === 2) {
    console.log(draftUrl(circle, values));
  } else if (command === "batch" && positionals.length === 3 && !Object.keys(values).length) {
    const rows = JSON.parse(readFileSync(file === "-" ? 0 : file, "utf8").replace(/^\uFEFF/, ""));
    if (!Array.isArray(rows) || !rows.length) throw new Error("下書きの配列が必要です。");
    console.log(rows.map(row => draftUrl(circle, row)).join("\n"));
  } else {
    throw new Error(help);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
