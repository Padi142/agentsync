import { contract, type Machine, type ProcedureMeta, type TemplateIssue } from '@agentsync/contract';
import { hasConflictMarkers, isSettableVariableName, validate } from '@agentsync/template';
import { implement, ORPCError } from '@orpc/server';
import type { AuthSession } from '../auth';
import {
  conflictsUrl, countOpenConflicts, createConflict, discardConflict, getConflict,
  listOpenConflicts, resolveConflict,
} from '../db/conflicts';
import {
  authenticateMachine, getMachine, listMachines, revokeMachine, updateMachine,
} from '../db/machines';
import { getTemplate, putTemplate, templateHistory, templateRevisionText } from '../db/templates';
import { getVariables, putVariables, variablesHistory } from '../db/variables';
import { pollDeviceFlow, startDeviceFlow } from '../device';
import { toolCallsService } from '../connections/calls';
import { ConnectError, connectionsService } from '../connections/service';
import type { Env } from '../env';
import { createAgentKey, listAgentKeys, revokeAgentKey } from '../db/agent-keys';
import { getUserSpace } from '../db/spaces';
import { SpaceError, spacesService } from '../spaces/service';
import { RequestLimitError, skillFailure, skillsService, UnknownSkillsError } from '../skills/service';

export interface RPCContext {
  env: Env;
  request: Request;
  /** Loads the browser session on first call. Requests with a Machine token never call it. */
  session: () => Promise<AuthSession>;
}

const os = implement(contract).$context<RPCContext>();

/** A signed-in user, or one of their Machines acting with its token. */
interface Caller {
  userId: string;
  machine: Machine | null;
}

/**
 * Who is calling: a signed-in browser, or a Machine with its token.
 * Accepts only the auth kinds the contract lists in the procedure's meta.
 */
const auth = os.middleware(async ({ context, procedure, next }) => {
  const accepts = (procedure['~orpc'].meta as ProcedureMeta).auth;
  const bearer = context.request.headers.get('Authorization')?.match(/^Bearer (\S+)$/i)?.[1];
  // A request with a token acts as that Machine only, even if a session cookie came too,
  // so a stale cookie (and a WorkOS refresh) never stands in the Machine's way.
  let caller: Caller | null = null;
  if (bearer) {
    if (accepts.includes('machine')) caller = await authenticateMachine(context.env, bearer);
  } else if (accepts.includes('session')) {
    const { user } = await context.session();
    if (user) caller = { userId: user.id, machine: null };
  }
  if (!caller) throw new ORPCError('UNAUTHORIZED');
  return next({ context: caller });
});

/**
 * The Machine `machineId` names, if the caller may reach it: any of a session user's
 * Machines, or only itself for a Machine token. Anything else looks like it does not exist.
 */
async function reachableMachine(context: Caller & { env: Env }, machineId: string) {
  if (context.machine) return context.machine.id === machineId ? context.machine : undefined;
  return getMachine(context.env, context.userId, machineId);
}

/**
 * Why `text` cannot be saved as a Template, or `[]`. A Conflict resolution must also have
 * no markers left. A lone `=======` is allowed: it may be a Markdown heading underline,
 * so clients warn about it with `suspectedConflictMarkers` instead.
 */
function templateIssues(text: string, { resolving = false } = {}): TemplateIssue[] {
  const issue = validate(text);
  const issues: TemplateIssue[] = issue ? [{ message: issue.message, line: issue.line, column: issue.column }] : [];
  if (resolving) {
    const line = text.split('\n').findIndex((l) => hasConflictMarkers(l));
    if (line >= 0) issues.push({ message: 'A Conflict marker is left in the text.', line: line + 1, column: 1 });
  }
  return issues;
}

/** The errors every Skill procedure can throw, by name (see `skillErrors` in the contract). */
interface SkillErrors {
  NOT_FOUND: () => Error;
  UNSUPPORTED_SKILL: (options: { data: { reason: string } }) => Error;
  SKILL_NAME_TAKEN: () => Error;
  NO_MATCHING_COMMIT: () => Error;
  UPSTREAM_UNAVAILABLE: () => Error;
}

