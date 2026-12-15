/**
 * The messages between the command, the host and the extension. The extension exposes only
 * these primitives: none of them activates, focuses, creates, reloads, navigates or closes
 * anything, so no request a client sends can do those things.
 */
import * as z from "zod";

export enum Method {
  Snapshot = "snapshot",
  Group = "group",
  Ungroup = "ungroup",
  MoveTabs = "move-tabs",
  MoveGroup = "move-group",
  UpdateGroup = "update-group",
}

/** Answered by the host itself, without the extension. */
export enum HostMethod {
  Status = "status",
}

export enum GroupColor {
  Grey = "grey",
  Blue = "blue",
  Red = "red",
  Yellow = "yellow",
  Green = "green",
  Pink = "pink",
  Purple = "purple",
  Cyan = "cyan",
  Orange = "orange",
}

/** Chrome's id for "not in a group". */
export const NO_GROUP = -1;

const Id = z.number().int();
const TabIds = z.array(Id).min(1);

export const TabSchema = z.object({
  id: Id,
  windowId: Id,
  index: z.number().int().nonnegative(),
  url: z.string(),
  title: z.string(),
  pinned: z.boolean(),
  active: z.boolean(),
  audible: z.boolean(),
  discarded: z.boolean(),
  groupId: Id,
  lastAccessed: z.number().optional(),
  openerTabId: Id.optional(),
});
export type Tab = z.output<typeof TabSchema>;

export const GroupSchema = z.object({
  id: Id,
  windowId: Id,
  title: z.string(),
  color: z.enum(GroupColor),
  collapsed: z.boolean(),
});
export type Group = z.output<typeof GroupSchema>;

export const WindowSchema = z.object({
  id: Id,
  focused: z.boolean(),
  /** In tab order. */
  tabs: z.array(TabSchema),
  groups: z.array(GroupSchema),
});
export type Window = z.output<typeof WindowSchema>;

export const SnapshotSchema = z.object({
  extensionVersion: z.string(),
  /** Normal, non-incognito windows only. */
  windows: z.array(WindowSchema),
});
export type Snapshot = z.output<typeof SnapshotSchema>;

/**
 * Every change primitive reports whether it called Chrome (`applied`), and the tabs it passed
 * over because they no longer exist (`skipped`).
 */
const Applied = z.object({ applied: z.boolean() });
const AppliedSkipping = Applied.extend({ skipped: z.array(Id) });

export const methods = {
  [Method.Snapshot]: { params: z.object({}), result: SnapshotSchema },
  [Method.Group]: {
    params: z.union([
      z.object({ tabIds: TabIds, groupId: Id }),
      z.object({ tabIds: TabIds, windowId: Id }),
    ]),
    /**
     * `groupId` is NO_GROUP when nothing was grouped: none of the tabs for a new group were
     * open, or the existing group no longer exists.
     */
    result: AppliedSkipping.extend({ groupId: Id }),
  },
  [Method.Ungroup]: { params: z.object({ tabIds: TabIds }), result: AppliedSkipping },
  [Method.MoveTabs]: {
    params: z.object({
      tabIds: TabIds,
      windowId: Id,
      index: z.number().int().nonnegative(),
      /** For a move within a window: tabs no longer in it are passed over, not moved back. */
      from: Id.optional(),
    }),
    /** `elsewhere`: tabs passed over because they are no longer in `from`. */
    result: AppliedSkipping.extend({ elsewhere: z.array(Id) }),
  },
  [Method.MoveGroup]: {
    params: z.object({ groupId: Id, index: z.number().int().nonnegative() }),
    result: Applied,
  },
  [Method.UpdateGroup]: {
    params: z.object({
      groupId: Id,
      title: z.string().optional(),
      color: z.enum(GroupColor).optional(),
      collapsed: z.boolean().optional(),
    }),
    result: Applied,
  },
} as const satisfies Record<Method, { params: z.ZodType; result: z.ZodType }>;

export type Params<M extends Method> = z.output<(typeof methods)[M]["params"]>;
export type Result<M extends Method> = z.output<(typeof methods)[M]["result"]>;

export const HostStatusSchema = z.object({
  hostVersion: z.string(),
  extensionVersion: z.string().nullable(),
  connectedAt: z.string().nullable(),
});
export type HostStatus = z.output<typeof HostStatusSchema>;

const ErrorBody = z.object({ message: z.string() });

/** Command to host. `params` is checked by whoever handles the method. */
export const ClientRequestSchema = z.object({
  id: Id,
  method: z.union([z.enum(Method), z.enum(HostMethod)]),
  params: z.unknown(),
});
export type ClientRequest = z.output<typeof ClientRequestSchema>;

/** Host to command, and extension to host. */
export const ReplySchema = z.union([
  z.object({ id: Id, result: z.unknown() }),
  z.object({ id: Id, error: ErrorBody }),
]);
export type Reply = z.output<typeof ReplySchema>;

/** Host to extension. */
export const NativeRequestSchema = z.object({
  id: Id,
  method: z.enum(Method),
  params: z.unknown(),
});
export type NativeRequest = z.output<typeof NativeRequestSchema>;

/** Extension to host. */
export const ExtensionMessageSchema = z.union([
  z.object({ hello: z.object({ version: z.string() }) }),
  ReplySchema,
]);
