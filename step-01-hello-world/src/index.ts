import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

/**
 * Factory invoked per incoming MCP request so no server or transport state
 * is ever shared across concurrent requests in module scope.
 */
function createMcpServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "0.1.0",
  });

  server.registerTool(
    "greet",
    {
      title: "Greet User",
      description:
        "Return a friendly personalized greeting for the given name. Use this when asked to say hello or greet someone by name. Does not return the current time (use get_time for that).",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1, "Name must not be empty.")
          .max(100, "Name must be 100 characters or fewer.")
          .describe("The name of the person to greet."),
      }),
      outputSchema: z.object({
        greeting: z.string(),
      }),
      annotations: {
        title: "Greet User",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom's MCP server.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get Current Time",
      description:
        "Return the current date and time formatted for an optional IANA timezone (defaults to UTC). Use this when asked what time it is; does not greet users (use greet for that).",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1, "Timezone must not be empty when provided.")
          .max(64, "Timezone name is too long.")
          .optional()
          .describe(
            "Optional IANA timezone identifier such as 'UTC', 'America/New_York', or 'Asia/Karachi'. Defaults to 'UTC'.",
          ),
      }),
      outputSchema: z.object({
        timezone: z.string(),
        iso: z.string(),
        formatted: z.string(),
      }),
      annotations: {
        title: "Get Current Time",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const resolvedTimezone = timezone ?? "UTC";
      const now = new Date();

      let formatter: Intl.DateTimeFormat;
      try {
        formatter = new Intl.DateTimeFormat("en-US", {
          timeZone: resolvedTimezone,
          dateStyle: "full",
          timeStyle: "long",
        });
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Invalid IANA timezone "${resolvedTimezone}". Provide a valid IANA identifier like "UTC", "America/New_York", or "Asia/Karachi".`,
            },
          ],
        };
      }

      const result = {
        timezone: resolvedTimezone,
        iso: now.toISOString(),
        formatted: formatter.format(now),
      };

      return {
        content: [
          {
            type: "text",
            text: `Current time in ${result.timezone}: ${result.formatted} (${result.iso})`,
          },
        ],
        structuredContent: result,
      };
    },
  );

  return server;
}

// Create the stateless handler once at module startup; it invokes createMcpServer() per request.
const mcpHandler = createMcpHandler(createMcpServer, {
  route: "/mcp",
});

export default {
  fetch(request, env, ctx) {
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
