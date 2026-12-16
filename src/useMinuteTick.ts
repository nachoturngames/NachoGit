import { useEffect, useState } from "react";

/** Re-renders each minute, so "Fetched 3 minutes ago" stays true. */
export function useMinuteTick() {
  const [, tick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => tick((n) => n + 1), 60_000);
    return () => window.clearInterval(id);
  }, []);
}
