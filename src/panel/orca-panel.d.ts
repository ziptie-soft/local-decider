/**
 * The part of `orca` and `orca/jsx-runtime` that `panel.tsx` uses, written out as ambient types so
 * the package typechecks without the generated `.orca/types` (see `../orca-types.ts`). Orca supplies
 * the real module when it loads the panel. When `orca plugin types` has written `.orca/types`, run
 * the Orca checks in a copy without this file, so the two declarations do not meet.
 */
declare module 'orca' {
  export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
  export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
  export type Gap = 'none' | 'xs' | 'sm' | 'md' | 'lg';
  export type IconName = string;
  export type OrcaNode = unknown;

  export interface Atom<T> {
    readonly __value?: T;
  }
  export function atom<T>(initial: T): Atom<T>;
  export function atom<T>(
    key: string,
    initial: T,
    options?: { persist?: 'plugin' | 'workspace' },
  ): Atom<T>;
  export function read<T>(a: Atom<T>): T;
  export function set<T>(a: Atom<T>, value: T): void;
  export function update<T>(a: Atom<T>, updater: (previous: T) => T): void;

  export interface Disposable {
    dispose(): void;
  }
  export interface PanelContext {
    readonly subscriptions: Disposable[];
    readonly signal: AbortSignal;
    readonly visible: Atom<boolean>;
  }
  export const plugin: {
    request(name: string, input?: Json, options?: { timeoutMs?: number }): Promise<Json>;
    on(event: string, handler: (payload: Json) => void): Disposable;
  };
  export const shell: { openExternal(url: string): Promise<void> };

  interface Children {
    children?: unknown;
  }
  export function Stack(props: Children & { key?: string; gap?: Gap }): OrcaNode;
  export function Row(props: Children & { gap?: Gap; justify?: string; align?: string }): OrcaNode;
  export function Text(
    props: Children & {
      key?: string;
      tone?: Tone;
      muted?: boolean;
      size?: string;
      weight?: string;
    },
  ): OrcaNode;
  export function Grid(props: Children & { columns?: 1 | 2 | 3 | 4 | 5 | 6; gap?: Gap }): OrcaNode;
  export function Heading(props: Children & { level?: 1 | 2 | 3 }): OrcaNode;
  export function Badge(props: Children & { tone?: Tone }): OrcaNode;
  export function Button(
    props: Children & {
      tone?: Tone;
      variant?: string;
      icon?: IconName;
      tooltip?: string;
      disabled?: boolean;
      onPress?: () => unknown;
    },
  ): OrcaNode;
  export function IconButton(props: {
    icon: IconName;
    label: string;
    tooltip?: string;
    disabled?: boolean;
    onPress?: () => unknown;
  }): OrcaNode;
  export function Card(props: Children & { title?: string; description?: string }): OrcaNode;
  export function Callout(props: Children & { tone?: Tone; title?: string }): OrcaNode;
  export function KeyValue(props: {
    label?: string;
    items: readonly { label: string; value: string }[];
  }): OrcaNode;
  export function RadioGroup(props: {
    label: string;
    value?: string;
    options: readonly { value: string; label: string; description?: string }[];
    orientation?: 'vertical' | 'horizontal';
    disabled?: boolean;
    onChange?: (value: string) => void;
  }): OrcaNode;
  export function Select(props: {
    label: string;
    labelHidden?: boolean;
    value?: string;
    placeholder?: string;
    options: readonly { value: string; label: string; disabled?: boolean }[];
    disabled?: boolean;
    onChange?: (value: string) => void;
  }): OrcaNode;
  export function Switch(props: {
    label: string;
    checked?: boolean;
    disabled?: boolean;
    onChange?: (checked: boolean) => void;
  }): OrcaNode;
  export function Tabs(
    props: Children & {
      label: string;
      value?: string;
      defaultValue?: string;
      onChange?: (value: string) => void;
    },
  ): OrcaNode;
  export function Tab(
    props: Children & { value: string; label: string; icon?: IconName; disabled?: boolean },
  ): OrcaNode;
  export function Table(props: {
    label: string;
    columns: readonly {
      key: string;
      label: string;
      align?: 'start' | 'center' | 'end';
      width?: 'auto' | 'xs' | 'sm' | 'md' | 'lg';
      minWidth?: 'auto' | 'xs' | 'sm' | 'md';
      hideBelow?: 'sm' | 'md';
    }[];
    rows: readonly { key: string; cells: Readonly<Record<string, string>> }[];
    selectionMode?: 'none' | 'single' | 'multiple';
    selected?: readonly string[];
    emptyText?: string;
    maxHeight?: 'sm' | 'md' | 'lg' | 'none';
    onSelectionChange?: (selection: { keys: string[] }) => void;
  }): OrcaNode;
  export function Progress(props: {
    key?: string;
    label: string;
    labelHidden?: boolean;
    value?: number;
  }): OrcaNode;
  export function Collapsible(props: Children & { title: string }): OrcaNode;
  export function Code(props: Children & { block?: boolean }): OrcaNode;
  export function Link(props: Children & { onPress?: () => unknown }): OrcaNode;
  export function EmptyState(props: { title: string; description?: string }): OrcaNode;
  export function Input(props: {
    label: string;
    labelHidden?: boolean;
    value?: string;
    defaultValue?: string;
    placeholder?: string;
    type?: 'text' | 'search' | 'password';
    maxLength?: number;
    invalid?: boolean;
    disabled?: boolean;
    onChange?: (value: string) => void;
    onSubmit?: (value: string) => void;
  }): OrcaNode;
  /** The plugin's settings (`settings:own`): the panel writes the ones the manifest declares. */
  export const settings: { set(key: string, value: string | number | boolean): Promise<void> };
  /** The plugin's secrets (`secrets:own`). No `get`: the panel writes the token, never reads it. */
  export const secrets: {
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
  };
}

declare module 'orca/jsx-runtime' {
  export const Fragment: unique symbol;
  export function jsx(type: unknown, props: unknown, key?: string): unknown;
  export function jsxs(type: unknown, props: unknown, key?: string): unknown;
  export namespace JSX {
    type Element = unknown;
    interface ElementChildrenAttribute {
      children: unknown;
    }
    interface IntrinsicElements {}
  }
}

/** What `panel.check.ts` uses: `orca plugin check` supplies the real module; Orca never loads it. */
declare module 'orca/testing' {
  export function defineCheck(scenarios: Record<string, Record<string, unknown>>): unknown;
}
