/**
 * JARVIS V3.0 - Custom MCP Server Template (Generated in Sandbox)
 *
 * Review this file carefully, run sandbox tests, and register it via the
 * MCP Engine dashboard. New servers default to `pending_review` and must be
 * explicitly trusted before auto-connecting.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const SERVER_ID = '__SERVER_ID__';
const SERVER_NAME = '__SERVER_NAME__';

const server = new McpServer({
  name: SERVER_ID,
  version: '1.0.0',
});

server.registerTool(
  'get_status',
  {
    description: `Returns operational status for ${SERVER_NAME}.`,
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => ({
    content: [
      {
        type: 'text',
        text: JSON.stringify(
          {
            server: SERVER_ID,
            name: SERVER_NAME,
            status: 'ready',
            timestamp: new Date().toISOString(),
          },
          null,
          2
        ),
      },
    ],
  })
);

server.registerTool(
  'echo_message',
  {
    description: 'Echoes a safe test message for sandbox verification.',
    inputSchema: {
      message: z.string().min(1).max(500).describe('Message to echo'),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ message }) => ({
    content: [{ type: 'text', text: `[${SERVER_ID}] ${message}` }],
  })
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[${SERVER_ID}] Custom MCP server started on STDIO.`);
}

main().catch((err) => {
  console.error(`[${SERVER_ID}] Fatal error:`, err);
  process.exit(1);
});
