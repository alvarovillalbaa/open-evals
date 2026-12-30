"""Cross-check a saved dataset row schema and selection policy."""

from __future__ import annotations

from typing import Any

_SAMPLING_KEYS = {
    "all": ((), ("seed", "stratification", "maximum_rows")),
    "head": (("maximum_rows",), ("seed", "stratification")),
    "seeded_random": (("seed", "maximum_rows"), ("stratification",)),
    "stratified_random": (("seed", "stratification", "maximum_rows"), ()),
}
DATASET_SAMPLING_STRATEGIES = tuple(_SAMPLING_KEYS)
_FILTER_OPERATORS = frozenset(
    {"contains", "eq", "exists", "gt", "gte", "in", "lt", "lte", "ne", "not_in"}
)
_MEMBERSHIP = {"in", "not_in"}


class DatasetSelectionError(ValueError):
    """The first invalid cross-field constraint and its message arguments."""

    def __init__(
        self, code: str, field: str = "selection_policy", **parameters: object
    ):
        super().__init__(code)
        self.code = code
        self.field = field
        self.parameters = parameters


def _text(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _column_list(value: object) -> bool:
    return (
        isinstance(value, list)
        and all(_text(column) for column in value)
        and len(value) == len(set(value))
    )


def _integer(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _operand_type(value: object) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, (int, float)):
        return "number"
    if isinstance(value, str):
        return "string"
    return "unsupported"


def _validate_schema(value: object) -> set[str]:
    field = "row_schema"
    if not isinstance(value, dict):
        raise DatasetSelectionError("schema_object", field)
    if not _text(value.get("schema_key")):
        raise DatasetSelectionError("schema_key", field)
    version = value.get("schema_version")
    if not _integer(version) or version < 1:
        raise DatasetSelectionError("schema_version", field)
    if not _text(value.get("sensitivity")):
        raise DatasetSelectionError("sensitivity", field)

    columns = value.get("columns")
    if not _column_list(columns) or not columns:
        raise DatasetSelectionError("columns", field)
    required = value.get("required_columns")
    if not _column_list(required):
        raise DatasetSelectionError("required_columns", field)
    keys = set(columns)
    unknown = set(required) - keys
    if unknown:
        raise DatasetSelectionError(
            "unknown_required_columns", field, value_1=sorted(unknown)
        )
    return keys


def _validate_sampling(
    policy: dict[str, Any], row_count: int, columns: set[str]
) -> None:
    strategy = policy.get("sampling", "all")
    if strategy not in DATASET_SAMPLING_STRATEGIES:
        raise DatasetSelectionError("sampling_strategy")
    required, forbidden = _SAMPLING_KEYS[strategy]
    missing = set(required) - policy.keys()
    if missing:
        raise DatasetSelectionError(
            "missing_sampling_keys", value_1=strategy, value_2=sorted(missing)
        )
    populated = set(forbidden) & policy.keys()
    if populated:
        raise DatasetSelectionError(
            "forbidden_sampling_keys", value_1=strategy, value_2=sorted(populated)
        )

    seed = policy.get("seed")
    if seed is not None and (not _integer(seed) or not 0 <= seed <= (1 << 63) - 1):
        raise DatasetSelectionError("seed")
    maximum = policy.get("maximum_rows")
    if maximum is not None:
        if not _integer(maximum) or maximum < 1:
            raise DatasetSelectionError("maximum_rows")
        if _integer(row_count) and maximum > row_count:
            raise DatasetSelectionError("row_count")
    stratification = policy.get("stratification")
    if stratification is not None:
        if not _column_list(stratification):
            raise DatasetSelectionError("stratification")
        unknown = set(stratification) - columns
        if unknown:
            raise DatasetSelectionError(
                "unknown_stratification", value_1=sorted(unknown)
            )


def _validate_clause(
    clause: object, columns: set[str], group: str, position: int
) -> None:
    location = {"value_1": group, "value_2": position}
    if not isinstance(clause, dict):
        raise DatasetSelectionError("clause_object", **location)
    field = clause.get("field")
    if not _text(field):
        raise DatasetSelectionError("clause_field", **location)
    if field not in columns:
        raise DatasetSelectionError("unknown_filter_column", **location, value_3=field)
    operator = clause.get("operator")
    if not isinstance(operator, str) or operator not in _FILTER_OPERATORS:
        raise DatasetSelectionError("filter_operator", **location)
    if operator == "exists":
        if "value" in clause:
            raise DatasetSelectionError("exists_value", **location)
    elif "value" not in clause:
        raise DatasetSelectionError("missing_filter_value", **location)
    value = clause.get("value")
    if operator in _MEMBERSHIP:
        if not isinstance(value, list) or not value:
            raise DatasetSelectionError(
                "membership_array", **location, value_3=operator
            )
        typed = [(_operand_type(item), item) for item in value]
        kinds = {kind for kind, _ in typed}
        if "unsupported" in kinds or len(kinds) != 1 or len(set(typed)) != len(typed):
            raise DatasetSelectionError(
                "membership_values", **location, value_3=operator
            )
    if operator == "contains" and _operand_type(value) not in {
        "boolean",
        "number",
        "string",
    }:
        raise DatasetSelectionError("contains_value", **location)


def validate_dataset_selection(
    *, row_count: int, row_schema: object, selection_policy: object
) -> None:
    """Validate stored metadata against the columns and the committed row count.

    This checks relationships within the metadata. The caller supplies the
    committed count and continues to own validation of row bytes and access.
    """
    columns = _validate_schema(row_schema)
    if not isinstance(selection_policy, dict):
        raise DatasetSelectionError("policy_object")
    _validate_sampling(selection_policy, row_count, columns)
    filters = selection_policy.get("filters")
    if filters is None:
        return
    if not isinstance(filters, dict):
        raise DatasetSelectionError("filters_object")
    for group in ("all", "any", "none"):
        clauses = filters.get(group, [])
        if not isinstance(clauses, list):
            raise DatasetSelectionError("filter_group", value_1=group)
        for position, clause in enumerate(clauses):
            _validate_clause(clause, columns, group, position)
