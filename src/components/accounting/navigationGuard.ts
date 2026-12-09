import type { NavTab } from "../../types/orion";
import type { PageNavContext } from "../SharedUi";

export interface NavigationTarget {
  tab: NavTab;
  ctx?: PageNavContext;
}

/**
 * Navigation guard callback.
 * Return `true` to allow navigation immediately, `false` to block immediately,
 * or a `Promise<boolean>` to intercept asynchronously (e.g. confirm unsaved changes).
 */
export type NavigationGuard = (
  target: NavigationTarget,
  currentTab: NavTab,
) => boolean | Promise<boolean>;

const activeGuards = new Set<NavigationGuard>();

export function registerNavigationGuard(guard: NavigationGuard): () => void {
  activeGuards.add(guard);
  return () => {
    activeGuards.delete(guard);
  };
}

export function clearNavigationGuards(): void {
  activeGuards.clear();
}

export function evaluateNavigationGuards(
  target: NavigationTarget,
  currentTab: NavTab,
): boolean | Promise<boolean> {
  if (activeGuards.size === 0) return true;
  const snapshot = Array.from(activeGuards);

  const runFromIndex = (startIndex: number): boolean | Promise<boolean> => {
    for (let i = startIndex; i < snapshot.length; i += 1) {
      const result = snapshot[i](target, currentTab);
      if (result === false) return false;
      if (result !== true) {
        return result.then((allowed) => {
          if (!allowed) return false;
          return runFromIndex(i + 1);
        });
      }
    }
    return true;
  };

  return runFromIndex(0);
}
