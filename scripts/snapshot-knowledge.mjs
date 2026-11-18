// Run from the DS project whose knowledge is moving, with that operator's identity.
import { execFileSync } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

const destination = process.argv[2];
if (!destination) throw new Error("Specify a new private knowledge directory.");
const readContext = (command) =>
  JSON.parse(
    execFileSync("dunkingsheep", ["--json", "context", command], {
      encoding: "utf8",
    }),
  );
const stores = readContext("stats");
const digest = readContext("digest");
if (!stores.global?.path || !/^## Ground truths \([1-9]\d*\)/m.test(digest)) {
  throw new Error("The owner rules are missing from the source digest.");
}
await mkdir(destination, { mode: 0o700 });
const save = (file, body) =>
  writeFile(path.join(destination, file), body, { flag: "wx", mode: 0o600 });
let articles = 0;
for (const scope of ["global", "project"]) {
  const root = stores[scope]?.path;
  if (!root) continue;
  for (const category of ["ground-truth", "fact", "provisional", "history"]) {
    const source = path.join(root, category);
    let entries;
    try {
      entries = await readdir(source, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT" && !stores[scope].counts?.[category])
        continue;
      throw error;
    }
    for (const entry of entries.filter(
      (e) => e.isFile() && e.name.endsWith(".md"),
    )) {
      const dir = path.join(scope, category);
      await mkdir(path.join(destination, dir), {
        recursive: true,
        mode: 0o700,
      });
      await save(
        path.join(dir, entry.name),
        await readFile(path.join(source, entry.name)),
      );
      articles++;
    }
  }
}
// Preserve the source's active selection as well as original articles and supersession metadata.
await save("SESSION-DIGEST.md", digest);
await save(
  "source.json",
  JSON.stringify(
    {
      projectDirectory: process.cwd(),
      capturedAt: new Date().toISOString(),
      articles,
    },
    null,
    2,
  ) + "\n",
);
console.log(
  "Captured " +
    articles +
    " articles and the active session digest in " +
    destination,
);
