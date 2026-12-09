/**
 * Developer account users and their per-app permissions (grants).
 * (From OrellBuehler/play-console-mcp v0.6.1, MIT; see NOTICE.)
 *
 * These work on the whole developer account, not one app, and need the
 * account's "Admin" permission. The developer account ID can't be looked up
 * through the API: it is the number in the Play Console URL.
 */

import { z } from 'zod';
import { seg } from '../google/client.js';
import { InputError } from '../google/errors.js';
import { table } from '../utils/format.js';
import {
  defineTool,
  DESTRUCTIVE,
  developerIdSchema,
  formatResult,
  packageNameSchema,
  READ_ONLY,
  resolveDeveloper,
  resolvePackage,
  responseFormatSchema,
  textResult,
  UPDATE,
  WRITE,
  writeResult,
} from './shared.js';

// Google's permission names (DeveloperLevelPermission / AppLevelPermission). Kept as a pattern rather than a
// closed list so permissions Google adds later still work; Google rejects unknown names itself.
const emailSchema = (description = 'Email address of the user (play_list_users shows them)') => z.string().trim().email().max(320).describe(description);

const accountPermissionsSchema = () =>
  z
    .array(z.string().regex(/^CAN_[A-Z_]+_GLOBAL$/, 'An account-wide permission such as CAN_VIEW_NON_FINANCIAL_DATA_GLOBAL'))
    .max(40)
    .describe(
      'Permissions on EVERY app in the account, e.g. ["CAN_VIEW_NON_FINANCIAL_DATA_GLOBAL","CAN_REPLY_TO_REVIEWS_GLOBAL"]. Others: ' +
        'CAN_VIEW_FINANCIAL_DATA_GLOBAL, CAN_VIEW_APP_QUALITY_GLOBAL, CAN_MANAGE_TRACK_APKS_GLOBAL (release to testing), ' +
        'CAN_MANAGE_PUBLIC_APKS_GLOBAL (release to production), CAN_MANAGE_TRACK_USERS_GLOBAL, CAN_MANAGE_PUBLIC_LISTING_GLOBAL, ' +
        'CAN_MANAGE_APP_CONTENT_GLOBAL, CAN_MANAGE_ORDERS_GLOBAL, CAN_MANAGE_DRAFT_APPS_GLOBAL, CAN_MANAGE_DEEPLINKS_GLOBAL, ' +
        'CAN_MANAGE_PERMISSIONS_GLOBAL (admin). [] for a user who only gets per-app grants.',
    );

const appPermissionsSchema = () =>
  z
    .array(z.string().regex(/^CAN_[A-Z_]+$/, 'An app permission such as CAN_REPLY_TO_REVIEWS'))
    .min(1)
    .max(40)
    .describe(
      'Permissions on this one app, e.g. ["CAN_VIEW_NON_FINANCIAL_DATA","CAN_REPLY_TO_REVIEWS"]. Others: CAN_VIEW_FINANCIAL_DATA, ' +
        'CAN_VIEW_APP_QUALITY (vitals), CAN_MANAGE_TRACK_APKS (release to testing), CAN_MANAGE_PUBLIC_APKS (release to production), ' +
        'CAN_MANAGE_TRACK_USERS, CAN_MANAGE_PUBLIC_LISTING, CAN_MANAGE_APP_CONTENT, CAN_MANAGE_ORDERS, CAN_MANAGE_DRAFT_APPS, ' +
        'CAN_MANAGE_DEEPLINKS, CAN_MANAGE_PERMISSIONS (admin).',
    );

const expirationSchema = () =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/, 'RFC 3339 UTC time, e.g. 2027-01-01T00:00:00Z')
    .describe('When the user\'s access ends, in the future, e.g. "2027-01-01T00:00:00Z"');

const usersPath = (developer: string) => `/developers/${seg(developer)}/users`;
const userName = (developer: string, email: string) => `developers/${developer}/users/${email}`;

interface User {
  name?: string;
  email?: string;
  accessState?: string;
  developerAccountPermissions?: string[];
  expirationTime?: string;
  grants?: Array<{ packageName?: string; appLevelPermissions?: string[] }>;
  partial?: boolean;
}

