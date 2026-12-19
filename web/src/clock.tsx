import { useEffect, useState, type ReactNode } from 'react';

// The viewer's clock may be off from the server's. All "how long ago" maths uses the server's clock.
let offset = 0;
export const setClockOffset = (ms: number) => void (offset = ms);
export const serverNow = () => Date.now() + offset;

/** Re-renders only its own children on a fast timer, so tenth-of-a-second readouts don't redraw the page. */
export function Tick({ ms = 100, children }: { ms?: number; children: (now: number) => ReactNode }) {
  const [, bump] = useState(0);
  useEffect(() => {
    const t = setInterval(() => bump((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
  return <>{children(serverNow())}</>;
}
