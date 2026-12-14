"""Home-page filesystem tasks and the output requirements shown to the user."""

import csv
import re
from collections.abc import Callable
from dataclasses import dataclass
from decimal import Decimal
from io import StringIO
from pathlib import Path

from app.checkpoints import CheckpointError, safe_path
from app.planner import PlanRequirementError
from app.schemas import WorkflowPlan


class OutputMismatch(ValueError):
    pass


def read_output(workspace: Path, filename: str) -> str:
    try:
        path = safe_path(workspace, filename)
        if path.is_file() and not path.is_symlink() and path.stat().st_size <= 64 * 1024:
            return path.read_text(encoding="utf-8-sig")
    except (OSError, UnicodeError, CheckpointError):
        pass
    raise OutputMismatch(f"Create {filename} as a small UTF-8 text file in the workspace.")


def check_sales(workspace: Path) -> None:
    try:
        rows = list(csv.reader(StringIO(read_output(workspace, "sales.csv")), strict=True))
    except csv.Error as error:
        raise OutputMismatch("Correct the CSV formatting in sales.csv.") from error
    if len(rows) != 6 or rows[0] != ["product", "quantity", "unit_price"]:
        raise OutputMismatch("sales.csv needs the header product,quantity,unit_price and five data rows.")
    products = set()
    total = Decimal(0)
    for number, row in enumerate(rows[1:], 1):
        if len(row) != 3:
            raise OutputMismatch(f"Data row {number} in sales.csv needs exactly three fields.")
        name, quantity, price = (value.strip() for value in row)
        if not name or name.casefold() in products:
            raise OutputMismatch(f"Give data row {number} in sales.csv a distinct product name.")
        if not re.fullmatch(r"[1-9]", quantity) or not re.fullmatch(r"[1-9]\.[0-9]{2}", price):
            raise OutputMismatch(f"Data row {number} needs a quantity from 1 to 9 and a price from 1.00 to 9.99.")
        products.add(name.casefold())
        total += int(quantity) * Decimal(price)
    expected = f"Total revenue: ${total:.2f}"
    if read_output(workspace, "sales_summary.txt").strip().casefold() != expected.casefold():
        raise OutputMismatch(f"Multiplying quantity by unit_price and adding all five rows gives ${total:.2f}. "
                             f"Update sales_summary.txt to read exactly: {expected}")


HANDOFF_NOTES = {
    "backups.md": ("Backups run nightly at 02:00 UTC.", "The on-call engineer reviews failed backups."),
    "releases.md": ("Run the checkout smoke test before deployment.", "A failed check blocks the release."),
    "onboarding.md": ("Request repository access on day one.", "The team manager approves the request."),
}


def markdown_lines(workspace: Path, name: str) -> list[str]:
    return [line.strip() for line in read_output(workspace, f"notes/{name}").splitlines()
            if line.strip() and not line.lstrip().startswith("#")]


def check_notes(workspace: Path) -> None:
    for name, sentences in HANDOFF_NOTES.items():
        if markdown_lines(workspace, name) != list(sentences):
            raise OutputMismatch(f"Write these two sentences on separate lines in notes/{name}: " + " ".join(sentences))
    linked = set()
    for line in markdown_lines(workspace, "index.md"):
        link = re.fullmatch(r"[-*+]\s+\[([^\]]+)\]\((?:\./)?([^()/]+)\)\s*[:–—-]?\s*(.+)", line)
        if not link or link[2] not in HANDOFF_NOTES or not link[1].strip():
            raise OutputMismatch("Use one bullet per note in notes/index.md: - [Title](filename.md) Opening sentence.")
        name = link[2]
        if name in linked or link[3] != HANDOFF_NOTES[name][0]:
            raise OutputMismatch(f"Link {name} once in notes/index.md with its summary: {HANDOFF_NOTES[name][0]}")
        linked.add(name)
    if missing := HANDOFF_NOTES.keys() - linked:
        raise OutputMismatch("Add the missing links and opening sentences to notes/index.md: " + ", ".join(sorted(missing)))


