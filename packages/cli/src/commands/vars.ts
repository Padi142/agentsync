import type { Context, Outcome } from '../context.js';
import { machineSession } from '../session.js';
import { changeVariables, parseAssignments } from '../variables.js';

/** Show this Machine's Variables, or change them with `--var KEY=VALUE` and `--unset KEY`. */
export async function vars(ctx: Context): Promise<Outcome> {
  const { client, machineId } = machineSession(ctx);
  const set = parseAssignments(ctx.flags.var);
  const changing = Object.keys(set).length > 0 || ctx.flags.unset.length > 0;
  const result = changing
    ? await changeVariables(client, machineId, set, ctx.flags.unset)
    : await client.variables.get({ machineId });
  if (changing) ctx.say(`Saved Variables revision ${result.revision}. Run \`agentsync sync\` to apply them.`);
  else for (const [name, value] of Object.entries(result.variables)) ctx.say(`${name}=${value}`);
  return { data: { variables: result.variables, revision: result.revision } };
}