export const listUsers = defineTool({
  name: 'play_list_users',
  title: 'List developer account users',
  group: 'users',
  description:
    'List everyone with access to the Play Console developer account: email, access state (invited, access granted, ' +
    'expired...), account-wide permissions, per-app grants and expiry. Needs the account\'s Admin permission.',
  inputSchema: { developer_id: developerIdSchema(), response_format: responseFormatSchema() },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const developer = resolveDeveloper(ctx, args.developer_id);
    // pageSize -1 asks Google for every user in one answer.
    const data = await ctx.getClient().get<{ users?: User[] }>('publisher', usersPath(developer), { pageSize: -1 });
    const users = (data?.users ?? []).map(u => ({
      email: u.email ?? '',
      access_state: u.accessState ?? null,
      account_permissions: u.developerAccountPermissions ?? [],
      grants: (u.grants ?? []).map(g => ({ package_name: g.packageName ?? '', permissions: g.appLevelPermissions ?? [] })),
      expiration_time: u.expirationTime ?? null,
      partial: u.partial ?? false,
    }));
    return formatResult(
      args.response_format,
      () => {
        const lines = [`## Users of developer account ${developer}`, ''];
        if (!users.length) return [...lines, 'No users visible.'].join('\n');
        lines.push(
          table(
            ['Email', 'Access', 'Account-wide permissions', 'Per-app grants', 'Expires'],
            users.map(u => [
              u.email,
              u.access_state ?? '',
              u.account_permissions.map(p => p.replace(/_GLOBAL$/, '')).join(', '),
              u.grants.map(g => `${g.package_name} (${g.permissions.length})`).join(', '),
              u.expiration_time ?? '',
            ]),
          ),
        );
        if (users.some(u => u.partial)) lines.push('', '_Some users show only part of their permissions: this account can\'t see all of them._');
        return lines.join('\n');
      },
      () => ({ developer_id: developer, count: users.length, users }),
    );
  },
});

export const createUser = defineTool({
  name: 'play_create_user',
  title: 'Invite a user to the developer account',
  group: 'users',
  description:
    'Invite someone to the Play Console developer account with account-wide permissions. Google emails them an ' +
    'invitation. For access to single apps only, pass account_permissions [] and add grants with play_create_grant.',
  inputSchema: {
    email: emailSchema('Email address (Google account) to invite'),
    account_permissions: accountPermissionsSchema(),
    expiration_time: expirationSchema().optional(),
    developer_id: developerIdSchema(),
  },
  annotations: WRITE,
  async handler(args, ctx) {
    const developer = resolveDeveloper(ctx, args.developer_id);
    const created = await ctx.getClient().request<User>('publisher', 'POST', usersPath(developer), {
      body: {
        name: userName(developer, args.email),
        email: args.email,
        developerAccountPermissions: args.account_permissions,
        ...(args.expiration_time ? { expirationTime: args.expiration_time } : {}),
      },
    });
    return writeResult(`✅ Invited **${args.email}** to developer account ${developer}.`, created);
  },
});

export const updateUser = defineTool({
  name: 'play_update_user',
  title: 'Change a user\'s account-wide permissions',
  group: 'users',
  description:
    'Change a user\'s account-wide permissions and/or access expiry. account_permissions replaces the whole list, so ' +
    'include every permission to keep (play_list_users shows them). Per-app grants are not touched (use play_update_grant).',
  inputSchema: {
    email: emailSchema(),
    account_permissions: accountPermissionsSchema().optional(),
    expiration_time: expirationSchema().optional(),
    developer_id: developerIdSchema(),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const developer = resolveDeveloper(ctx, args.developer_id);
    const mask = [args.account_permissions !== undefined && 'developerAccountPermissions', args.expiration_time !== undefined && 'expirationTime'].filter(Boolean) as string[];
    if (!mask.length) throw new InputError('Nothing to change: pass account_permissions and/or expiration_time.');
    const saved = await ctx.getClient().request<User>('publisher', 'PATCH', `${usersPath(developer)}/${seg(args.email)}`, {
      body: {
        name: userName(developer, args.email),
        email: args.email,
        ...(args.account_permissions !== undefined ? { developerAccountPermissions: args.account_permissions } : {}),
        ...(args.expiration_time !== undefined ? { expirationTime: args.expiration_time } : {}),
      },
      query: { updateMask: mask.join(',') },
    });
    return writeResult(`✅ Updated ${mask.join(' and ')} of **${args.email}** (developer account ${developer}).`, saved);
  },
});

