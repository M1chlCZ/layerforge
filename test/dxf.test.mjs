import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { DxfError, dxfToSvg } from "../src/dxf.mjs";

const cliPath = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

function dxf(entities, { units = 4 } = {}) {
  const lines = [
    "0", "SECTION",
    "2", "HEADER",
    "9", "$INSUNITS",
    "70", String(units),
    "0", "ENDSEC",
    "0", "SECTION",
    "2", "ENTITIES",
    ...entities.flat(),
    "0", "ENDSEC",
    "0", "EOF",
  ];
  return `${lines.join("\n")}\n`;
}

function line(x1, y1, x2, y2) {
  return ["0", "LINE", "10", String(x1), "20", String(y1), "11", String(x2), "21", String(y2)];
}

function circle(cx, cy, radius) {
  return ["0", "CIRCLE", "10", String(cx), "20", String(cy), "40", String(radius)];
}

function arc(cx, cy, radius, start, end) {
  return [
    "0", "ARC",
    "10", String(cx), "20", String(cy), "40", String(radius),
    "50", String(start), "51", String(end),
  ];
}

function polyline(points, { closed = false } = {}) {
  const codes = ["0", "LWPOLYLINE", "90", String(points.length), "70", closed ? "1" : "0"];
  for (const [x, y] of points) codes.push("10", String(x), "20", String(y));
  return codes;
}

test("converts a line and flips the y axis", () => {
  const svg = dxfToSvg(dxf([line(0, 0, 10, 20)]), { paddingMm: 0 });
  assert.match(svg, /width="10mm" height="20mm"/);
  assert.match(svg, /viewBox="0 0 10 20"/);
  assert.match(svg, /<path d="M 0 20 L 10 0"/);
});

test("applies padding and stroke width", () => {
  const svg = dxfToSvg(dxf([line(0, 0, 10, 10)]), { paddingMm: 2, strokeMm: 0.8 });
  assert.match(svg, /width="14mm" height="14mm"/);
  assert.match(svg, /stroke-width="0.8"/);
});

test("scales inches to millimetres", () => {
  const svg = dxfToSvg(dxf([line(0, 0, 1, 1)], { units: 1 }), { paddingMm: 0 });
  assert.match(svg, /width="25\.4mm" height="25\.4mm"/);
});

test("converts a circle", () => {
  const svg = dxfToSvg(dxf([circle(5, 5, 5)]), { paddingMm: 0 });
  assert.match(svg, /width="10mm" height="10mm"/);
  assert.match(svg, / A 5 5 0 1 0 /);
});

test("converts an arc with the large-arc flag", () => {
  const svg = dxfToSvg(dxf([arc(0, 0, 10, 0, 270)]), { paddingMm: 0 });
  assert.match(svg, / A 10 10 0 1 0 /);
});

test("converts an open polyline", () => {
  const svg = dxfToSvg(dxf([polyline([[0, 0], [10, 0], [10, 10]])]), { paddingMm: 0 });
  assert.match(svg, /M 0 10 L 10 10 L 10 0/);
  assert.doesNotMatch(svg, / Z"/);
});

test("closes a closed polyline", () => {
  const svg = dxfToSvg(dxf([polyline([[0, 0], [10, 0], [10, 10]], { closed: true })]), { paddingMm: 0 });
  assert.match(svg, / Z"/);
});

test("fills outlines when requested", () => {
  const svg = dxfToSvg(dxf([circle(5, 5, 5)]), { fill: true });
  assert.match(svg, /fill="#000000" stroke="none"/);
});

test("rejects a document without supported entities", () => {
  assert.throws(
    () => dxfToSvg(dxf([["0", "TEXT", "10", "0", "20", "0"]])),
    (error) => error instanceof DxfError && /no supported entities/.test(error.message),
  );
});

test("rejects a malformed group code", () => {
  assert.throws(
    () => dxfToSvg("0\nSECTION\nnot-a-code\nvalue\n"),
    (error) => error instanceof DxfError && /invalid group code/.test(error.message),
  );
});

test("rejects an invalid option", () => {
  assert.throws(
    () => dxfToSvg(dxf([line(0, 0, 1, 1)]), { paddingMm: -1 }),
    (error) => error instanceof DxfError && /paddingMm/.test(error.message),
  );
});

test("the CLI writes an SVG file", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "layerforge-dxf-"));
  try {
    const input = path.join(directory, "drawing.dxf");
    const output = path.join(directory, "drawing.svg");
    await writeFile(input, dxf([line(0, 0, 10, 20)]));
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cliPath, "dxf", input, "--out", output, "--padding-mm", "0"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.once("error", reject);
      child.once("exit", (code) => resolve({ code, stderr }));
    });
    assert.equal(result.code, 0, result.stderr);
    const svg = await readFile(output, "utf8");
    assert.match(svg, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.match(svg, /width="10mm" height="20mm"/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the CLI requires an output path", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "layerforge-dxf-"));
  try {
    const input = path.join(directory, "drawing.dxf");
    await writeFile(input, dxf([line(0, 0, 10, 20)]));
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cliPath, "dxf", input], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.once("error", reject);
      child.once("exit", (code) => resolve({ code, stderr }));
    });
    assert.equal(result.code, 2);
    assert.match(result.stderr, /--out/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
