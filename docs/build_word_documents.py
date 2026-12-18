from pathlib import Path
import re

from docx import Document
from docx.enum.section import WD_SECTION
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT, WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_BREAK, WD_LINE_SPACING
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Inches, Pt, RGBColor


ROOT = Path(__file__).resolve().parents[1]
SIMPLE_MD = ROOT / "SIMPLE_ARCHITECTURE.md"
VERSIONS_MD = ROOT / "VERSION_HISTORY.md"
SIMPLE_DOCX = ROOT / "Noraebox_Simple_Architecture.docx"
VERSIONS_DOCX = ROOT / "Noraebox_Version_History.docx"

BLACK = "000000"
NAVY = "243B5A"
PALE_BLUE = "EAF1F8"
LIGHT_GRAY = "D9D9D9"
MID_GRAY = "5B6573"


def set_cell_shading(cell, fill):
    tc_pr = cell._tc.get_or_add_tcPr()
    shd = tc_pr.find(qn("w:shd"))
    if shd is None:
        shd = OxmlElement("w:shd")
        tc_pr.append(shd)
    shd.set(qn("w:fill"), fill)


def set_cell_margins(cell, top=110, start=130, bottom=110, end=130):
    tc = cell._tc
    tc_pr = tc.get_or_add_tcPr()
    tc_mar = tc_pr.first_child_found_in("w:tcMar")
    if tc_mar is None:
        tc_mar = OxmlElement("w:tcMar")
        tc_pr.append(tc_mar)
    for margin, value in (("top", top), ("start", start), ("bottom", bottom), ("end", end)):
        node = tc_mar.find(qn(f"w:{margin}"))
        if node is None:
            node = OxmlElement(f"w:{margin}")
            tc_mar.append(node)
        node.set(qn("w:w"), str(value))
        node.set(qn("w:type"), "dxa")


def set_table_borders(table, color=LIGHT_GRAY, size="6"):
    tbl_pr = table._tbl.tblPr
    borders = tbl_pr.find(qn("w:tblBorders"))
    if borders is None:
        borders = OxmlElement("w:tblBorders")
        tbl_pr.append(borders)
    for edge in ("top", "left", "bottom", "right", "insideH", "insideV"):
        element = borders.find(qn(f"w:{edge}"))
        if element is None:
            element = OxmlElement(f"w:{edge}")
            borders.append(element)
        element.set(qn("w:val"), "single")
        element.set(qn("w:sz"), size)
        element.set(qn("w:space"), "0")
        element.set(qn("w:color"), color)


def set_repeat_table_header(row):
    tr_pr = row._tr.get_or_add_trPr()
    header = OxmlElement("w:tblHeader")
    header.set(qn("w:val"), "true")
    tr_pr.append(header)


def set_run_font(run, name="Aptos", size=None, bold=None, color=BLACK):
    run.font.name = name
    run._element.get_or_add_rPr().get_or_add_rFonts().set(qn("w:ascii"), name)
    run._element.get_or_add_rPr().get_or_add_rFonts().set(qn("w:hAnsi"), name)
    if size is not None:
        run.font.size = Pt(size)
    if bold is not None:
        run.bold = bold
    run.font.color.rgb = RGBColor.from_string(color)


def set_paragraph_keep(paragraph, keep_next=False, keep_lines=True):
    paragraph.paragraph_format.keep_with_next = keep_next
    paragraph.paragraph_format.keep_together = keep_lines
    paragraph.paragraph_format.widow_control = True


