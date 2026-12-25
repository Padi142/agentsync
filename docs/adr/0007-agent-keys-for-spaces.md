# Agents off a Machine use Agent Keys for Spaces

Some agents never run on a computer you could register as a Machine. A chat assistant or a hosted bot is one: it can send HTTP requests, but it can't run the CLI, and some can't use MCP either. Such an agent still needs to create Spaces and upload to them. A signed-in user now makes an **Agent Key** (`ask_…`) for each such agent on the Spaces page. The key works only on the Spaces HTTP routes: it can create Spaces (`POST /api/spaces`), list them (`GET /api/spaces`), and write any Space of the account through `SPACE_WRITER_ROUTES`, just as an owner's Machine token can (ADR 0006). It can't reach oRPC, so the Template, Machines, Variables and Skills stay out of reach, and it can't make Spaces private, rotate their links or revive them. Only a browser session can make or revoke a key, so a key can't make more keys. The server stores only its hash, and revoking deletes it, so the key stops working at once.

The account routes take a Machine token as well, so a Machine can now list Spaces too. That ends ADR 0006's "a Machine token still can't list Spaces". A Write Token still reaches only its own Space.

## Considered Options

- **A headless Machine** (register the agent through the device flow): rejected because a Machine token can also read and write the Template and Conflicts, which a chat assistant has no business touching. And without hooks or Targets, it would show up on the Machines page as a broken Machine.
- **A dashboard "New Space" button, pasting the Write Token into the agent**: rejected as the only path because the user would have to step in for every new Space. The agent can't start one on its own.
- **An MCP server**: rejected because some of these agents can't use MCP. Plain HTTP works for all of them, and an MCP wrapper can still be built on these routes later.
- **Keys that write only the Spaces they made**: rejected for the same reason as ADR 0006. An agent should be able to keep working on a Space another agent began.
