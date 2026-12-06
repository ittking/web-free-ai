const target = {
  type: "string",
  format: "uuid",
  description: "Use the exact target_id returned by list_projects. If project names match, ask which window before calling.",
};
const text = (description, maxLength, minLength = 1) => ({ type: "string", description, minLength, maxLength });
const path = text("Path relative to the selected workspace", 1024);
const glob = text("Optional file filter such as src/**/*.ts", 512);
const integer = (minimum, maximum) => ({ type: "integer", minimum, maximum });

function fileTool(name, description, properties, required, write = false) {
  return {
    name,
    description,
    inputSchema: {
      type: "object",
      properties: { target_id: target, ...properties },
      required: ["target_id", ...required],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: !write, destructiveHint: write },
  };
}

export const tools = [
  {
    name: "list_projects",
    description: "List authorized online VS Code windows, their project and device labels, write and Shell permissions, and target IDs.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  fileTool("list_files", "List files in a selected workspace", { glob }, []),
  fileTool("read_file", "Read lines of a text file", { path, offset: integer(1, 1_000_000), limit: integer(1, 1000) }, ["path"]),
  fileTool("search_code", "Find literal text in a selected workspace", { query: text("Literal text", 4096), glob }, ["query"]),
  fileTool("edit_file", "Replace an exact, unique match in a file", {
    path, old_text: text("Exact text to replace", 80_000), new_text: text("Replacement text", 80_000, 0),
  }, ["path", "old_text", "new_text"], true),
  fileTool("write_file", "Create or replace a file in a selected workspace", {
    path, content: text("Complete file content", 80_000, 0),
  }, ["path", "content"], true),
  fileTool("run_shell", "Run a non-interactive Shell command or script, including Git, in the selected window’s project directory. The selected VS Code window must have Shell execution enabled. Check status and exit_code, and do not retry an unknown result without inspecting the workspace.", {
    command: text("Exact command or multiline shell script to execute", 4000),
    timeout_seconds: integer(1, 120),
  }, ["command"], true),
];

// Preserve the tool descriptions already published on Claude's /mcp endpoint.
export const legacyTools = tools.map((tool) => {
  if (tool.name !== "run_shell") return tool;
  const { inputSchema } = tool;
  return {
    ...tool,
    description: "Run a non-interactive Shell command or script, including Git, in the selected window’s project directory. The user must approve each command in VS Code. Check status and exit_code, and do not retry an unknown result without inspecting the workspace.",
    inputSchema: {
      ...inputSchema,
      properties: {
        ...inputSchema.properties,
        command: { ...inputSchema.properties.command, description: "Exact command or multiline shell script to show for local approval" },
      },
    },
  };
});

export const uuidPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export function validArguments(tool, args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  const { required = [], properties } = tool.inputSchema;
  return required.every((key) => Object.hasOwn(args, key)) && Object.entries(args).every(([key, value]) => {
    if (!Object.hasOwn(properties, key)) return false;
    const schema = properties[key];
    if (schema.format === "uuid") return typeof value === "string" && uuidPattern.test(value);
    if (schema.type === "integer") return Number.isInteger(value) && value >= schema.minimum && value <= schema.maximum;
    return typeof value === "string" && value.length >= schema.minLength && value.length <= schema.maxLength;
  });
}
