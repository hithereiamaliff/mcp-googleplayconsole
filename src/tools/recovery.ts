/**
 * App recovery actions: remote in-app updates pushed to users stuck on a broken
 * release. (From OrellBuehler/play-console-mcp v0.6.1, MIT; see NOTICE.)
 *
 * Recovery actions are outside the edits workflow: there is no dry run, and a
 * deployed action reaches users right away.
 */

import { z } from 'zod';
import { appPath, seg } from '../google/client.js';
import { InputError } from '../google/errors.js';
import { table } from '../utils/format.js';
import {
  defineTool,
  DESTRUCTIVE,
  formatResult,
  packageNameSchema,
  READ_ONLY,
  resolvePackage,
  responseFormatSchema,
  textResult,
  UPDATE,
  versionCodesSchema,
  WRITE,
  writeResult,
} from './shared.js';

const recoveryPath = (pkg: string) => `${appPath(pkg)}/appRecoveries`;
const recoveryIdSchema = () => z.string().trim().regex(/^[A-Za-z0-9_-]{1,100}$/, 'A recovery action ID').describe('appRecoveryId of the action, from play_list_recovery_actions');

const targetingShape = () => ({
  all_users: z.boolean().default(false).describe('Target every user of the app (not combined with the other targeting fields)'),
  region_codes: z.array(z.string().regex(/^[A-Z]{2}$/, 'Two-letter region code')).min(1).max(250).optional().describe('Only users in these regions, e.g. ["MY","SG"]'),
  sdk_levels: z.array(z.coerce.string().regex(/^\d{1,3}$/, 'An Android API level')).min(1).max(50).optional().describe('Only users on these Android API levels, e.g. ["33","34"]'),
  version_codes: versionCodesSchema('Only users on these app version codes, e.g. ["415"]').optional(),
});

function buildTargeting(args: { all_users: boolean; region_codes?: string[]; sdk_levels?: string[]; version_codes?: string[] }): Record<string, unknown> {
  const specific = Boolean(args.region_codes?.length || args.sdk_levels?.length || args.version_codes?.length);
  if (args.all_users && specific) throw new InputError('all_users can\'t be combined with region_codes, sdk_levels or version_codes.');
  if (!args.all_users && !specific) throw new InputError('No targeting given: pass all_users: true, or region_codes / sdk_levels / version_codes.');
  if (args.all_users) return { allUsers: { isAllUsersRequested: true } };
  return {
    ...(args.region_codes?.length ? { regions: { regionCode: args.region_codes } } : {}),
    ...(args.sdk_levels?.length ? { androidSdks: { sdkLevels: args.sdk_levels } } : {}),
    ...(args.version_codes?.length ? { versionList: { versionCodes: args.version_codes } } : {}),
  };
}

interface RecoveryAction {
  appRecoveryId?: string;
  status?: string;
  targeting?: Record<string, unknown>;
  createTime?: string;
  deployTime?: string;
  cancelTime?: string;
  lastUpdateTime?: string;
}

export const listRecoveryActions = defineTool({
  name: 'play_list_recovery_actions',
  title: 'List app recovery actions',
  group: 'recovery',
  description:
    'List the app recovery actions that target a version code, with ID, status (DRAFT, ACTIVE, CANCELED, GENERATION_IN_' +
    'PROGRESS, GENERATION_FAILED), targeting and times. Recovery actions push a remote in-app update to users stuck on a ' +
    'broken release; confirm which version is broken first (play_compare_vitals_by_version, play_search_error_issues).',
  inputSchema: {
    version_code: z.coerce.string().regex(/^\d{1,10}$/, 'A version code').describe('Version code the actions target, e.g. "415" (Google requires it)'),
    package_name: packageNameSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const data = await ctx.getClient().get<{ recoveryActions?: RecoveryAction[] }>('publisher', recoveryPath(pkg), { versionCode: args.version_code });
    const actions = (data?.recoveryActions ?? []).map(a => ({
      app_recovery_id: a.appRecoveryId ?? '',
      status: a.status ?? null,
      targeting: a.targeting ?? null,
      created: a.createTime ?? null,
      deployed: a.deployTime ?? null,
      cancelled: a.cancelTime ?? null,
    }));
    return formatResult(
      args.response_format,
      () => {
        const lines = [`## Recovery actions for version ${args.version_code} of \`${pkg}\``, ''];
        if (!actions.length) return [...lines, 'No recovery actions for this version code.'].join('\n');
        lines.push(table(['ID', 'Status', 'Targeting', 'Created', 'Deployed', 'Cancelled'], actions.map(a => [a.app_recovery_id, a.status ?? '', JSON.stringify(a.targeting ?? {}), a.created ?? '', a.deployed ?? '', a.cancelled ?? ''])));
        return lines.join('\n');
      },
      () => ({ package_name: pkg, version_code: args.version_code, count: actions.length, recovery_actions: actions }),
    );
  },
});

