import { parse } from "yaml";
import { readFileSync } from "node:fs";

export const settings = parse(readFileSync("config/app.yaml", "utf8"));
