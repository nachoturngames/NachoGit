import type { HeadState, UndoStep } from "../types";
import { shortId } from "./format";

/** A tab's undo and redo stacks, for the repository at `path`. The last step of each is next. */
export interface UndoHistory {
  path: string | null;
  undo: UndoStep[];
  redo: UndoStep[];
}

export const EMPTY_HISTORY: UndoHistory = { path: null, undo: [], redo: [] };

const last = <T>(items: T[]): T | undefined => items[items.length - 1];

/** How many steps back undo can go. */
export const HISTORY_LIMIT = 100;

/** Adds a new change made in `path`. It clears the redo stack, as in any editor. */
export function recordStep(h: UndoHistory, path: string, step: UndoStep): UndoHistory {
  const undo = h.path === path ? h.undo : [];
  return { path, undo: [...undo, step].slice(-HISTORY_LIMIT), redo: [] };
}

/** After `step` was undone: it moves from the undo stack to the redo stack. */
export function afterUndo(h: UndoHistory, path: string, step: UndoStep): UndoHistory {
  if (h.path !== path || last(h.undo) !== step) return h;
  return { path, undo: h.undo.slice(0, -1), redo: [...h.redo, step] };
}

/** After `step` was redone: it moves back to the undo stack. */
export function afterRedo(h: UndoHistory, path: string, step: UndoStep): UndoHistory {
  if (h.path !== path || last(h.redo) !== step) return h;
  return { path, undo: [...h.undo, step], redo: h.redo.slice(0, -1) };
}

/** The next step to undo or redo in `path`, if any. */
export function nextStep(h: UndoHistory, path: string | null, direction: "undo" | "redo"): UndoStep | null {
  if (path === null || h.path !== path) return null;
  return last(direction === "undo" ? h.undo : h.redo) ?? null;
}

const SUMMARY_LIMIT = 50;

function quote(summary: string): string {
  const s = summary.length > SUMMARY_LIMIT ? `${summary.slice(0, SUMMARY_LIMIT - 1).trimEnd()}…` : summary;
  return `“${s}”`;
}

function headName(head: HeadState): string {
  return head.branch ?? (head.id ? shortId(head.id) : "nothing");
}

/** What a step did, to follow "Undo" or "Redo": `commit “Fix the build”`. */
export function describeStep(step: UndoStep): string {
  switch (step.kind) {
    case "commit":
      return `${step.amend ? "amend" : "commit"} ${quote(step.summary)}`;
    case "checkout":
      return `checkout of ${headName(step.after)}`;
    case "createBranch":
      return step.switchedFrom ? `creating and checking out ${step.name}` : `creating branch ${step.name}`;
    case "deleteBranch":
      return `deleting branch ${step.name}`;
    case "renameBranch":
      return `renaming ${step.old} to ${step.new}`;
    case "moveHead":
      if (!step.branch) return step.operation;
      switch (step.operation) {
        case "rebase":
          return `rebase of ${step.branch}`;
        case "cherry-pick":
          return `cherry-pick onto ${step.branch}`;
        case "revert":
          return `revert on ${step.branch}`;
        case "patch":
          return `patch applied to ${step.branch}`;
        default:
          return `${step.operation} into ${step.branch}`;
      }
    case "moveBranch":
      return `${step.operation} into ${step.name}`;
    case "reset":
      return `${step.mode} reset of ${step.branch ?? "HEAD"}`;
    case "createTag":
      return `creating tag ${step.name}`;
    case "deleteTag":
      return `deleting tag ${step.name}`;
  }
}

/** The tooltip for the Undo or Redo button. */
export function historyTitle(direction: "undo" | "redo", step: UndoStep | null): string {
  const verb = direction === "undo" ? "Undo" : "Redo";
  return step ? `${verb} ${describeStep(step)}` : `Nothing to ${direction}`;
}
