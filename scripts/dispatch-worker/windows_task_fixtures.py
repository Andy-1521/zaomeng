"""Small in-memory Task Scheduler doubles shared by the desktop tests."""
from types import SimpleNamespace as NS
from unittest.mock import Mock


class Collection:
    def __init__(self):
        self.items = []

    @property
    def Count(self):
        return len(self.items)

    def Create(self, kind):
        item = NS(Type=kind)
        self.items.append(item)
        return item

    def Item(self, index):
        return self.items[index-1]


class Task:
    def __init__(self, definition):
        self.Definition = definition
        self.State = 1
        self.GetInstances = Mock(return_value=NS(Count=0))

    @property
    def Enabled(self):
        return self.Definition.Settings.Enabled

    @Enabled.setter
    def Enabled(self, value):
        self.Definition.Settings.Enabled = value
