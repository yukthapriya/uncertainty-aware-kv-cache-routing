"""In-process event bus feeding the /ws/events WebSocket.

Every event carries a monotonically increasing `seq` so clients can detect
gaps and order events; a bounded ring buffer backs /api/events and lets a
reconnecting client catch up from its last seen seq.
"""
from __future__ import annotations

import asyncio
import itertools
import time
from collections import deque
from typing import Any


class EventBus:
    def __init__(self, history: int = 500, queue_size: int = 2000) -> None:
        self._seq = itertools.count(1)
        self._history: deque[dict[str, Any]] = deque(maxlen=history)
        self._subscribers: set[asyncio.Queue] = set()
        self._queue_size = queue_size
        self.last_seq = 0

    def publish(self, type_: str, data: dict[str, Any]) -> dict[str, Any]:
        seq = next(self._seq)
        self.last_seq = seq
        event = {"seq": seq, "type": type_, "ts": time.time(), "data": data}
        self._history.append(event)
        for queue in list(self._subscribers):
            try:
                queue.put_nowait(event)
            except asyncio.QueueFull:
                # Slow consumer: disconnect it; the client reconnects and resyncs.
                self._subscribers.discard(queue)
        return event

    def subscribe(self) -> asyncio.Queue:
        queue: asyncio.Queue = asyncio.Queue(maxsize=self._queue_size)
        self._subscribers.add(queue)
        return queue

    def unsubscribe(self, queue: asyncio.Queue) -> None:
        self._subscribers.discard(queue)

    def is_subscribed(self, queue: asyncio.Queue) -> bool:
        return queue in self._subscribers

    def recent(self, after_seq: int = 0, limit: int = 200, types: set[str] | None = None) -> list[dict[str, Any]]:
        items = [e for e in self._history if e["seq"] > after_seq and (not types or e["type"] in types)]
        return items[-limit:]

    @property
    def subscriber_count(self) -> int:
        return len(self._subscribers)
