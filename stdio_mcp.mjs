// MCP over stdio, which is newline-delimited JSON-RPC 2.0. No npm dependencies.
//
// Each tool is { name, description, inputSchema, annotations?, run(args) }
// where run returns an MCP tool result ({ content, isError? }). A thrown error
// becomes a tool error with its message.
import { createInterface } from 'node:readline';

const protocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

/** Serves `tools` on stdin and stdout until stdin closes. */
export function runStdioMcpServer({ serverName, version, instructions, tools }) {
  const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));

  async function callTool(toolName, toolArguments) {
    const tool = toolsByName.get(toolName);
    if (!tool) throw new Error(`Unknown tool ${toolName}`);
    try {
      return await tool.run(toolArguments ?? {});
    } catch (error) {
      return { content: [{ type: 'text', text: String(error?.message ?? error) }], isError: true };
    }
  }

  async function handleRpc(rpc) {
    switch (rpc.method) {
      case 'initialize':
        return {
          protocolVersion: protocolVersions.includes(rpc.params?.protocolVersion)
            ? rpc.params.protocolVersion
            : protocolVersions[0],
          capabilities: { tools: {} },
          serverInfo: { name: serverName, version },
          ...(instructions ? { instructions } : {}),
        };
      case 'ping':
        return {};
      case 'tools/list':
        return {
          tools: tools.map(({ name, description, inputSchema, annotations }) => ({
            name, description, inputSchema, ...(annotations ? { annotations } : {}),
          })),
        };
      case 'tools/call':
        return callTool(rpc.params?.name, rpc.params?.arguments);
      default: {
        const unknownMethod = new Error(`Method not found: ${rpc.method}`);
        unknownMethod.code = -32601;
        throw unknownMethod;
      }
    }
  }

  const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');

  createInterface({ input: process.stdin }).on('line', async (line) => {
    if (!line.trim()) return;
    let rpc;
    try {
      rpc = JSON.parse(line);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    // Notifications (no id) need no reply.
    if (rpc.id === undefined || rpc.id === null) return;
    try {
      send({ jsonrpc: '2.0', id: rpc.id, result: await handleRpc(rpc) });
    } catch (error) {
      send({
        jsonrpc: '2.0',
        id: rpc.id,
        error: { code: error.code ?? -32603, message: String(error?.message ?? error) },
      });
    }
  });
}
