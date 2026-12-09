/**
 * Users: the people on the App Store Connect team and their roles.
 *
 * Adapted from mgcrea/mcp-appstore-connect (src/tools/users.ts, MIT; see NOTICE).
 */

import { z } from 'zod';
import { compact } from '../apple/jsonapi.js';
import { defineTool, limitSchema, listResult, pageTokenSchema, READ_ONLY, responseFormatSchema } from './shared.js';

export const listUsers = defineTool({
  name: 'asc_list_users',
  title: 'List team members',
  group: 'users',
  description:
    'List the people on the App Store Connect team: name, Apple Account (username), roles (ADMIN, APP_MANAGER, ' +
    'DEVELOPER, FINANCE, MARKETING, SALES, CUSTOMER_SUPPORT...), whether they see all apps or only some, and whether ' +
    'they may manage certificates and devices. Reading the team needs an API key with the Admin role.',
  inputSchema: {
    username: z.string().trim().min(3).max(254).optional().describe("Only the person with this Apple Account email (username)"),
    roles: z
      .array(z.string().trim().regex(/^[A-Z_]{2,40}$/, "A role such as 'ADMIN' or 'DEVELOPER'"))
      .min(1)
      .max(15)
      .optional()
      .describe("Only people with one of these roles, e.g. ['ADMIN', 'APP_MANAGER']"),
    limit: limitSchema(50, 200, 'people'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const page = await ctx.getClient().page(
      '/v1/users',
      compact({ 'filter[username]': args.username, 'filter[roles]': args.roles }),
      { limit: args.limit, cursor: args.page_token },
    );
    return listResult(args.response_format, {
      title: 'Team members',
      page,
      what: 'people',
      key: 'users',
      columns: [
        ['Name', row => [row.firstName, row.lastName].filter(Boolean).join(' ')],
        ['Apple Account', row => row.username],
        ['Roles', row => (Array.isArray(row.roles) ? row.roles.join(', ') : '')],
        ['All apps', row => (row.allAppsVisible === true ? 'yes' : row.allAppsVisible === false ? 'some' : '')],
        ['Certificates & devices', row => (row.provisioningAllowed === true ? 'yes' : row.provisioningAllowed === false ? 'no' : '')],
        ['User ID', row => row.id],
      ],
      empty: 'No team members match.',
    });
  },
});

export const userTools = [listUsers];
