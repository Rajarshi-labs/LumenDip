import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

test("HTML entry point references files that exist in the repository", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /href="css\/main\.css"/);
  assert.match(html, /src="js\/app\.js"/);
  for (const path of ["../css/main.css", "../js/app.js", "../js/parser.js", "../js/analysis.js", "../js/chart.js", "../logo.png"]) {
    assert.equal(existsSync(new URL(path, import.meta.url)), true, path + " should exist");
  }
});
