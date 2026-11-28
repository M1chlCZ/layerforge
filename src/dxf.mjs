/**
 * Error raised when a DXF document cannot be read.
 */
export class DxfError extends Error {
  constructor(message) {
    super(message);
    this.name = "DxfError";
  }
}

const unitScaleToMm = new Map([
  [1, 25.4],
  [2, 304.8],
  [4, 1],
  [5, 10],
  [6, 1000],
  [10, 914.4],
]);

const supportedEntities = new Set(["LINE", "LWPOLYLINE", "CIRCLE", "ARC"]);

const defaultOptions = Object.freeze({
  paddingMm: 1,
  strokeMm: 0.5,
  fill: false,
});

function sourceText(source) {
  if (typeof source === "string") return source;
  if (source instanceof Uint8Array) return new TextDecoder().decode(source);
  throw new DxfError("DXF source must be a string or a byte array");
}

function readPairs(source) {
  const lines = sourceText(source).replace(/^\uFEFF/, "").split(/\r?\n/);
  const pairs = [];
  let index = 0;
  while (index < lines.length) {
    const codeText = lines[index].trim();
    if (codeText === "") {
      index += 1;
      continue;
    }
    if (!/^[+-]?\d+$/.test(codeText)) {
      throw new DxfError(`invalid group code on line ${index + 1}`);
    }
    const value = lines[index + 1];
    if (value === undefined) {
      throw new DxfError(`missing value for group code ${codeText} on line ${index + 1}`);
    }
    pairs.push([Number.parseInt(codeText, 10), value.trim()]);
    index += 2;
  }
  return pairs;
}

function readEntities(pairs) {
  const entities = [];
  let section = null;
  let units = null;
  let current = null;
  let pendingUnitCode = false;

  const flush = () => {
    if (current) entities.push(current);
    current = null;
  };

  for (const [code, value] of pairs) {
    if (code === 0 && value === "SECTION") {
      flush();
      section = "pending";
      continue;
    }
    if (code === 0 && value === "ENDSEC") {
      flush();
      section = null;
      continue;
    }
    if (section === "pending" && code === 2) {
      section = value;
      continue;
    }
    if (section === "HEADER") {
      if (code === 9 && value === "$INSUNITS") {
        pendingUnitCode = true;
      } else if (pendingUnitCode && code === 70) {
        units = Number.parseInt(value, 10);
        pendingUnitCode = false;
      }
      continue;
    }
    if (section !== "ENTITIES") continue;
    if (code === 0) {
      flush();
      current = { type: value, codes: [] };
      continue;
    }
    current?.codes.push([code, value]);
  }
  flush();
  return { entities, units };
}

function lastNumber(codes, code) {
  let value = null;
  for (const [candidate, text] of codes) {
    if (candidate !== code) continue;
    const parsed = Number(text);
    if (Number.isFinite(parsed)) value = parsed;
  }
  return value;
}

function requiredNumber(codes, code, type) {
  const value = lastNumber(codes, code);
  if (value === null) {
    throw new DxfError(`${type} entity is missing group code ${code}`);
  }
  return value;
}

function polylineVertices(codes) {
  const points = [];
  for (const [code, text] of codes) {
    if (code === 10) {
      const x = Number(text);
      if (Number.isFinite(x)) points.push({ x, y: null });
      continue;
    }
    if (code === 20 && points.length > 0) {
      const y = Number(text);
      if (Number.isFinite(y)) points[points.length - 1].y = y;
    }
  }
  return points.filter((point) => point.y !== null);
}

function toGeometry(entity, scale) {
  const { type, codes } = entity;
  if (!supportedEntities.has(type)) return null;
  if (type === "LINE") {
    return {
      kind: "line",
      x1: requiredNumber(codes, 10, type) * scale,
      y1: requiredNumber(codes, 20, type) * scale,
      x2: requiredNumber(codes, 11, type) * scale,
      y2: requiredNumber(codes, 21, type) * scale,
    };
  }
  if (type === "CIRCLE") {
    const radius = requiredNumber(codes, 40, type) * scale;
    if (radius <= 0) throw new DxfError("CIRCLE radius must be positive");
    return {
      kind: "circle",
      cx: requiredNumber(codes, 10, type) * scale,
      cy: requiredNumber(codes, 20, type) * scale,
      r: radius,
    };
  }
  if (type === "ARC") {
    const radius = requiredNumber(codes, 40, type) * scale;
    if (radius <= 0) throw new DxfError("ARC radius must be positive");
    return {
      kind: "arc",
      cx: requiredNumber(codes, 10, type) * scale,
      cy: requiredNumber(codes, 20, type) * scale,
      r: radius,
      start: requiredNumber(codes, 50, type),
      end: requiredNumber(codes, 51, type),
    };
  }
  const points = polylineVertices(codes).map((point) => ({
    x: point.x * scale,
    y: point.y * scale,
  }));
  if (points.length < 2) return null;
  return {
    kind: "polyline",
    points,
    closed: ((lastNumber(codes, 70) ?? 0) & 1) === 1,
  };
}

function arcSweep(start, end) {
  const sweep = ((end - start) % 360 + 360) % 360;
  return sweep === 0 ? 360 : sweep;
}

