/** Invented windows, tabs and groups in the shape the extension reports. */
import {
  GroupColor,
  NO_GROUP,
  type Group,
  type Snapshot,
  type Tab,
  type Window,
} from "../../src/protocol";

export function tab(id: number, overrides: Partial<Tab> = {}): Tab {
  return {
    id,
    windowId: 1,
    index: 0,
    url: `https://example.test/page/${id}`,
    title: `Page ${id}`,
    pinned: false,
    active: false,
    audible: false,
    discarded: false,
    groupId: NO_GROUP,
    ...overrides,
  };
}

export function group(id: number, title: string, overrides: Partial<Group> = {}): Group {
  return { id, windowId: 1, title, color: GroupColor.Blue, collapsed: false, ...overrides };
}

/** A window whose tabs get their index and window id from their position. */
export function window(id: number, tabs: Tab[], groups: Group[] = [], focused = true): Window {
  return {
    id,
    focused,
    tabs: tabs.map((t, index) => ({ ...t, index, windowId: id })),
    groups: groups.map((g) => ({ ...g, windowId: id })),
  };
}

export function snapshot(...windows: Window[]): Snapshot {
  return {
    extensionVersion: "0.0.0",
    windows,
    lastFocusedWindowId: windows.find((w) => w.focused)?.id ?? null,
  };
}
