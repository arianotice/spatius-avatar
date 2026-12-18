"""Small limits for a publicly shared, anonymous three-minute demo."""
from collections import defaultdict, deque
import threading
import time

class SessionGuard:
    def __init__(self, max_active=2, starts_per_visitor=3, starts_per_hour=30):
        self.max_active = max_active
        self.starts_per_visitor = starts_per_visitor
        self.starts_per_hour = starts_per_hour
        self._lock = threading.Lock()
        self._active = {}
        self._starts = defaultdict(deque)
        self._global_starts = deque()

    def reserve(self, visitor, address):
        now = time.monotonic()
        with self._lock:
            self._active = {key: value for key, value in self._active.items() if value[1] > now}
            for key in tuple(self._starts):
                while self._starts[key] and self._starts[key][0] <= now - 900:
                    self._starts[key].popleft()
                if not self._starts[key]:
                    del self._starts[key]
            while self._global_starts and self._global_starts[0] <= now - 3600:
                self._global_starts.popleft()
            if any(owner == visitor for owner, _ in self._active.values()):
                return None, 'You already have a conversation open.'
            if len(self._active) >= self.max_active:
                return None, 'Santa is helping another visitor. Please try again shortly.'
            if len(self._starts[f'visitor:{visitor}']) >= self.starts_per_visitor or len(self._starts[f'ip:{address}']) >= 6:
                return None, 'Please come back in a few minutes for another return.'
            if len(self._global_starts) >= self.starts_per_hour:
                return None, 'The counter has reached its hourly limit. Please try again later.'
            reservation = f'{visitor}:{now}'
            self._active[reservation] = (visitor, now + 210)
            self._starts[f'visitor:{visitor}'].append(now)
            self._starts[f'ip:{address}'].append(now)
            self._global_starts.append(now)
            return reservation, None

    def release(self, reservation):
        with self._lock:
            self._active.pop(reservation, None)
