import { createContext, useContext } from 'react';
import { ServerClock } from '@cwnupaa/proctor-shared/server-clock';

export function syncOverlayClock(clock: ServerClock, headers: Headers) {
    const stamp = headers.get('x-contest-server-time');
    clock.synchronizeClock(stamp ? Number(stamp) : headers.get('date'));
}

export const OverlayClockContext = createContext<ServerClock | null>(null);
export const useOverlayClock = () => useContext(OverlayClockContext);
