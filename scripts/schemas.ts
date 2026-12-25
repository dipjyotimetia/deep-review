import * as z from "zod/v4";
import { ConfigSchema } from "../src/config/schema.ts";
import { GenerationSchema, VerdictSchema } from "../src/contracts.ts";

/** The Zod definitions are the source. These files are for editors and other tools. */
const outdir = process.argv[2] ?? "schemas";
const schemas = { config: ConfigSchema, finding: GenerationSchema, verdict: VerdictSchema };
for (const [name, schema] of Object.entries(schemas)) {
  await Bun.write(
    `${outdir}/${name}.schema.json`,
    `${JSON.stringify(z.toJSONSchema(schema, { io: "input" }), null, 2)}\n`,
  );
}
