import { existsSync, readFileSync } from "node:fs";

/** inputs that belong to one run, or are secret, rather than to the project */
const notInFile = new Set(["github-token", "backfill", "pr-number", "config-file"]);

/**
 * the settings in a config file, as the strings the action's inputs arrive
 * as. The keys are the inputs' names; values may be real json - the journey as
 * an array, runs as a number - rather than strings holding it. Null when the
 * file isn't there
 */
export const readConfigFile = (path: string): Map<string, string> | null => {
  if (!existsSync(path)) return null;
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`${path} is not valid json: ${(e as Error).message}`);
  }
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    throw new Error(`${path} must hold a json object of settings`);
  }
  return new Map(
    Object.entries(json)
      // lets an editor find a schema, were there one
      .filter(([key]) => key !== "$schema")
      .map(([key, value]) => {
        if (notInFile.has(key)) {
          throw new Error(`${path}: "${key}" can't be set in the config file`);
        }
        return [key, typeof value === "string" ? value : JSON.stringify(value)];
      }),
  );
};
