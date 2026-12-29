#!/usr/bin/env node
/**
 * Check that the browser extractor matches the Python CLI on repo fixtures.
 * The converted TXT download is the object ID listing, not the intermediate
 * converted document.
 */
"use strict";

const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const SAMPLES = path.join(ROOT, "samples");
const api = require(path.join(ROOT, "lfs-core.js"));

function runCli(filePath, outputDir) {
  const result = spawnSync(
    "python3",
    ["-m", "lfs_tool", filePath, "-o", outputDir],
    { cwd: ROOT, encoding: "utf8" }
  );
  if (result.status !== 0) {
    throw new Error(
      "CLI failed for " + filePath + ":\n" + (result.stderr || result.stdout)
    );
  }
  const stem = path.parse(filePath).name;
  const report = fs.readFileSync(path.join(outputDir, stem + ".report.txt"), "utf8");
  const formatMatch = /^detected_format: (\w+)$/m.exec(report);
  return {
    format: formatMatch ? formatMatch[1] : "",
    converted: fs.readFileSync(path.join(outputDir, stem + ".converted.txt"), "utf8"),
    listing: fs.readFileSync(path.join(outputDir, stem + ".lfs-objects.txt"), "utf8"),
  };
}

function checkFile(filePath, outputDir) {
  const cli = runCli(filePath, outputDir);
  const bytes = fs.readFileSync(filePath);
  const browser = api.processCustomerBytes(path.basename(filePath), bytes);
  const problems = [];
  if (browser.detectedFormat !== cli.format) {
    problems.push(
      "format " + browser.detectedFormat + " != CLI " + cli.format
    );
  }
  if (browser.convertedText !== cli.converted) {
    problems.push("converted TXT differs from CLI");
  }
  if (browser.objectsText !== cli.listing) {
    problems.push("object listing differs from CLI");
  }
  if (browser.convertedDownloadText !== browser.objectsText) {
    problems.push("converted download differs from the object ID listing");
  }
  if (browser.convertedDownloadText !== cli.listing) {
    problems.push("converted download differs from CLI object listing");
  }
  const downloadLines = browser.convertedDownloadText
    ? browser.convertedDownloadText.replace(/\n$/, "").split("\n")
    : [];
  if (browser.objectCount === 0) {
    if (browser.convertedDownloadText !== "") {
      problems.push("converted download is not empty when no objects were found");
    }
  } else if (downloadLines.length !== browser.objectCount) {
    problems.push("converted download does not have one ID per line");
  }
  for (const oid of downloadLines) {
    if (!/^[0-9a-f]{64}$/.test(oid)) {
      problems.push("converted download line is not 64 lowercase hex: " + oid);
    }
  }
  for (const oid of browser.objects) {
    if (!/^[0-9a-f]{64}$/.test(oid)) {
      problems.push("listing ID is not 64 lowercase hex: " + oid);
    }
  }
  return { name: path.basename(filePath), problems, browser, cli };
}

function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lfs-match-"));
  const files = fs
    .readdirSync(SAMPLES)
    .filter((name) => !name.startsWith("."))
    .map((name) => path.join(SAMPLES, name))
    .sort();

  const extras = [
    ["empty.txt", ""],
    ["no-objects.txt", "Customer note with no object identifiers.\n"],
    [
      "json-string.json",
      '"pointer sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"\n',
    ],
  ];
  for (const [name, contents] of extras) {
    const extraPath = path.join(tmp, name);
    fs.writeFileSync(extraPath, contents);
    files.push(extraPath);
  }

  let failed = 0;
  for (const filePath of files) {
    const outDir = path.join(tmp, path.basename(filePath) + "-out");
    fs.mkdirSync(outDir);
    const result = checkFile(filePath, outDir);
    if (result.problems.length) {
      failed += 1;
      console.error("FAIL " + result.name + ": " + result.problems.join("; "));
    } else {
      console.log(
        "OK   " +
          result.name +
          " format=" +
          result.browser.detectedFormat +
          " objects=" +
          result.browser.objectCount
      );
    }
  }

  if (failed) {
    console.error(failed + " file(s) did not match the Python CLI");
    process.exit(1);
  }
  console.log("All " + files.length + " files matched the Python CLI");
}

main();
