# Agents without MCP call tools through Connections

Some chat assistants can send HTTP requests or drive a browser but can't use MCP. A user adds remote MCP servers as **Connections**, and AgentSync is their MCP client: it holds the credentials and offers the tools as plain HTTP (`TOOL_ROUTES`) to Agent Keys, plus a page at `/agent` for agents that only have a browser.

This widens what an Agent Key can do (ADR 0007), and these agents read untrusted web pages while holding the key. So nothing is given by default: the owner picks the keys for each Connection. A tool that says it only reads can then be called freely. Any other tool holds each call until the owner approves it in a signed-in browser, seeing exactly what would be sent. As with Skill Requests (ADR 0005), a stolen key or a tricked agent can only ask. The owner can change each tool to allowed, ask or off. Whether a tool only reads is the MCP server's own claim, which we trust because the owner chose the server.

An approved call runs in the owner's approving request, not when the agent comes back, since the agent may have stopped by then. Its result waits in D1 for the agent. Agents tend to send a call again after hearing "approved", so until the agent has seen how a call ended, the same call answers with the first one. All calls are logged for 30 days with their arguments, but results are stored only for approved calls.

Credentials (a header, or OAuth tokens) are encrypted in D1 with a key derived from `WORKOS_COOKIE_PASSWORD`. Changing it signs every Connection out. A refresh token often works only once, so a lease on the `connection` row lets one request refresh it while others wait for the result.

Each call opens its own MCP connection, so there is no Durable Object. The costs are one or two extra round trips per call, and no state across calls for servers that keep it per MCP session. Only remote servers over Streamable HTTP work, and those with sign-in must support dynamic client registration. A stdio server needs a process, which a Worker can't run.

## Considered Options

- **Leave approval to the agent ("ask me first" in the prompt)**: rejected because the prompt injection that makes an agent misuse a tool also makes it skip asking.
- **Offer our own MCP server that combines the Connections**: rejected for now because the agents this is for can't use MCP.
