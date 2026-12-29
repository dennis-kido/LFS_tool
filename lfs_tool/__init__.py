"""Identify Git LFS objects in customer-sent CSV, JSON, or TXT files."""

from .pipeline import ProcessResult, process_file

__all__ = ["ProcessResult", "process_file"]
