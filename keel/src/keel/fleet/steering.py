"""Minimal steering module for provider_turn."""

from __future__ import annotations

from enum import Enum
from typing import Optional


class SteeringMode(Enum):
    NONE = "none"
    LIGHT = "light"
    FULL = "full"


class SteeringController:
    def __init__(self, mode: SteeringMode = SteeringMode.NONE):
        self.mode = mode

    def should_steer(self) -> bool:
        return self.mode != SteeringMode.NONE

    def apply(self, content: str) -> str:
        return content