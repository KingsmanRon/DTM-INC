"use client";

import { useEffect, useState } from "react";
import { isRouterResponse, ROUTER_RETRY_DELAYS_MS } from "@/lib/router-commit";

// Works around a React 19.2 scheduler bug (react/react#37830, fixed in React
// 19.3) in the React build that Next.js 15.5 bundles: when a streamed router
// response finishes while React is rendering it, React can drop the signal
// that the data has arrived. The tab change, link click or router.refresh()
// then never shows, although the server answered in full, until some other
// state update happens. Any state update lets React retry, so after each
// router response finishes this empty component re-renders a few times.
// Remove it once the app runs on React 19.3 or later.
export function RouterCommitGuard() {
  const [, setTick] = useState(0);

  useEffect(() => {
    if (typeof PerformanceObserver === "undefined") return;
    const timers = new Set<number>();
    const observer = new PerformanceObserver((list) => {
      if (!list.getEntries().some((entry) => isRouterResponse(entry, window.location.origin))) return;
      for (const delay of ROUTER_RETRY_DELAYS_MS) {
        const id = window.setTimeout(() => {
          timers.delete(id);
          setTick((tick) => tick + 1);
        }, delay);
        timers.add(id);
      }
    });
    try {
      observer.observe({ type: "resource" });
    } catch {
      return;
    }
    return () => {
      observer.disconnect();
      timers.forEach((id) => window.clearTimeout(id));
    };
  }, []);

  return null;
}