def check_split(workspace: Path) -> None:
    lines = read_output(workspace, "sample.txt").splitlines()
    if lines != [str(number) for number in range(1, 101)]:
        raise OutputMismatch("Write the numbers 1 through 100 in sample.txt, one number per line in ascending order.")
    for part in range(4):
        name = f"part{part + 1}.txt"
        start = part * 25
        if read_output(workspace, name).splitlines() != lines[start:start + 25]:
            raise OutputMismatch(f"Copy lines {start + 1} through {start + 25} of sample.txt into {name} in order.")


@dataclass(frozen=True)
class HomeExample:
    title: str
    hint: str
    prompt: str
    check: Callable[[Path], None]
    planning_hint: str = ""
    invalid_instruction: re.Pattern[str] | None = None
    execution_hint: str = ""

    def validate_plan(self, plan: WorkflowPlan) -> None:
        if self.invalid_instruction and any(self.invalid_instruction.search(step.instruction) for step in plan.subtasks):
            raise PlanRequirementError(self.planning_hint)

    def output_problem(self, workspace: Path) -> str | None:
        try:
            self.check(workspace)
        except OutputMismatch as error:
            return str(error)
        return None


HOME_EXAMPLES = (
    HomeExample(
        "Summarize sales", "Create sample data and a summary.",
        "Create sales.csv with columns product,quantity,unit_price and five different sample products. "
        "Use whole quantities from 1 to 9 and numeric unit prices from 1.00 to 9.99 with two decimal places. "
        "Calculate total revenue by adding quantity times unit_price for each row. "
        "Write one line in sales_summary.txt in the format Total revenue: $<amount> with two decimal places.",
        check_sales,
        planning_hint=(
            "Choose the sample rows during execution. Describe how to create them without filling in the CSV in the plan. "
            "The revenue step must read the actual sales.csv, multiply quantity by unit_price for each row, add those "
            "products, and write the calculated total to sales_summary.txt to two decimal places. "
            "Leave the dollar amount unknown in the plan. Do not prescribe a numeric total."
        ),
        invalid_instruction=re.compile(r"\btotal\s+revenue\s*(?::|=|is)\s*\$?\s*[0-9]", re.IGNORECASE),
    ),
    HomeExample(
        "Organize files", "Create notes and a linked index.",
        "Create a notes folder for a project handoff. Write two sentences in each Markdown note, one per line. "
        + " ".join(f'In {name} write "{opening}" then "{detail}"' for name, (opening, detail) in HANDOFF_NOTES.items())
        + " In notes/index.md, add one bullet for each note in the format - [Title](filename.md) Opening sentence. "
          "Use relative links and copy the opening sentence of each note verbatim as its one-line summary.",
        check_notes,
    ),
    HomeExample(
        "Split a file", "Divide sample text into equal parts.",
        "Create sample.txt with the numbers 1 through 100, one number per line. Keep the original file. "
        "Split it into four files, using one step per output file: part1.txt gets lines 1 through 25, "
        "part2.txt gets lines 26 through 50, part3.txt gets lines 51 through 75, and part4.txt gets lines 76 through 100. "
        "Finally check that joining their lines in order reproduces sample.txt without omissions or duplicates.",
        check_split,
        planning_hint=(
            "Use six short steps: create the numbered source, write each of the four parts separately, then compare. "
            "Describe the content for write_file as an inclusive line range in plain English. "
            "Use read_multiple_files for the final comparison. Keep code and string expressions out of instructions."
        ),
        invalid_instruction=re.compile(r"\bmove_file\b|\.join\s*\(|\brange\s*\("),
        execution_hint=(
            "For numbered text, put the actual digits and newlines in write_file's content string. "
            "Each write produces one file. A readback of that file confirms it for the current step. "
            "Use read_multiple_files for the final comparison and report whether the four 25-line slices match."
        ),
    ),
)


def home_example(prompt: str) -> HomeExample | None:
    return next((example for example in HOME_EXAMPLES if example.prompt == prompt.strip()), None)
