// Run after "pnpm install --frozen-lockfile" in apps/desktop.
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ts = createRequire(new URL("../apps/desktop/package.json", import.meta.url))("typescript");
const root = new URL("../", import.meta.url);
const read = (file) => readFileSync(new URL(file, root), "utf8");
const json = (file) => JSON.parse(read(file));
const langs = Object.keys(json("shared/languages.json"));
const translated = langs.filter((l) => l !== "ru");
const errors = [];
const lists = [];
const words = (s) => (s.match(/\{\d+\}/g) ?? []).sort().join();
const fail = (path, message) => errors.push(path + " — " + message);

function keys(file, expected, actual) {
  const absent = expected.filter((key) => !actual.includes(key));
  const unknown = actual.filter((key) => !expected.includes(key));
  if (absent.length) fail(file, "missing " + absent.join(", "));
  if (unknown.length) fail(file, "unexpected " + unknown.join(", "));
}

function check(path, base, current, lang) {
  keys(path, Object.keys(base), Object.keys(current));
  for (const [id, value] of Object.entries(current)) {
    if (typeof value !== "string" || !value.trim() || /[\u0000-\u0008\u000b-\u001f\ufffd]/.test(value)) {
      fail(path, "invalid text for " + id);
      continue;
    }
    if (Object.hasOwn(base, id) && words(base[id]) !== words(value))
      fail(path, "placeholders changed in " + id);
    if (!["ru", "uk"].includes(lang) && /[А-Яа-яЁё]/u.test(value))
      fail(path, "unexpected Cyrillic in " + id);
  }
}

function files(dir, match) {
  return readdirSync(new URL(dir + "/", root), { recursive: true, withFileTypes: true })
    .filter(
      (entry) => entry.isFile() && match.test(entry.name) && !/\.test\.|^tests\.rs$/.test(entry.name),
    )
    .map((entry) =>
      (entry.parentPath.slice(fileURLToPath(root).length) + "/" + entry.name).replaceAll("\\", "/"),
    );
}

{
  const app = "desktop";
  const folder = "apps/" + app + "/src";
  const path = folder + "/locales/";
  keys(
    path,
    translated.map((lang) => lang + ".json"),
    readdirSync(new URL(path, root)),
  );
  const catalog = json(path + "en.json");
  const source = Object.fromEntries(Object.keys(catalog).map((id) => [id, id]));
  for (const lang of translated) {
    const file = path + lang + ".json";
    if (!readdirSync(new URL(path, root)).includes(lang + ".json")) continue;
    check(file, source, json(file), lang);
  }
  for (const file of files(folder, /\.tsx?$/)) {
    const ast = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
    function walk(node) {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "tr"
      ) {
        const [message, ...args] = node.arguments;
        if (message && ts.isStringLiteralLike(message)) {
          const id = message.text;
          if (!Object.hasOwn(catalog, id)) fail(file, "no translation for " + id);
          if (!args.some(ts.isSpreadElement)) {
            const count =
              Math.max(-1, ...Array.from(id.matchAll(/\{(\d+)\}/g), (m) => Number(m[1]))) + 1;
            if (count !== args.length) fail(file, "wrong argument count in " + id);
          }
        }
      }
      ts.forEachChild(node, walk);
    }
    walk(ast);
  }
  lists.push(app + " " + Object.keys(catalog).length);
}

const native = "apps/desktop/src-tauri/src";
const dialogs = json(native + "/dialogs.json");
keys("native dialogs", langs, Object.keys(dialogs));
const titles = {};
const nativeCatalog = json("apps/desktop/src/locales/en.json");
for (const file of [native, "crates/ssh/src", "crates/storage/src"].flatMap((dir) =>
  files(dir, /\.rs$/),
)) {
  const source = read(file).split(/#\[cfg\(test\)\]\s+mod tests\s*\{/)[0];
  for (const [, title] of source.matchAll(/localization::title\(\s*"([^"]+)"/g)) titles[title] = title;
  for (const [, literal] of source.matchAll(/"([^"\n]*[А-Яа-яЁё][^"\n]*)"/g)) {
    let arg = 0;
    const id = literal.replace(/\{[^{}]*\}/g, () => "{" + arg++ + "}");
    if (!Object.hasOwn(titles, id) && !Object.hasOwn(nativeCatalog, id))
      fail(file, "missing native message " + id);
  }
}
for (const lang of translated) check("native dialogs " + lang, titles, dialogs[lang] ?? {}, lang);
lists.push("native dialogs " + Object.keys(titles).length);

if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
} else {
  console.log(langs.length + " languages checked · " + lists.join(" · "));
}