/** Run a Skills service call, turning its failures into the contract's errors. */
async function skillCall<T>(errors: SkillErrors, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const failure = skillFailure(error);
    if (!failure) throw error;
    console.warn(`Skills call failed: ${failure.code}: ${(error as Error).message}`);
    throw failure.code === 'UNSUPPORTED_SKILL' ? errors.UNSUPPORTED_SKILL({ data: { reason: failure.reason } }) : errors[failure.code]();
  }
}

/** Run a Skill Request call: its own failures first, then the Skills ones. */
async function requestCall<T>(
  errors: SkillErrors & {
    UNKNOWN_SKILLS: (options: { data: { unknown: string[]; available: string[] } }) => Error;
    REQUEST_LIMIT: (options: { message: string }) => Error;
  },
  work: () => Promise<T>,
): Promise<T> {
  return skillCall(errors, async () => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof UnknownSkillsError) throw errors.UNKNOWN_SKILLS({ data: { unknown: error.unknown, available: error.available } });
      if (error instanceof RequestLimitError) throw errors.REQUEST_LIMIT({ message: error.message });
      throw error;
    }
  });
}

/** Run a call that fails only with `NOT_FOUND` (or `SKILL_NAME_TAKEN`, where the contract lists it). */
async function notFoundCall<T>(errors: { NOT_FOUND: () => Error; SKILL_NAME_TAKEN?: () => Error }, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const failure = skillFailure(error);
    if (failure?.code === 'NOT_FOUND') throw errors.NOT_FOUND();
    if (failure?.code === 'SKILL_NAME_TAKEN' && errors.SKILL_NAME_TAKEN) throw errors.SKILL_NAME_TAKEN();
    throw error;
  }
}

/** The session user's Space `spaceId`; another user's Space looks like it does not exist. */
async function ownSpace(context: Caller & { env: Env }, spaceId: string, errors: { NOT_FOUND: () => Error }) {
  const row = await getUserSpace(context.env, context.userId, spaceId);
  if (!row) throw errors.NOT_FOUND();
  return row;
}

/** Run a Spaces service call, turning its `NOT_FOUND` into the contract's error. */
async function spaceCall<T>(errors: { NOT_FOUND: () => Error }, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof SpaceError && error.code === 'NOT_FOUND') throw errors.NOT_FOUND();
    throw error;
  }
}

