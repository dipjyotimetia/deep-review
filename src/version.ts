import { version } from "../package.json";

/** The release workflow tags the version of package.json. */
export const ENGINE_VERSION: string = version;

/** Bump when gates, scoring or prompts change in a way that can alter which findings publish. */
export const POLICY_VERSION = "2";
