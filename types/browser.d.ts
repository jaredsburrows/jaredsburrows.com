// talks.js sets window.TALKS and webmcp.js reads it. They are separate classic
// scripts, so there is no import to carry the type.
interface Window {
  /** Missing when talks.js fails to load. */
  TALKS?: Talk[];
}

// The part of WebMCP that static/js/webmcp.ts uses
// (https://webmachinelearning.github.io/webmcp/). Delete this when TypeScript's
// lib.dom declares it.

interface ModelContextTool {
  /** At most 128 characters of ASCII letters, digits, `_`, `-` and `.`. */
  name: string;
  description: string;
  /** JSON Schema for the arguments `execute` receives. */
  inputSchema?: object;
  annotations?: { readOnlyHint?: boolean };
  /**
   * The browser does not check `input` against the schema. It serializes the
   * result to JSON.
   */
  execute: (input: Record<string, unknown>) => Promise<unknown>;
}

interface ModelContext {
  /** Early Chrome builds returned nothing. */
  registerTool(tool: ModelContextTool): Promise<void> | void;
}

interface Document {
  /** Missing in a browser without WebMCP. */
  modelContext?: ModelContext;
}

interface Navigator {
  /** Where early Chrome builds had it. */
  modelContext?: ModelContext;
}