def clean_heading(text):
    text = re.sub(r"(?<=\d)[—–](?=\d)", " to ", text)
    text = text.replace("—", " ").replace("–", " ")
    text = re.sub(r"[^A-Za-z0-9 ]+", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def add_inline(paragraph, text, *, default_size=11, default_color=BLACK):
    text = text.replace("—", "-").replace("–", "-")
    parts = re.split(r"(\*\*.*?\*\*|`.*?`)", text)
    for part in parts:
        if not part:
            continue
        if part.startswith("**") and part.endswith("**"):
            run = paragraph.add_run(part[2:-2])
            set_run_font(run, size=default_size, bold=True, color=default_color)
        elif part.startswith("`") and part.endswith("`"):
            run = paragraph.add_run(part[1:-1])
            set_run_font(run, name="Aptos", size=default_size, color=default_color)
        else:
            run = paragraph.add_run(part)
            set_run_font(run, size=default_size, color=default_color)


def add_page_number(paragraph):
    paragraph.alignment = WD_ALIGN_PARAGRAPH.CENTER
    run = paragraph.add_run()
    set_run_font(run, size=9, color=MID_GRAY)
    begin = OxmlElement("w:fldChar")
    begin.set(qn("w:fldCharType"), "begin")
    instr = OxmlElement("w:instrText")
    instr.set(qn("xml:space"), "preserve")
    instr.text = " PAGE "
    separate = OxmlElement("w:fldChar")
    separate.set(qn("w:fldCharType"), "separate")
    text = OxmlElement("w:t")
    text.text = "1"
    end = OxmlElement("w:fldChar")
    end.set(qn("w:fldCharType"), "end")
    run._r.extend([begin, instr, separate, text, end])


def configure_document(doc, short_title):
    section = doc.sections[0]
    section.page_width = Inches(8.5)
    section.page_height = Inches(11)
    section.top_margin = Inches(0.9)
    section.bottom_margin = Inches(0.7)
    section.left_margin = Inches(0.85)
    section.right_margin = Inches(0.85)

    styles = doc.styles
    normal = styles["Normal"]
    normal.font.name = "Aptos"
    normal._element.rPr.rFonts.set(qn("w:ascii"), "Aptos")
    normal._element.rPr.rFonts.set(qn("w:hAnsi"), "Aptos")
    normal.font.size = Pt(11)
    normal.font.color.rgb = RGBColor.from_string(BLACK)
    normal.paragraph_format.space_after = Pt(6)
    normal.paragraph_format.line_spacing = 1.12
    normal.paragraph_format.widow_control = True

    title = styles["Title"]
    title.font.name = "Aptos Display"
    title._element.rPr.rFonts.set(qn("w:ascii"), "Aptos Display")
    title._element.rPr.rFonts.set(qn("w:hAnsi"), "Aptos Display")
    title.font.size = Pt(28)
    title.font.bold = True
    title.font.color.rgb = RGBColor.from_string(BLACK)
    title.paragraph_format.space_after = Pt(8)
    title_ppr = title._element.get_or_add_pPr()
    title_border = title_ppr.find(qn("w:pBdr"))
    if title_border is not None:
        title_ppr.remove(title_border)

    for style_name, size, before, after in (
        ("Heading 1", 18, 18, 7),
        ("Heading 2", 14, 14, 5),
        ("Heading 3", 12, 10, 4),
    ):
        style = styles[style_name]
        style.font.name = "Aptos Display"
        style._element.rPr.rFonts.set(qn("w:ascii"), "Aptos Display")
        style._element.rPr.rFonts.set(qn("w:hAnsi"), "Aptos Display")
        style.font.size = Pt(size)
        style.font.bold = True
        style.font.color.rgb = RGBColor.from_string(BLACK)
        style.paragraph_format.space_before = Pt(before)
        style.paragraph_format.space_after = Pt(after)
        style.paragraph_format.keep_with_next = True
        style.paragraph_format.widow_control = True

    for list_style in ("List Bullet", "List Bullet 2", "List Number", "List Number 2"):
        style = styles[list_style]
        style.font.name = "Aptos"
        style._element.rPr.rFonts.set(qn("w:ascii"), "Aptos")
        style._element.rPr.rFonts.set(qn("w:hAnsi"), "Aptos")
        style.font.size = Pt(11)
        style.paragraph_format.space_after = Pt(3)
        style.paragraph_format.line_spacing = 1.08
        style.paragraph_format.widow_control = True

    header = section.header
    hp = header.paragraphs[0]
    hp.text = short_title
    hp.alignment = WD_ALIGN_PARAGRAPH.RIGHT
    hp.paragraph_format.space_after = Pt(0)
    if hp.runs:
        set_run_font(hp.runs[0], size=8.5, color=MID_GRAY)

    footer = section.footer
    add_page_number(footer.paragraphs[0])


def add_title_block(doc, title, subtitle, intro):
    p = doc.add_paragraph(style="Title")
    p.alignment = WD_ALIGN_PARAGRAPH.LEFT
    set_paragraph_keep(p, keep_next=True)
    ppr = p._p.get_or_add_pPr()
    border = ppr.find(qn("w:pBdr"))
    if border is not None:
        ppr.remove(border)
    add_inline(p, title, default_size=28)

    p = doc.add_paragraph()
    p.paragraph_format.space_after = Pt(12)
    set_paragraph_keep(p, keep_next=True)
    run = p.add_run(subtitle)
    set_run_font(run, size=13, color=MID_GRAY)

    p = doc.add_paragraph()
    p.paragraph_format.space_after = Pt(14)
    set_paragraph_keep(p)
    add_inline(p, intro, default_size=11.5)


def style_table(table, header=True, widths=None):
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.autofit = False
    set_table_borders(table)
    for r_idx, row in enumerate(table.rows):
        if r_idx == 0 and header:
            set_repeat_table_header(row)
        for c_idx, cell in enumerate(row.cells):
            cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
            set_cell_margins(cell)
            if widths and c_idx < len(widths):
                cell.width = Inches(widths[c_idx])
            if r_idx == 0 and header:
                set_cell_shading(cell, NAVY)
            elif r_idx % 2 == 0:
                set_cell_shading(cell, PALE_BLUE)
            for p in cell.paragraphs:
                p.paragraph_format.space_after = Pt(0)
                p.paragraph_format.line_spacing = 1.05
                p.alignment = WD_ALIGN_PARAGRAPH.CENTER if c_idx == 0 else WD_ALIGN_PARAGRAPH.LEFT
                for run in p.runs:
                    set_run_font(
                        run,
                        size=10.5,
                        bold=(r_idx == 0 and header),
                        color="FFFFFF" if r_idx == 0 and header else BLACK,
                    )


def add_role_overview(doc):
    table = doc.add_table(rows=2, cols=3)
    headers = ["Admin App", "Tablet App", "Display App"]
    roles = ["Staff manage rooms and sessions", "Guests choose songs and order food", "The room screen plays karaoke"]
    for i, value in enumerate(headers):
        table.cell(0, i).text = value
    for i, value in enumerate(roles):
        table.cell(1, i).text = value
    style_table(table, widths=[2.2, 2.2, 2.2])
    table.rows[1].cells[0].paragraphs[0].alignment = WD_ALIGN_PARAGRAPH.CENTER
    table.rows[1].cells[1].paragraphs[0].alignment = WD_ALIGN_PARAGRAPH.CENTER
    table.rows[1].cells[2].paragraphs[0].alignment = WD_ALIGN_PARAGRAPH.CENTER

    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(8)
    p.paragraph_format.space_after = Pt(8)
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    run = p.add_run("The central Noraebox system keeps the three apps synchronized.")
    set_run_font(run, size=11, bold=True)


def add_complete_overview(doc):
    table = doc.add_table(rows=1, cols=3)
    for i, text in enumerate(("Staff", "Guests", "Room Screen")):
        table.cell(0, i).text = text
    rows = [
        ("Choose the room", "Search for songs", "Show the room"),
        ("Assign devices", "Browse playlists", "Play videos"),
        ("Start the session", "Build the queue", "Show the next song"),
        ("Set the duration", "Start or skip", "Show time remaining"),
        ("Offer an extension", "Choose extra time", "Show the extension choice"),
        ("Receive food orders", "Place a food order", "Continue karaoke playback"),
        ("Review song requests", "Suggest a missing song", "Show the final song history"),
    ]
    for values in rows:
        cells = table.add_row().cells
        for i, value in enumerate(values):
            cells[i].text = value
    style_table(table, widths=[2.2, 2.2, 2.2])


def add_markdown_body(doc, markdown, *, skip_first_heading=True, architecture=False):
    lines = markdown.splitlines()
    in_code = False
    code_lines = []
    first_heading_skipped = False
    paragraph_buffer = []

    def flush_paragraph():
        nonlocal paragraph_buffer
        if not paragraph_buffer:
            return
        text = " ".join(part.strip() for part in paragraph_buffer).strip()
        if text:
            p = doc.add_paragraph()
            add_inline(p, text)
        paragraph_buffer = []

    for index, raw in enumerate(lines):
        line = raw.rstrip()
        if line.startswith("```"):
            flush_paragraph()
            if not in_code:
                in_code = True
                code_lines = []
            else:
                block = "\n".join(code_lines)
                if architecture and "STAFF" in block and "GUESTS" in block:
                    add_complete_overview(doc)
                elif architecture and "NORAEBOX SYSTEM" in block:
                    add_role_overview(doc)
                else:
                    p = doc.add_paragraph()
                    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
                    for idx, code_line in enumerate(code_lines):
                        run = p.add_run(("\n" if idx else "") + code_line)
                        set_run_font(run, name="Consolas", size=8.5, color=MID_GRAY)
                in_code = False
            continue
        if in_code:
            code_lines.append(line)
            continue
        if not line.strip():
            flush_paragraph()
            continue
        heading = re.match(r"^(#{1,3})\s+(.*)$", line)
        if heading:
            flush_paragraph()
            level = len(heading.group(1))
            text = heading.group(2).strip()
            if skip_first_heading and not first_heading_skipped and level == 1:
                first_heading_skipped = True
                continue
            p = doc.add_paragraph(clean_heading(text), style=f"Heading {min(level, 3)}")
            if clean_heading(text).lower() in {"complete overview", "session extension choices"}:
                p.paragraph_format.page_break_before = True
            set_paragraph_keep(p, keep_next=True)
            continue
        bullet = re.match(r"^(\s*)-\s+(.*)$", line)
        if bullet:
            flush_paragraph()
            indent = len(bullet.group(1))
            p = doc.add_paragraph()
            p.paragraph_format.left_indent = Inches(0.5 if indent >= 2 else 0.28)
            p.paragraph_format.first_line_indent = Inches(-0.18)
            p.paragraph_format.space_after = Pt(3)
            bullet_run = p.add_run("•\u00a0\u00a0")
            set_run_font(bullet_run, size=11)
            add_inline(p, bullet.group(2))
            next_is_bullet = index + 1 < len(lines) and bool(
                re.match(r"^\s*-\s+", lines[index + 1])
            )
            set_paragraph_keep(p, keep_next=next_is_bullet)
            continue
        numbered = re.match(r"^(\s*)(\d+)\.\s+(.*)$", line)
        if numbered:
            flush_paragraph()
            indent = len(numbered.group(1))
            p = doc.add_paragraph()
            p.paragraph_format.left_indent = Inches(0.55 if indent >= 2 else 0.32)
            p.paragraph_format.first_line_indent = Inches(-0.22)
            p.paragraph_format.space_after = Pt(3)
            number_run = p.add_run(f"{numbered.group(2)}. ")
            set_run_font(number_run, size=11)
            add_inline(p, numbered.group(3))
            next_is_numbered = index + 1 < len(lines) and bool(
                re.match(r"^\s*\d+\.\s+", lines[index + 1])
            )
            set_paragraph_keep(p, keep_next=next_is_numbered)
            continue
        paragraph_buffer.append(line)
    flush_paragraph()


def build_simple_architecture():
    source = SIMPLE_MD.read_text(encoding="utf-8")
    doc = Document()
    configure_document(doc, "Noraebox Simple Architecture")
    add_title_block(
        doc,
        "Noraebox Simple Architecture",
        "How the complete karaoke room experience works",
        "Noraebox connects staff, guests, and the room screen around one shared room and session. This guide explains every part of the experience in plain language, from room setup and song selection to extensions, food orders, and session completion.",
    )
    body_start = source.find("## What Noraebox Is")
    source = source[body_start:] if body_start >= 0 else source
    add_markdown_body(doc, source, skip_first_heading=False, architecture=True)
    doc.save(SIMPLE_DOCX)


def build_version_history():
    source = VERSIONS_MD.read_text(encoding="utf-8")
    doc = Document()
    configure_document(doc, "Noraebox Version History")
    add_title_block(
        doc,
        "Noraebox Version History",
        "Major guest and staff improvements",
        "This document records the main Noraebox improvements in date order. It focuses on what changed for guests and staff without describing the underlying technology.",
    )
    first_update = source.find("## Current Update")
    if first_update >= 0:
        source = source[first_update:]
    add_markdown_body(doc, source, skip_first_heading=False, architecture=False)
    doc.save(VERSIONS_DOCX)


if __name__ == "__main__":
    build_simple_architecture()
    build_version_history()
    print(SIMPLE_DOCX)
    print(VERSIONS_DOCX)