export const deleteUser = defineTool({
  name: 'play_delete_user',
  title: 'Remove a user from the developer account',
  group: 'users',
  description:
    'Remove a user from the developer account, ending all their access including every per-app grant. To restore it they ' +
    'must be invited again with play_create_user.',
  inputSchema: { email: emailSchema(), developer_id: developerIdSchema() },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const developer = resolveDeveloper(ctx, args.developer_id);
    await ctx.getClient().request('publisher', 'DELETE', `${usersPath(developer)}/${seg(args.email)}`);
    return textResult(`🗑️ Removed **${args.email}** from developer account ${developer}.`);
  },
});

export const createGrant = defineTool({
  name: 'play_create_grant',
  title: 'Give a user permissions on one app',
  group: 'users',
  description:
    'Give an existing user (play_create_user) permissions on one app. The user must not have a grant for this app yet; ' +
    'change one with play_update_grant.',
  inputSchema: { email: emailSchema(), app_permissions: appPermissionsSchema(), package_name: packageNameSchema(), developer_id: developerIdSchema() },
  annotations: WRITE,
  async handler(args, ctx) {
    const developer = resolveDeveloper(ctx, args.developer_id);
    const pkg = resolvePackage(ctx, args.package_name);
    const created = await ctx.getClient().request('publisher', 'POST', `${usersPath(developer)}/${seg(args.email)}/grants`, {
      body: { name: `${userName(developer, args.email)}/grants/${pkg}`, packageName: pkg, appLevelPermissions: args.app_permissions },
    });
    return writeResult(`✅ Granted **${args.email}** ${args.app_permissions.join(', ')} on \`${pkg}\`.`, created);
  },
});

export const updateGrant = defineTool({
  name: 'play_update_grant',
  title: 'Replace a user\'s permissions on one app',
  group: 'users',
  description:
    'Replace the permissions a user has on one app. app_permissions replaces the whole list, so include every permission ' +
    'to keep (the grants in play_list_users).',
  inputSchema: { email: emailSchema(), app_permissions: appPermissionsSchema(), package_name: packageNameSchema(), developer_id: developerIdSchema() },
  annotations: UPDATE,
  async handler(args, ctx) {
    const developer = resolveDeveloper(ctx, args.developer_id);
    const pkg = resolvePackage(ctx, args.package_name);
    const saved = await ctx.getClient().request('publisher', 'PATCH', `${usersPath(developer)}/${seg(args.email)}/grants/${seg(pkg)}`, {
      body: { name: `${userName(developer, args.email)}/grants/${pkg}`, packageName: pkg, appLevelPermissions: args.app_permissions },
      query: { updateMask: 'appLevelPermissions' },
    });
    return writeResult(`✅ **${args.email}** now has ${args.app_permissions.join(', ')} on \`${pkg}\`.`, saved);
  },
});

export const deleteGrant = defineTool({
  name: 'play_delete_grant',
  title: 'Remove a user\'s permissions on one app',
  group: 'users',
  description:
    'Remove all of a user\'s permissions on one app. They stay in the developer account with their account-wide ' +
    'permissions and grants on other apps.',
  inputSchema: { email: emailSchema(), package_name: packageNameSchema(), developer_id: developerIdSchema() },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const developer = resolveDeveloper(ctx, args.developer_id);
    const pkg = resolvePackage(ctx, args.package_name);
    await ctx.getClient().request('publisher', 'DELETE', `${usersPath(developer)}/${seg(args.email)}/grants/${seg(pkg)}`);
    return textResult(`🗑️ Removed **${args.email}**'s permissions on \`${pkg}\`.`);
  },
});

export const userTools = [listUsers, createUser, updateUser, deleteUser, createGrant, updateGrant, deleteGrant];
