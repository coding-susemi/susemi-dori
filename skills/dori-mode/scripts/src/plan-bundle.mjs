import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"

export const PLAN_MAX_BYTES = 45000
export const MAP_BEGIN = "<!-- plan-phases:begin -->"
export const MAP_END = "<!-- plan-phases:end -->"
export const PHASE_END = "<!-- /plan-bundle -->\n\n"
const MAX_PHASES = 64
const SHA = /^[0-9a-f]{64}$/
const SLUG = /^[a-z0-9][a-z0-9-]{0,79}$/
const FRAME = Buffer.from("PRC-PHASE-BUNDLE/1\n")
const MAP_MARKER = /<!--[\t ]*plan-phases[\t ]*:/i

export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex")
export const phaseName = (stem, i) => `${stem}-phase${i}.md`
export const manifestPath = root => root.replace(/\.md$/i, "-phases.json")
export const phaseMarker = (stem, i, n) => `<!-- plan-bundle: ${stem} phase ${i} of ${n} -->`

export function hasPhaseMap(root, text) {
  return MAP_MARKER.test(text) || (/\.md$/i.test(root) && existsSync(manifestPath(root)))
}

export class PlanBundleError extends Error {
  constructor(code, file) {
    super(`${code}: ${file}`)
    this.code = code
    this.file = file
  }
}

function readRegular(file, cap) {
  let stat
  try {
    stat = lstatSync(file)
  } catch (error) {
    if (error?.code !== "ENOENT") throw error
    throw new PlanBundleError("MISSING", basename(file))
  }
  if (!stat.isFile() || stat.nlink !== 1) throw new PlanBundleError("NOT_REGULAR", basename(file))
  if (stat.size > cap) throw new PlanBundleError("TOO_LARGE", basename(file))
  const bytes = readFileSync(file)
  if (bytes.length > cap) throw new PlanBundleError("TOO_LARGE", basename(file))
  return bytes
}

export function readPlanBundle(file, { allowChanged = false } = {}) {
  const root = resolve(file)
  const rootName = basename(root)
  const rootBytes = readRegular(root, PLAN_MAX_BYTES)
  const rootText = rootBytes.toString("utf8")
  if (rootText.startsWith("<!-- plan-bundle: ")) throw new PlanBundleError("PHASE_NOT_ROOT", rootName)
  const opening = /^<!-- plan-phases:begin -->\r?\n/m.exec(rootText)
  if (!opening && !hasPhaseMap(root, rootText)) {
    return { bytes: rootBytes, source: rootBytes, sha256: sha256(rootBytes), files: [] }
  }
  const stem = rootName.slice(0, -3)
  const prefix = rootText.slice(0, opening?.index)
  const map = opening ? rootText.slice(opening.index + opening[0].length).replaceAll("\r\n", "\n") : ""
  const lines = map.split("\n")
  if (!opening || !prefix.endsWith("\n") || !rootName.endsWith(".md") || !SLUG.test(stem)
    || MAP_MARKER.test(prefix) || lines.at(-2) !== MAP_END || lines.at(-1) !== ""
    || lines.slice(0, -2).some(line => MAP_MARKER.test(line))) {
    throw new PlanBundleError("MALFORMED_MAP", rootName)
  }
  const expected = lines.filter(line => line.startsWith("- ["))
  if (expected.length === 0 || expected.length > MAX_PHASES) throw new PlanBundleError("PHASE_COUNT", rootName)
  const names = expected.map((line, j) => {
    const name = phaseName(stem, j + 1)
    if (line !== `- [Phase ${j + 1} of ${expected.length}](${name})`) {
      throw new PlanBundleError("MALFORMED_MAP", rootName)
    }
    return name
  })
  let manifest
  const raw = readRegular(manifestPath(root), PLAN_MAX_BYTES)
  try {
    manifest = JSON.parse(raw.toString("utf8"))
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw new PlanBundleError("MALFORMED_MANIFEST", rootName)
  }
  if (manifest?.version !== 1 || manifest.root !== rootName || !SHA.test(manifest.sourceSha256)
    || !Array.isArray(manifest.files) || manifest.files.length !== names.length) {
    throw new PlanBundleError("MALFORMED_MANIFEST", rootName)
  }
  // The splitter inserts one line break before the map. Remove that break,
  // but keep the original raw prefix and member bytes in the preservation hash.
  const prefixBytes = Buffer.byteLength(prefix.replace(/\r?\n$/, ""))
  const sourceParts = [rootBytes.subarray(0, prefixBytes)]
  const packageParts = [[rootName, rootBytes]]
  const files = names.map((name, j) => {
    const row = manifest.files[j]
    if (row?.path !== name || !SHA.test(row.sha256) || !Number.isSafeInteger(row.bytes)) {
      throw new PlanBundleError("MALFORMED_MANIFEST", name)
    }
    const path = join(dirname(root), name)
    const bytes = readRegular(path, PLAN_MAX_BYTES)
    const digest = sha256(bytes)
    if (!allowChanged && (row.sha256 !== digest || row.bytes !== bytes.length)) {
      throw new PlanBundleError("MANIFEST_DRIFT", name)
    }
    const end = bytes.indexOf(PHASE_END)
    const head = end === -1 ? [] : bytes.subarray(0, end).toString("utf8").split("\n")
    const links = [rootName, ...names.filter(other => other !== name)]
    if (head[0] !== phaseMarker(stem, j + 1, names.length)
      || !head.includes(`> Files: ${links.map(link => `[${link}](${link})`).join(" | ")}`)) {
      throw new PlanBundleError("CROSS_REF", name)
    }
    sourceParts.push(bytes.subarray(end + Buffer.byteLength(PHASE_END)))
    packageParts.push([name, bytes])
    return { path, name, bytes: bytes.length, sha256: digest, content: bytes }
  })
  const source = Buffer.concat(sourceParts)
  if (!allowChanged && sha256(source) !== manifest.sourceSha256) {
    throw new PlanBundleError("PRESERVATION_FAIL", rootName)
  }
  // Raw executable Markdown, with fixed file boundaries, not decoded or normalized.
  const bytes = Buffer.concat([FRAME, ...packageParts.flatMap(([name, part]) => [
    Buffer.from(`${name} ${part.length}\n`), part,
  ])])
  return { bytes, source, sha256: sha256(bytes), files }
}

export function snapshotMembers(bytes, root) {
  if (!bytes.subarray(0, FRAME.length).equals(FRAME)) return null
  const name = basename(root)
  const stem = name.slice(0, -3)
  let start = FRAME.length
  const members = []
  while (start < bytes.length && members.length <= MAX_PHASES) {
    const end = bytes.indexOf(10, start)
    const row = end < 0 ? null : /^([a-z0-9-]+\.md) ([1-9]\d*)$/.exec(bytes.toString("utf8", start, end))
    const size = Number(row?.[2])
    const expected = members.length ? phaseName(stem, members.length) : name
    if (!row || row[1] !== expected || !Number.isSafeInteger(size) || size > PLAN_MAX_BYTES
      || end + 1 + size > bytes.length) break
    start = end + 1 + size
    members.push({ path: join(dirname(root), expected), sha256: sha256(bytes.subarray(end + 1, start)) })
  }
  if (members.length < 2 || start !== bytes.length) throw new PlanBundleError("MALFORMED_SNAPSHOT", name)
  return members
}