export const router = os.router({
  health: os.health.handler(() => ({ ok: true as const })),
  session: os.session.handler(async ({ context }) => (await context.session()).user),
  template: {
    get: os.template.get.use(auth).handler(({ context }) => getTemplate(context.env, context.userId)),
    put: os.template.put.use(auth).handler(async ({ context, input, errors }) => {
      const issues = templateIssues(input.text);
      if (issues.length) throw errors.INVALID_TEMPLATE({ data: { issues } });
      const result = await putTemplate(context.env, context.userId, input.text, input.expectedRevision);
      if (!result.ok) throw errors.CONFLICT({ data: { currentRevision: result.currentRevision } });
      return result.template;
    }),
    history: os.template.history.use(auth).handler(({ context }) => templateHistory(context.env, context.userId)),
    revision: os.template.revision.use(auth).handler(async ({ context, input, errors }) => {
      const revision = await templateRevisionText(context.env, context.userId, input.revision);
      if (!revision) throw errors.NOT_FOUND();
      return revision;
    }),
    // Old revisions were validated when saved, so a rollback is not validated again.
    rollback: os.template.rollback.use(auth).handler(async ({ context, input, errors }) => {
      const revision = await templateRevisionText(context.env, context.userId, input.revision);
      if (!revision) throw errors.NOT_FOUND();
      const result = await putTemplate(context.env, context.userId, revision.text, input.expectedRevision);
      if (!result.ok) throw errors.CONFLICT({ data: { currentRevision: result.currentRevision } });
      return result.template;
    }),
  },
  machines: {
    list: os.machines.list.use(auth).handler(({ context }) => listMachines(context.env, context.userId)),
    get: os.machines.get.use(auth).handler(async ({ context, input, errors }) => {
      const found = await reachableMachine(context, input.machineId);
      if (!found) throw errors.NOT_FOUND();
      return found;
    }),
    update: os.machines.update.use(auth).handler(async ({ context, input, errors }) => {
      if (!await reachableMachine(context, input.machineId)) throw errors.NOT_FOUND();
      // The hostname is the computer's own: only the Machine reports it, a person cannot edit it.
      if (input.hostname !== undefined && !context.machine) {
        throw new ORPCError('FORBIDDEN', { message: 'Only the Machine itself can change its hostname.' });
      }
      const updated = await updateMachine(context.env, context.userId, input.machineId, input);
      if (!updated) throw errors.NOT_FOUND();
      return updated;
    }),
    revoke: os.machines.revoke.use(auth).handler(async ({ context, input, errors }) => {
      if (!await reachableMachine(context, input.machineId) ||
          !await revokeMachine(context.env, context.userId, input.machineId)) {
        throw errors.NOT_FOUND();
      }
    }),
    deviceStart: os.machines.deviceStart.handler(({ context }) => startDeviceFlow(context.env)),
    devicePoll: os.machines.devicePoll.handler(({ context, input }) => pollDeviceFlow(context.env, input)),
    sync: os.machines.sync.use(auth).handler(async ({ context }) => {
      const machine = context.machine!; // `sync` accepts only Machine tokens.
      const [template, variables, openConflicts, skills] = await Promise.all([
        getTemplate(context.env, context.userId),
        getVariables(context.env, machine.id),
        countOpenConflicts(context.env, context.userId),
        skillsService(context.env).desired(context.userId, machine.id),
      ]);
      return {
        machine,
        template,
        variables,
        openConflicts: { count: openConflicts, url: conflictsUrl(context.env) },
        skills,
      };
    }),
  },
  variables: {
    get: os.variables.get.use(auth).handler(async ({ context, input, errors }) => {
      if (!await reachableMachine(context, input.machineId)) throw errors.NOT_FOUND();
      return getVariables(context.env, input.machineId);
    }),
    put: os.variables.put.use(auth).handler(async ({ context, input, errors }) => {
      if (!await reachableMachine(context, input.machineId)) throw errors.NOT_FOUND();
      const names = Object.keys(input.variables).filter((name) => !isSettableVariableName(name));
      if (names.length) throw errors.INVALID_VARIABLE_NAME({ data: { names } });
      const result = await putVariables(context.env, input.machineId, input.variables, input.expectedRevision);
      if (!result.ok) throw errors.CONFLICT({ data: { currentRevision: result.currentRevision } });
      return result.variables;
    }),
    history: os.variables.history.use(auth).handler(async ({ context, input, errors }) => {
      if (!await reachableMachine(context, input.machineId)) throw errors.NOT_FOUND();
      return variablesHistory(context.env, input.machineId);
    }),
  },
  conflicts: {
    create: os.conflicts.create.use(auth).handler(async ({ context, input, errors }) => {
      const created = await createConflict(context.env, context.userId, input.baseRevision, input.text);
      if (!created) throw errors.NOT_FOUND();
      return created;
    }),
    list: os.conflicts.list.use(auth).handler(({ context }) => listOpenConflicts(context.env, context.userId)),
    get: os.conflicts.get.use(auth).handler(async ({ context, input, errors }) => {
      const found = await getConflict(context.env, context.userId, input.conflictId);
      if (!found) throw errors.NOT_FOUND();
      return found;
    }),
    resolve: os.conflicts.resolve.use(auth).handler(async ({ context, input, errors }) => {
      const open = await getConflict(context.env, context.userId, input.conflictId);
      if (open?.status !== 'open') throw errors.NOT_FOUND();
      const issues = templateIssues(input.text, { resolving: true });
      if (issues.length) throw errors.INVALID_TEMPLATE({ data: { issues } });
      const result = await resolveConflict(context.env, context.userId, input.conflictId, input.text, input.expectedRevision);
      if (result.ok) return { conflict: result.conflict, template: result.template };
      if (result.reason === 'not_found') throw errors.NOT_FOUND();
      throw errors.CONFLICT({ data: { currentRevision: result.currentRevision } });
    }),
    discard: os.conflicts.discard.use(auth).handler(async ({ context, input, errors }) => {
      const discarded = await discardConflict(context.env, context.userId, input.conflictId);
      if (!discarded) throw errors.NOT_FOUND();
      return discarded;
    }),
  },
  skills: {
    overview: os.skills.overview.use(auth).handler(({ context }) => skillsService(context.env).overview(context.userId)),
    search: os.skills.search.use(auth).handler(({ context, input, errors }) =>
      skillCall(errors, () => skillsService(context.env).search(input.query))),
    inspect: os.skills.inspect.use(auth).handler(({ context, input, errors }) =>
      skillCall(errors, () => skillsService(context.env).inspect(input.repo, input.name))),
    audits: os.skills.audits.use(auth).handler(({ context, input, errors }) =>
      skillCall(errors, () => skillsService(context.env).audits(input.repo, input.names))),
    collection: os.skills.collection.use(auth).handler(({ context, input, errors }) =>
      skillCall(errors, () => skillsService(context.env).collection(input))),
    setIgnored: os.skills.setIgnored.use(auth).handler(({ context, input }) =>
      skillsService(context.env).setIgnored(context.userId, input.repo, input.names, input.ignored)),
    add: os.skills.add.use(auth).handler(({ context, input, errors }) =>
      skillCall(errors, () => skillsService(context.env).add(context.userId, input))),
    addMany: os.skills.addMany.use(auth).handler(({ context, input, errors }) =>
      skillCall(errors, () => skillsService(context.env).addMany(context.userId, input))),
    assign: os.skills.assign.use(auth).handler(({ context, input, errors }) =>
      skillCall(errors, () => skillsService(context.env).assign(context.userId, input.skillId, input.assignment))),
    update: os.skills.update.use(auth).handler(({ context, input, errors }) =>
      skillCall(errors, () => skillsService(context.env).update(context.userId, input.skillId, input.commit))),
    updateAll: os.skills.updateAll.use(auth).handler(({ context }) => skillsService(context.env).updateAll(context.userId)),
    remove: os.skills.remove.use(auth).handler(({ context, input, errors }) =>
      skillCall(errors, () => skillsService(context.env).remove(context.userId, input.skillId))),
    setAutoUpdate: os.skills.setAutoUpdate.use(auth).handler(({ context, input, errors }) =>
      skillCall(errors, () => skillsService(context.env).setAutoUpdate(context.userId, input.skillId, input.autoUpdate))),
    settings: os.skills.settings.use(auth).handler(({ context, input }) => skillsService(context.env).settings(context.userId, input)),
    history: os.skills.history.use(auth).handler(({ context, input, errors }) =>
      skillCall(errors, () => skillsService(context.env).history(context.userId, input.skillId))),
    diff: os.skills.diff.use(auth).handler(({ context, input, errors }) =>
      skillCall(errors, () => skillsService(context.env).diff(context.userId, input.skillId, input.base, input.head))),
    report: os.skills.report.use(auth).handler(async ({ context, input }) => {
      const machine = context.machine!; // `report` accepts only Machine tokens.
      await skillsService(context.env).report(machine.id, input.scan, input.results, input.partial);
    }),
    request: os.skills.request.use(auth).handler(({ context, input, errors }) =>
      // `request` accepts only Machine tokens.
      requestCall(errors, () => skillsService(context.env).request(context.userId, context.machine!, input))),
    getRequest: os.skills.getRequest.use(auth).handler(({ context, input, errors }) =>
      notFoundCall(errors, () => skillsService(context.env).getRequest(context.userId, input.requestId, context.machine?.id))),
    approveRequest: os.skills.approveRequest.use(auth).handler(({ context, input, errors }) =>
      notFoundCall(errors, () => skillsService(context.env).approveRequest(context.userId, input.requestId, input.names, input.assignment))),
    rejectRequest: os.skills.rejectRequest.use(auth).handler(({ context, input, errors }) =>
      notFoundCall(errors, () => skillsService(context.env).rejectRequest(context.userId, input.requestId))),
  },
  spaces: {
    create: os.spaces.create.use(auth).handler(async ({ context, input, errors }) => {
      try {
        return await spacesService(context.env).create(context.userId, input);
      } catch (error) {
        if (error instanceof SpaceError && error.code === 'QUOTA_EXCEEDED') throw errors.QUOTA_EXCEEDED({ message: error.message });
        throw error;
      }
    }),
    list: os.spaces.list.use(auth).handler(({ context }) => spacesService(context.env).list(context.userId)),
    get: os.spaces.get.use(auth).handler(async ({ context, input, errors }) =>
      spacesService(context.env).detail(await ownSpace(context, input.spaceId, errors))),
    update: os.spaces.update.use(auth).handler(async ({ context, input, errors }) => {
      const service = spacesService(context.env);
      const row = await ownSpace(context, input.spaceId, errors);
      return service.dashboard(await spaceCall(errors, () => service.update(row, input)));
    }),
    rotateLink: os.spaces.rotateLink.use(auth).handler(async ({ context, input, errors }) => {
      const service = spacesService(context.env);
      const row = await ownSpace(context, input.spaceId, errors);
      return service.dashboard(await spaceCall(errors, () => service.rotateLink(row)));
    }),
    delete: os.spaces.delete.use(auth).handler(async ({ context, input, errors }) => {
      const row = await ownSpace(context, input.spaceId, errors);
      await spaceCall(errors, () => spacesService(context.env).remove(row));
    }),
    deleteFile: os.spaces.deleteFile.use(auth).handler(async ({ context, input, errors }) => {
      const service = spacesService(context.env);
      const row = await ownSpace(context, input.spaceId, errors);
      await spaceCall(errors, () => service.deleteFile(row, input.path));
      return service.detail((await getUserSpace(context.env, context.userId, row.id)) ?? row);
    }),
  },
  agentKeys: {
    list: os.agentKeys.list.use(auth).handler(({ context }) => listAgentKeys(context.env, context.userId)),
    create: os.agentKeys.create.use(auth).handler(async ({ context, input, errors }) => {
      const created = await createAgentKey(context.env, context.userId, input.name);
      if (!created) throw errors.KEY_LIMIT();
      return created;
    }),
    revoke: os.agentKeys.revoke.use(auth).handler(async ({ context, input, errors }) => {
      if (!await revokeAgentKey(context.env, context.userId, input.keyId)) throw errors.NOT_FOUND();
    }),
  },
  connections: {
    list: os.connections.list.use(auth).handler(({ context }) => connectionsService(context.env).list(context.userId)),
    create: os.connections.create.use(auth).handler(async ({ context, input, errors }) => {
      try {
        return await connectionsService(context.env).create(context.userId, input);
      } catch (error) {
        if (error instanceof ConnectError) throw errors[error.code]({ message: error.message });
        throw error;
      }
    }),
    refresh: os.connections.refresh.use(auth).handler(async ({ context, input, errors }) => {
      try {
        const result = await connectionsService(context.env).refresh(context.userId, input.connectionId, input.key);
        if (result) return result;
      } catch (error) {
        if (error instanceof ConnectError) throw errors.CONNECT_FAILED({ message: error.message });
        throw error;
      }
      throw errors.NOT_FOUND();
    }),
    update: os.connections.update.use(auth).handler(async ({ context, input, errors }) => {
      const updated = await connectionsService(context.env).update(context.userId, input.connectionId, input);
      if (!updated) throw errors.NOT_FOUND();
      return updated;
    }),
    remove: os.connections.remove.use(auth).handler(async ({ context, input, errors }) => {
      if (!await connectionsService(context.env).remove(context.userId, input.connectionId)) throw errors.NOT_FOUND();
    }),
  },
  toolCalls: {
    list: os.toolCalls.list.use(auth).handler(({ context }) => toolCallsService(context.env).list(context.userId)),
    decide: os.toolCalls.decide.use(auth).handler(async ({ context, input, errors }) => {
      if (!await toolCallsService(context.env).decide(context.userId, input.callId, input.approve)) throw errors.NOT_WAITING();
    }),
  },
});

export type AppRouter = typeof router;

export function createRPCContext(request: Request, env: Env, session: () => Promise<AuthSession>) {
  return { env, request, session } satisfies RPCContext;
}
