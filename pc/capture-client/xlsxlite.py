# -*- coding: utf-8 -*-
"""最小 xlsx 写入器：只用标准库 zipfile + XML，不引入任何第三方依赖。

xlsx 本质是一个 zip 包，里面放几张 XML 表：
  [Content_Types].xml      包内各部件的 MIME 声明
  _rels/.rels               包级关系（指向 workbook）
  xl/workbook.xml           工作簿（表名列表）
  xl/_rels/workbook.xml.rels 工作簿与各工作表的关系
  xl/styles.xml             样式（这里只要表头加粗 + 边框）
  xl/worksheets/sheet1.xml  工作表数据

为什么不直接用 openpyxl：
  打包用的解释器（Python 3.8）里没有 openpyxl，而客户端要求不新增外部依赖，
  所以这里手写一个约百行的最小实现，Excel / WPS / LibreOffice 都能正常打开。
"""


import os
import re
import zipfile

# Excel 行/列名上限
MAX_ROWS = 1048576
MAX_COLS = 16384

_INVALID_SHEET = re.compile(r"[\[\]:\*\?/\\]")


def _esc(text):
    """XML 文本转义。"""
    s = str(text)
    return (s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
             .replace('"', "&quot;"))


def col_name(idx):
    """0 基列号 → Excel 列名（0 → A，26 → AA）。"""
    name = ""
    n = int(idx) + 1
    while n > 0:
        n, rem = divmod(n - 1, 26)
        name = chr(65 + rem) + name
    return name


def _cell_xml(ref, value, style=0):
    """单个单元格。数字写成数值型，其余写成内联字符串。"""
    attrs = ' s="%d"' % style if style else ""
    if value is None or value == "":
        return '<c r="%s"%s/>' % (ref, attrs)
    if isinstance(value, bool):
        return '<c r="%s"%s t="b"><v>%d</v></c>' % (ref, attrs, 1 if value else 0)
    if isinstance(value, (int, float)):
        return '<c r="%s"%s><v>%s</v></c>' % (ref, attrs, repr(value) if
                                              isinstance(value, float) else value)
    return ('<c r="%s"%s t="inlineStr"><is><t xml:space="preserve">%s</t></is></c>'
            % (ref, attrs, _esc(value)))


def _sheet_xml(headers, rows, widths=None):
    """生成工作表 XML。headers 是表头文字列表，rows 是二维值列表。"""
    parts = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
             '<worksheet xmlns="http://schemas.openxmlformats.org/'
             'spreadsheetml/2006/main">']

    # 列宽：按表头文字长度给个粗略值，太窄的列在 Excel 里看不全
    if widths:
        cols = ['<cols>']
        for i, w in enumerate(widths[:MAX_COLS]):
            width = max(6, min(60, int(w or 10)))
            cols.append('<col min="%d" max="%d" width="%d" customWidth="1"/>'
                        % (i + 1, i + 1, width))
        cols.append('</cols>')
        parts.append("".join(cols))

    parts.append("<sheetData>")

    if headers:
        cells = []
        for i, h in enumerate(headers[:MAX_COLS]):
            cells.append(_cell_xml("%s1" % col_name(i), h, style=1))
        parts.append('<row r="1">%s</row>' % "".join(cells))

    for r, row in enumerate(rows[:MAX_ROWS - 1], start=2):
        cells = []
        for i, v in enumerate(row[:MAX_COLS]):
            cells.append(_cell_xml("%s%d" % (col_name(i), r), v))
        parts.append('<row r="%d">%s</row>' % (r, "".join(cells)))

    parts.append("</sheetData></worksheet>")
    return "".join(parts)


_CONTENT_TYPES = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    '<Default Extension="xml" ContentType="application/xml"/>'
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    '</Types>')

_ROOT_RELS = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    '</Relationships>')

_STYLES = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    '<fonts count="2">'
    '<font><sz val="11"/><name val="Microsoft YaHei"/></font>'
    '<font><b/><sz val="11"/><color rgb="FF1F3864"/><name val="Microsoft YaHei"/></font>'
    '</fonts>'
    '<fills count="2"><fill><patternFill patternType="none"/></fill>'
    '<fill><patternFill patternType="gray125"/></fill></fills>'
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    '<cellXfs count="2">'
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>'
    '</cellXfs>'
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
    '</styleSheet>')


def _workbook_xml(sheet_name):
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        '<sheets><sheet name="%s" sheetId="1" r:id="rId1"/></sheets>'
        '</workbook>' % _esc(sheet_name))


def _workbook_rels():
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
        '</Relationships>')


def write_xlsx(path, headers, rows, sheet_name="数据", widths=None):
    """写一个 xlsx 文件。headers=[...]，rows=[[...], ...]。返回写入行数。"""
    name = _INVALID_SHEET.sub("", str(sheet_name or "数据")).strip() or "数据"
    name = name[:31]
    body = _sheet_xml(headers or [], rows or [], widths)
    folder = os.path.dirname(os.path.abspath(path))
    if folder and not os.path.isdir(folder):
        os.makedirs(folder)
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", _CONTENT_TYPES)
        z.writestr("_rels/.rels", _ROOT_RELS)
        z.writestr("xl/workbook.xml", _workbook_xml(name))
        z.writestr("xl/_rels/workbook.xml.rels", _workbook_rels())
        z.writestr("xl/styles.xml", _STYLES)
        z.writestr("xl/worksheets/sheet1.xml", body)
    return len(rows or [])
