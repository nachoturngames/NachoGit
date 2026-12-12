import type { RefInfo } from "../types";

export interface TreeNode {
  folders: Map<string, TreeNode>;
  leaves: { ref: RefInfo; label: string }[];
  count: number;
}

/** Groups refs into folders by the `/`s in their names, as `feature/login` goes in `feature`. */
export function buildTree(refs: RefInfo[], labelOf: (r: RefInfo) => string): TreeNode {
  const root: TreeNode = { folders: new Map(), leaves: [], count: 0 };
  for (const ref of refs) {
    const parts = labelOf(ref).split("/");
    let node = root;
    node.count++;
    for (const part of parts.slice(0, -1)) {
      let next = node.folders.get(part);
      if (!next) {
        next = { folders: new Map(), leaves: [], count: 0 };
        node.folders.set(part, next);
      }
      next.count++;
      node = next;
    }
    node.leaves.push({ ref, label: parts[parts.length - 1] });
  }
  return root;
}

/** The keys of the folders holding `branch` in the Local tree, from the top down. */
export function folderKeys(prefix: string, branch: string | null): Set<string> {
  const keys = new Set<string>();
  if (!branch) return keys;
  let key = prefix;
  for (const part of branch.split("/").slice(0, -1)) {
    key = `${key}/${part}`;
    keys.add(key);
  }
  return keys;
}