function arcPoint(arc, degrees) {
  const radians = (degrees * Math.PI) / 180;
  return {
    x: arc.cx + arc.r * Math.cos(radians),
    y: arc.cy + arc.r * Math.sin(radians),
  };
}

function geometryPoints(geometry) {
  if (geometry.kind === "line") {
    return [
      { x: geometry.x1, y: geometry.y1 },
      { x: geometry.x2, y: geometry.y2 },
    ];
  }
  if (geometry.kind === "polyline") return geometry.points;
  if (geometry.kind === "circle") {
    return [0, 90, 180, 270].map((degrees) => arcPoint(geometry, degrees));
  }
  const points = [arcPoint(geometry, geometry.start), arcPoint(geometry, geometry.end)];
  for (let degrees = 0; degrees < 360; degrees += 90) {
    const offset = ((degrees - geometry.start) % 360 + 360) % 360;
    if (offset > 0 && offset < arcSweep(geometry.start, geometry.end)) {
      points.push(arcPoint(geometry, degrees));
    }
  }
  return points;
}

function boundsOf(geometries) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const geometry of geometries) {
    for (const point of geometryPoints(geometry)) {
      minX = Math.min(minX, point.x);
      minY = Math.min(minY, point.y);
      maxX = Math.max(maxX, point.x);
      maxY = Math.max(maxY, point.y);
    }
  }
  return { minX, minY, maxX, maxY };
}

function formatNumber(value) {
  const rounded = Number(value.toFixed(3));
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

function pathData(geometry, transform) {
  if (geometry.kind === "line") {
    return `M ${transform(geometry.x1, geometry.y1)} L ${transform(geometry.x2, geometry.y2)}`;
  }
  if (geometry.kind === "polyline") {
    const [first, ...rest] = geometry.points;
    const parts = [`M ${transform(first.x, first.y)}`];
    for (const point of rest) parts.push(`L ${transform(point.x, point.y)}`);
    if (geometry.closed) parts.push("Z");
    return parts.join(" ");
  }
  if (geometry.kind === "circle") {
    const right = transform(geometry.cx + geometry.r, geometry.cy);
    const left = transform(geometry.cx - geometry.r, geometry.cy);
    return `M ${right} A ${formatNumber(geometry.r)} ${formatNumber(geometry.r)} 0 1 0 ${left} A ${formatNumber(geometry.r)} ${formatNumber(geometry.r)} 0 1 0 ${right} Z`;
  }
  const start = transform(arcPoint(geometry, geometry.start).x, arcPoint(geometry, geometry.start).y);
  const end = transform(arcPoint(geometry, geometry.end).x, arcPoint(geometry, geometry.end).y);
  const largeArc = arcSweep(geometry.start, geometry.end) > 180 ? 1 : 0;
  return `M ${start} A ${formatNumber(geometry.r)} ${formatNumber(geometry.r)} 0 ${largeArc} 0 ${end}`;
}

function normalizeOptions(options) {
  const merged = { ...defaultOptions, ...options };
  for (const key of ["paddingMm", "strokeMm"]) {
    if (!Number.isFinite(merged[key]) || merged[key] < 0) {
      throw new DxfError(`${key} must be a non-negative number`);
    }
  }
  if (typeof merged.fill !== "boolean") {
    throw new DxfError("fill must be a boolean");
  }
  return merged;
}

/**
 * Converts the 2D entities of an ASCII DXF document into an SVG string.
 *
 * Supported entities are LINE, LWPOLYLINE, CIRCLE and ARC. The header
 * `$INSUNITS` value selects the source unit; documents without a known unit
 * are treated as millimetres. The drawing is flipped to the SVG y axis and
 * wrapped in a millimetre-sized viewBox with optional padding.
 *
 * @param {string | Buffer | Uint8Array} source DXF text.
 * @param {{ paddingMm?: number, strokeMm?: number, fill?: boolean }} [options]
 * @returns {string} A standalone SVG document.
 */
export function dxfToSvg(source, options = {}) {
  const settings = normalizeOptions(options);
  const { entities, units } = readEntities(readPairs(source));
  const scale = unitScaleToMm.get(units) ?? 1;
  const geometries = [];
  for (const entity of entities) {
    const geometry = toGeometry(entity, scale);
    if (geometry) geometries.push(geometry);
  }
  if (geometries.length === 0) {
    throw new DxfError("DXF contains no supported entities");
  }

  const bounds = boundsOf(geometries);
  const padding = settings.paddingMm;
  const width = bounds.maxX - bounds.minX + padding * 2;
  const height = bounds.maxY - bounds.minY + padding * 2;
  const transform = (x, y) => `${formatNumber(x - bounds.minX + padding)} ${formatNumber(bounds.maxY - y + padding)}`;
  const style = settings.fill
    ? 'fill="#000000" stroke="none"'
    : `fill="none" stroke="#000000" stroke-width="${formatNumber(settings.strokeMm)}" stroke-linecap="round" stroke-linejoin="round"`;
  const paths = geometries.map((geometry) => `<path d="${pathData(geometry, transform)}" ${style}/>`);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${formatNumber(width)}mm" height="${formatNumber(height)}mm" viewBox="0 0 ${formatNumber(width)} ${formatNumber(height)}">`,
    ...paths,
    "</svg>",
  ].join("\n");
}
