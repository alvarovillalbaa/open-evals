"""Portable evaluation core.

This package holds the parts of the evaluation system that do not belong to any
one product: what an evaluator is, what evidence a judge may see, what a metric
name means, how row results roll up into gates, and how repeated measurements
are summarized.

The package uses only the Python standard library. Platform adapters supply
canonical input objects and consume the resulting measurements and gates.
"""

from __future__ import annotations

__version__ = "0.1.0"

__all__ = ("__version__",)