export const createRecoveryAction = defineTool({
  name: 'play_create_recovery_action',
  title: 'Create a draft recovery action',
  group: 'recovery',
  description:
    'Create a DRAFT app recovery action that will push a remote in-app update to the targeted users. It does nothing until ' +
    'play_deploy_recovery_action. Target everyone, or users by region, Android API level or app version code. No dry run.',
  inputSchema: { ...targetingShape(), package_name: packageNameSchema() },
  annotations: WRITE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const created = await ctx.getClient().request<RecoveryAction>('publisher', 'POST', recoveryPath(pkg), {
      body: { targeting: buildTargeting(args), remoteInAppUpdate: { isRemoteInAppUpdateRequested: true } },
    });
    return writeResult(`✅ Created draft recovery action ${created?.appRecoveryId ?? ''} for \`${pkg}\`. Deploy it with play_deploy_recovery_action.`, created);
  },
});

export const deployRecoveryAction = defineTool({
  name: 'play_deploy_recovery_action',
  title: 'Deploy a recovery action',
  group: 'recovery',
  description:
    'Deploy a draft app recovery action: the remote in-app update starts for the targeted users right away. Users see it, ' +
    'and there is no dry run: confirm the targeting with play_list_recovery_actions and the person first. Stop it with ' +
    'play_cancel_recovery_action.',
  inputSchema: { recovery_id: recoveryIdSchema(), package_name: packageNameSchema() },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    await ctx.getClient().request('publisher', 'POST', `${recoveryPath(pkg)}/${seg(args.recovery_id)}:deploy`, { body: {} });
    return textResult(`🚀 Deployed recovery action ${args.recovery_id} (\`${pkg}\`): targeted users are being asked to update.`);
  },
});

export const addRecoveryTargeting = defineTool({
  name: 'play_add_recovery_targeting',
  title: 'Widen a recovery action\'s targeting',
  group: 'recovery',
  description:
    'Add regions, Android API levels or version codes to an existing recovery action (or switch it to all users). ' +
    'Targeting can only be widened, never narrowed.',
  inputSchema: { recovery_id: recoveryIdSchema(), ...targetingShape(), package_name: packageNameSchema() },
  annotations: UPDATE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    await ctx.getClient().request('publisher', 'POST', `${recoveryPath(pkg)}/${seg(args.recovery_id)}:addTargeting`, { body: { targetingUpdate: buildTargeting(args) } });
    return textResult(`✅ Widened the targeting of recovery action ${args.recovery_id} (\`${pkg}\`).`);
  },
});

export const cancelRecoveryAction = defineTool({
  name: 'play_cancel_recovery_action',
  title: 'Cancel a recovery action',
  group: 'recovery',
  description:
    'Cancel an app recovery action: users who haven\'t received the remote update yet won\'t get it; users already updated ' +
    'keep the update. Can\'t be resumed.',
  inputSchema: { recovery_id: recoveryIdSchema(), package_name: packageNameSchema() },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    await ctx.getClient().request('publisher', 'POST', `${recoveryPath(pkg)}/${seg(args.recovery_id)}:cancel`, { body: {} });
    return textResult(`🛑 Cancelled recovery action ${args.recovery_id} (\`${pkg}\`).`);
  },
});

export const recoveryTools = [listRecoveryActions, createRecoveryAction, deployRecoveryAction, addRecoveryTargeting, cancelRecoveryAction];
