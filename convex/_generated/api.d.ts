/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as crons from "../crons.js";
import type * as http from "../http.js";
import type * as identity from "../identity.js";
import type * as liveChannels from "../liveChannels.js";
import type * as mediaAlerts from "../mediaAlerts.js";
import type * as mediaAssets from "../mediaAssets.js";
import type * as mediaJobs from "../mediaJobs.js";
import type * as mediaModel from "../mediaModel.js";
import type * as mediaQuotas from "../mediaQuotas.js";
import type * as mediaUploads from "../mediaUploads.js";
import type * as mediaUptime from "../mediaUptime.js";
import type * as mediaUptimeState from "../mediaUptimeState.js";
import type * as mediaWebhooks from "../mediaWebhooks.js";
import type * as projectInvites from "../projectInvites.js";
import type * as projectKeys from "../projectKeys.js";
import type * as projects from "../projects.js";
import type * as users from "../users.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  crons: typeof crons;
  http: typeof http;
  identity: typeof identity;
  liveChannels: typeof liveChannels;
  mediaAlerts: typeof mediaAlerts;
  mediaAssets: typeof mediaAssets;
  mediaJobs: typeof mediaJobs;
  mediaModel: typeof mediaModel;
  mediaQuotas: typeof mediaQuotas;
  mediaUploads: typeof mediaUploads;
  mediaUptime: typeof mediaUptime;
  mediaUptimeState: typeof mediaUptimeState;
  mediaWebhooks: typeof mediaWebhooks;
  projectInvites: typeof projectInvites;
  projectKeys: typeof projectKeys;
  projects: typeof projects;
  users: typeof users;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
