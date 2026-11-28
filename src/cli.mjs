#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { formatLayerManifestErrors, validateLayerManifest } from "./manifest.mjs";
import { dxfToSvg } from "./dxf.mjs";
import { renderLayerArtifactSet } from "./index.mjs";
import { loadShapes, startServer } from "./server.mjs";

const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const usage = `Usage: layerforge <command> [options]

Commands:
  render <manifest.json> --out DIR   Write the responsive preview files
  dxf <input.dxf> --out <file.svg>   Convert a 2D DXF drawing to SVG
  serve                              Start the render HTTP service

Options:
  --validate <manifest.json>   Validate a manifest and print the errors
  --asset-origin URL           Origin for the media and cad asset paths
  --shapes FILE                Module that exports a shapes object
  --out DIR                    Output directory or file for the render and dxf commands
  --padding-mm N               DXF viewBox padding in millimetres (default 1)
  --stroke-mm N                DXF stroke width in millimetres (default 0.5)
  --fill                       Fill DXF outlines instead of stroking them
  --port N                     Service port (default 3100)
  -h, --help                   Show this help
  -v, --version                Show the version`;

class UsageError extends Error {}

async function validateCommand(manifestPath) {
  if (!manifestPath) throw new UsageError("usage: layerforge --validate <manifest.json>");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const { valid, errors } = validateLayerManifest(manifest);
  if (valid) return 0;
  process.stdout.write(`${formatLayerManifestErrors(errors)}\n`);
  return 1;
}

async function renderCommand(manifestPath, values, assetOrigin, shapesModule) {
  if (!manifestPath || !values.out) {
    throw new UsageError("usage: layerforge render <manifest.json> --out DIR");
  }
  if (!assetOrigin) throw new UsageError("--asset-origin or ASSET_ORIGIN is required");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const shapes = await loadShapes(shapesModule);
  const artifacts = await renderLayerArtifactSet(manifest, { assetOrigin, shapes });
  await mkdir(values.out, { recursive: true });
  for (const artifact of artifacts) {
    const extension = artifact.mimeType === "image/avif" ? "avif" : "webp";
    const name = `${artifact.role}-${artifact.width}.${extension}`;
    await writeFile(join(values.out, name), artifact.contents);
    process.stdout.write(`${name} ${artifact.contents.length}\n`);
  }
}

function numberOption(value, name, fallback) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new UsageError(`--${name} must be a non-negative number`);
  }
  return parsed;
}

async function dxfCommand(inputPath, values) {
  if (!inputPath || !values.out) {
    throw new UsageError("usage: layerforge dxf <input.dxf> --out <file.svg>");
  }
  const source = await readFile(inputPath);
  const svg = dxfToSvg(source, {
    paddingMm: numberOption(values["padding-mm"], "padding-mm", 1),
    strokeMm: numberOption(values["stroke-mm"], "stroke-mm", 0.5),
    fill: values.fill === true,
  });
  await writeFile(values.out, svg);
  process.stdout.write(`${values.out} ${Buffer.byteLength(svg)}\n`);
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      options: {
        out: { type: "string" },
        "asset-origin": { type: "string" },
        shapes: { type: "string" },
        port: { type: "string" },
        "padding-mm": { type: "string" },
        "stroke-mm": { type: "string" },
        fill: { type: "boolean" },
        validate: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  if (values.version) {
    process.stdout.write(`${version}\n`);
    return;
  }
  if (values.help) {
    process.stdout.write(`${usage}\n`);
    return;
  }
  if (values.validate) return validateCommand(positionals[0]);
  const [command, manifestPath] = positionals;
  const assetOrigin = values["asset-origin"] ?? process.env.ASSET_ORIGIN;
  const shapesModule = values.shapes ?? process.env.SHAPES_MODULE ?? null;
  switch (command) {
    case "render":
      return renderCommand(manifestPath, values, assetOrigin, shapesModule);
    case "dxf":
      return dxfCommand(manifestPath, values);
    case "serve": {
      if (!assetOrigin) throw new UsageError("--asset-origin or ASSET_ORIGIN is required");
      const port = Number.parseInt(values.port ?? process.env.PORT ?? "3100", 10);
      startServer({ port, assetOrigin, shapesModule });
      return;
    }
    default:
      throw new UsageError(usage);
  }
}

main().then((exitCode) => {
  if (exitCode) process.exitCode = exitCode;
}).catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
});
