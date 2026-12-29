// Which language server a file belongs to when the window has several folders. Pure: no vscode
// import, so that it is unit tested.

import * as path from "node:path";

/** Whether `child` is `parent` or inside it (absolute file system paths). */
export function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/**
 * Folders that get a language server of their own. A folder inside another one shares its server,
 * unless it is a repository itself: the findings of a repository are relative to its root.
 */
export function servedRoots(roots: string[], isRepository: (root: string) => boolean): string[] {
  const unique = [...new Set(roots)];
  return unique.filter(
    (root) =>
      isRepository(root) || !unique.some((other) => other !== root && contains(other, root)),
  );
}

/** The innermost root that holds a file, undefined when it is outside all of them. */
export function owningRoot(file: string, roots: Iterable<string>): string | undefined {
  let owner: string | undefined;
  for (const root of roots) {
    if (contains(root, file) && (owner === undefined || contains(owner, root))) {
      owner = root;
    }
  }
  return owner;
}

/** Status bar text that names its folder (only used when the window has several). */
export function folderStatusText(text: string, folder: string): string {
  // "$(" would be read as an icon by the status bar
  return text.replace("secreview:", () => `secreview [${folder.replaceAll("$(", "(")}]:`);
}
