"""Decode bounded YAML fixture rows into JSON-compatible values."""

from __future__ import annotations

import re
from typing import Any

from .artifacts import PLAN_BYTES, ArtifactError, parse_artifact

_NUMBER = re.compile(r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?")


def read_yaml_rows(text: str) -> Any:
    """Parse one literal document with the optional YAML decoder."""
    try:
        import yaml
        from yaml.nodes import MappingNode, ScalarNode, SequenceNode
    except ImportError as exc:
        raise ArtifactError("dataset_yaml_decoder_unavailable") from exc

    class FixtureLoader(yaml.BaseLoader):
        depth = 0
        nodes = 0

        def compose_node(self, parent: Any, index: Any) -> Any:
            event = self.peek_event()
            if (
                getattr(event, "anchor", None) is not None
                or getattr(event, "tag", None) is not None
            ):
                raise ArtifactError("dataset_yaml_requires_literal_nodes")
            self.nodes += 1
            if self.depth >= 33 or self.nodes > 65_536:
                raise ArtifactError("dataset_yaml_outside_limits")
            self.depth += 1
            try:
                return super().compose_node(parent, index)
            finally:
                self.depth -= 1

    def convert(node: Any) -> Any:
        if isinstance(node, ScalarNode):
            if node.style is not None:
                return node.value
            if node.value == "":
                return None
            if node.value in {"null", "true", "false"} or _NUMBER.fullmatch(node.value):
                return parse_artifact(node.value.encode("utf-8"), PLAN_BYTES)
            return node.value
        if isinstance(node, SequenceNode):
            return [convert(item) for item in node.value]
        if isinstance(node, MappingNode):
            mapping: dict[str, Any] = {}
            for key, value in node.value:
                if not isinstance(key, ScalarNode) or (
                    key.value == "<<" and key.style is None
                ):
                    raise ArtifactError("invalid_dataset_yaml_key")
                if key.value in mapping:
                    raise ArtifactError("duplicate_dataset_yaml_key")
                mapping[key.value] = convert(value)
            return mapping
        raise ArtifactError("invalid_dataset_yaml")

    try:
        return convert(yaml.compose(text, Loader=FixtureLoader))
    except (yaml.YAMLError, RecursionError) as exc:
        raise ArtifactError("invalid_dataset_yaml") from exc
