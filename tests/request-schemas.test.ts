import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import {
  apiContracts,
  ForecastSubmission,
  IdempotencyHeaders,
} from "../packages/schemas/src/index.js";

type Def = {
  type: string;
  shape?: Record<string, z.ZodType>;
  element?: z.ZodType;
  innerType?: z.ZodType;
  in?: z.ZodType;
  options?: z.ZodType[];
};
const defOf = (schema: z.ZodType) => (schema as unknown as { _zod: { def: Def } })._zod.def;

/** Values that follow the shape of `schema` with `text` in every leaf, one value per union option. */
function shaped(schema: z.ZodType, text: string): unknown[] {
  const def = defOf(schema);
  switch (def.type) {
    case "object": {
      const children = Object.entries(def.shape ?? {}).map(
        ([key, child]) => [key, shaped(child, text)] as const,
      );
      const count = Math.max(1, ...children.map(([, values]) => values.length));
      return Array.from({ length: count }, (_, i) =>
        Object.fromEntries(children.map(([key, values]) => [key, values[i % values.length]])),
      );
    }
    case "array":
      return shaped(def.element!, text).map((value) => [value]);
    case "union":
      return def.options!.flatMap((option) => shaped(option, text));
    case "optional":
    case "nullable":
    case "default":
    case "readonly":
      return shaped(def.innerType!, text);
    case "pipe":
      return shaped(def.in!, text);
    default:
      return [text];
  }
}

// A schema check that throws on input it should refuse answers 500, not 400.
test("no request schema throws on a malformed string in any field", () => {
  const malformed = ["0.55", "", "abc", "-1", "1e3", " 1", "9".repeat(400)];
  const schemas: [string, z.ZodType][] = [
    ["headers", IdempotencyHeaders],
    ["ForecastSubmission", ForecastSubmission],
  ];
  for (const c of apiContracts) {
    const name = `${c.method} ${c.path}`;
    schemas.push([`${name} params`, c.params], [`${name} query`, c.query]);
    if (c.body) schemas.push([`${name} body`, c.body]);
  }
  let tried = 0;
  for (const [name, schema] of schemas)
    for (const text of malformed)
      for (const value of shaped(schema, text)) {
        assert.doesNotThrow(() => schema.safeParse(value), `${name} with ${JSON.stringify(text.slice(0, 20))}`);
        tried++;
      }
  assert.ok(tried > 100, `only ${tried} inputs tried`);
});

test("a forecast horizon that is not 0 or 1 says which values are allowed", () => {
  const result = ForecastSubmission.safeParse({ horizon: 2 });
  assert.ok(!result.success);
  assert.equal(
    result.error.issues.find((issue) => issue.path[0] === "horizon")?.message,
    "Invalid input: expected 0 (DAILY) or 1 (PRE_CLOSE)",
  );
});
