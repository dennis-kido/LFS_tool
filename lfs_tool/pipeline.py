"""End-to-end identification of LFS objects in a customer file."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from .convert import convert_to_txt
from .detect import check_extension, decode_customer_bytes, detect_format
from .extract import extract_lfs_objects, objects_to_txt


@dataclass(frozen=True)
class ProcessResult:
    source_path: Path
    detected_format: str
    converted_text: str
    objects: list[str]
    converted_path: Path
    objects_path: Path
    report_path: Path

    @property
    def object_count(self) -> int:
        return len(self.objects)

    def report_text(self) -> str:
        return (
            f"source: {self.source_path}\n"
            f"detected_format: {self.detected_format}\n"
            f"lfs_object_count: {self.object_count}\n"
            f"converted: {self.converted_path}\n"
            f"lfs_objects: {self.objects_path}\n"
        )


def read_customer_file(path: Path) -> str:
    return decode_customer_bytes(path.read_bytes())


def process_file(source: str | Path, output_dir: str | Path | None = None) -> ProcessResult:
    source_path = Path(source).expanduser().resolve()
    if not source_path.is_file():
        raise FileNotFoundError(f"Customer file not found: {source_path}")

    # Judge the extension by the name given, even when it is a symlink.
    given_name = Path(source).expanduser().name
    check_extension(given_name)
    text = read_customer_file(source_path)
    detected = detect_format(given_name, text)
    converted = convert_to_txt(text, detected)

    objects = extract_lfs_objects(converted)

    out_dir = Path(output_dir).expanduser().resolve() if output_dir else Path.cwd() / "lfs-output"
    out_dir.mkdir(parents=True, exist_ok=True)

    stem = source_path.stem
    converted_path = out_dir / f"{stem}.converted.txt"
    objects_path = out_dir / f"{stem}.lfs-objects.txt"
    report_path = out_dir / f"{stem}.report.txt"

    converted_path.write_text(converted, encoding="utf-8")
    objects_path.write_text(objects_to_txt(objects), encoding="utf-8")

    result = ProcessResult(
        source_path=source_path,
        detected_format=detected,
        converted_text=converted,
        objects=objects,
        converted_path=converted_path,
        objects_path=objects_path,
        report_path=report_path,
    )
    report_path.write_text(result.report_text(), encoding="utf-8")
    return result
