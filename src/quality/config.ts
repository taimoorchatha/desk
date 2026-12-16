// The owner's quality.json, layered over desk's built-in checks. Every field
// is optional and no file means the built-ins. A broken file is ignored and
// said why; it never throws. See docs/spec/quality.md, "Configuration".
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { config } from "../config.ts";
import { expandHome, realish } from "../tools/paths.ts";
import { builtinChecks, type CheckDefinition } from "./definitions.ts";
import { parserNames } from "./parsers.ts";

// Check ids appear in the gate's note to the model, so they keep to these.
const CHECK_ID = /^[a-z0-9-]{1,32}$/;
const count = z.number().int().positive();

const checkEntry = z.strictObject({
  title: z.string().min(1).max(100).optional(),
  argv: z.array(z.string()).min(1).optional(),
  parser: z.enum(parserNames).optional(),
  tags: z.array(z.string().regex(/^@[a-z0-9-]+$/)).optional(),
  applies: z.strictObject({ markers: z.array(z.string().min(1)).optional(), binary: z.string().min(1).optional(), local: z.boolean().optional() }).optional(),
  report: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  writes: z.boolean().optional(),
  timeout: count.optional(),
  severity: z.enum(["error", "warning", "info"]).optional(),
  disabled: z.boolean().optional(),
});
// Levels are DE's (not in v0.1); here they only merge and extend.
const level = z.looseObject({ extends: z.string().optional() });
const layerFields = {
  level: z.string().optional(),
  levels: z.record(z.string(), level).optional(),
  checks: z.record(z.string().regex(CHECK_ID), checkEntry).optional(),
  reviewers: z.array(z.looseObject({ agent: z.string(), tags: z.array(z.string()).optional() })).optional(),
  houseRules: z.strictObject({ maxFileLines: count.optional(), maxDiff: z.strictObject({ code: count, tests: count }).optional(), maxFiles: count.optional() }).optional(),
};
const layerSchema = z.looseObject(layerFields);
const fileSchema = z.looseObject({ ...layerFields, workspaces: z.record(z.string(), layerSchema).optional() });

type Layer = z.infer<typeof layerSchema>;
type CheckEntry = z.infer<typeof checkEntry>;
export type Level = z.infer<typeof level>;
export type HouseRuleLimits = NonNullable<Layer["houseRules"]>;
export type QualityConfig = {
  level?: string;
  levels: Record<string, Level>;
  checks: Record<string, CheckDefinition>; // without the disabled ones
  reviewers: NonNullable<Layer["reviewers"]>;
  houseRules: HouseRuleLimits;
  problems: string[];
};

export function ownerQualityFile(): string {
  return join(config.home, "quality.json");
}

function readOwnerFile(file: string): { owner: z.infer<typeof fileSchema>; problem?: string } {
  if (!existsSync(file)) return { owner: {} };
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    return { owner: {}, problem: `${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  const result = fileSchema.safeParse(json);
  if (!result.success) return { owner: {}, problem: `${file}: ${z.prettifyError(result.error)}` };
  return { owner: result.data };
}

// An entry merges field by field; a field holding an object or a list is
// replaced whole, so a level's tags or a check's argv are always one list.
function merge(layers: Layer[]) {
  let level: string | undefined;
  let reviewers: QualityConfig["reviewers"] = [];
  let houseRules: HouseRuleLimits = {};
  const levels: Record<string, Level> = {};
  const entries: Record<string, CheckEntry> = { ...builtinChecks };
  for (const layer of layers) {
    level = layer.level ?? level;
    reviewers = layer.reviewers ?? reviewers;
    houseRules = { ...houseRules, ...layer.houseRules };
    for (const [name, fields] of Object.entries(layer.levels ?? {})) levels[name] = { ...levels[name], ...fields };
    for (const [id, fields] of Object.entries(layer.checks ?? {})) entries[id] = { ...entries[id], ...fields };
  }
  return { level, reviewers, houseRules, levels, entries };
}

// Built-ins, then the owner's file, then its entry for this workspace's exact
// real path (never a parent's). A workspace's own .desk/quality.json would
// come last, but only in a thread pinned trusted with the file's hash
// approved (M5a). v0.1 has no pinned trust, so it is never read.
export function effectiveConfig(workspace: string, file = ownerQualityFile()): QualityConfig {
  const { owner, problem } = readOwnerFile(file);
  const real = realish(workspace);
  const entry = Object.entries(owner.workspaces ?? {}).find(([path]) => realish(expandHome(path)) === real);
  const { entries, ...rest } = merge([owner, entry?.[1] ?? {}]);
  const problems = problem ? [problem] : [];
  const checks: Record<string, CheckDefinition> = {};
  for (const [id, { disabled, ...fields }] of Object.entries(entries)) {
    if (disabled) continue;
    const { argv, parser, tags } = fields;
    if (!argv || !parser || !tags) {
      problems.push(`check ${id} needs argv, parser and tags`);
      continue;
    }
    checks[id] = { ...fields, title: fields.title ?? id, argv, parser, tags };
  }
  return { ...rest, checks, problems };
}

// A level's fields over those of the levels it extends, nearest first.
export function resolveLevel(levels: Record<string, Level>, name: string): Level | undefined {
  const chain: Level[] = [];
  const seen = new Set<string>();
  let current: string | undefined = name;
  while (current !== undefined) {
    const fields: Level | undefined = Object.hasOwn(levels, current) ? levels[current] : undefined;
    if (!fields || seen.has(current)) break;
    seen.add(current);
    chain.unshift(fields);
    current = fields.extends;
  }
  if (chain.length === 0) return undefined;
  const { extends: _, ...merged } = Object.assign({}, ...chain) as Level;
  return merged;
}
