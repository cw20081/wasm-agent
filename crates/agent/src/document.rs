//! Deterministic document generation for the `export_document` tool.
//!
//! Produces real OOXML packages (xlsx/pptx/docx), a simple text PDF, and a
//! standalone HTML report with an inline SVG chart — all in-process, no
//! network, no external service, no JS bridge. OOXML parts are stored
//! (uncompressed) in the zip container, which every OOXML reader accepts.
//!
//! Honest limits: styling is minimal (headings, tables, bullets, one chart);
//! the PDF writer uses the standard Helvetica font with WinAnsi encoding, so
//! characters outside WinAnsi (including CJK) cannot be rendered and are
//! reported back as a warning count instead of silently dropped. Use docx or
//! html for CJK documents.

use serde_json::Value;

pub const MAX_OUTPUT_BYTES: usize = 8 * 1024 * 1024;
const MAX_ROWS: usize = 10_000;
const MAX_COLS: usize = 64;
const MAX_SLIDES: usize = 100;
const MAX_SECTIONS: usize = 200;
const MAX_TEXT: usize = 512 * 1024;

pub struct Generated {
    pub bytes: Vec<u8>,
    pub warning: Option<String>,
}

fn esc(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

/// Strip characters that are illegal in XML 1.0.
fn xml_text(text: &str) -> String {
    esc(&text
        .chars()
        .filter(|c| !c.is_control() || matches!(c, '\t' | '\n' | '\r'))
        .collect::<String>())
}

fn check_text(text: &str) -> Result<(), String> {
    if text.len() > MAX_TEXT {
        return Err("document text exceeds 512 KiB".into());
    }
    Ok(())
}

fn strings(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

// ---------- zip (stored entries) ----------

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &byte in data {
        crc ^= byte as u32;
        for _ in 0..8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0xedb8_8320
            } else {
                crc >> 1
            };
        }
    }
    !crc
}

fn zip_store(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut central = Vec::new();
    for (name, data) in entries {
        let offset = out.len() as u32;
        let crc = crc32(data);
        let size = data.len() as u32;
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes()); // version needed
        out.extend_from_slice(&0x0800u16.to_le_bytes()); // UTF-8 names
        out.extend_from_slice(&0u16.to_le_bytes()); // stored
        out.extend_from_slice(&0u16.to_le_bytes()); // time
        out.extend_from_slice(&0x21u16.to_le_bytes()); // date 1980-01-01
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&(name.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(data);

        central.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&0x0800u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0x21u16.to_le_bytes());
        central.extend_from_slice(&crc.to_le_bytes());
        central.extend_from_slice(&size.to_le_bytes());
        central.extend_from_slice(&size.to_le_bytes());
        central.extend_from_slice(&(name.len() as u16).to_le_bytes());
        central.extend_from_slice(&[0u8; 12]); // extra, comment, disk, attrs
        central.extend_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(name.as_bytes());
    }
    let central_offset = out.len() as u32;
    out.extend_from_slice(&central);
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&[0u8; 4]);
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(central.len() as u32).to_le_bytes());
    out.extend_from_slice(&central_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

const XML_DECL: &str = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n";

// ---------- xlsx ----------

fn column_name(mut index: usize) -> String {
    let mut name = String::new();
    loop {
        name.insert(0, (b'A' + (index % 26) as u8) as char);
        if index < 26 {
            return name;
        }
        index = index / 26 - 1;
    }
}

fn sheet_xml(rows: &[Vec<Value>]) -> String {
    let mut xml = format!(
        "{XML_DECL}<worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><sheetData>"
    );
    for (r, row) in rows.iter().enumerate() {
        xml.push_str(&format!("<row r=\"{}\">", r + 1));
        for (c, cell) in row.iter().enumerate() {
            let reference = format!("{}{}", column_name(c), r + 1);
            match cell {
                Value::Null => {}
                Value::Bool(b) => xml.push_str(&format!(
                    "<c r=\"{reference}\" t=\"b\"><v>{}</v></c>",
                    u8::from(*b)
                )),
                Value::Number(n) => {
                    xml.push_str(&format!("<c r=\"{reference}\"><v>{n}</v></c>"))
                }
                Value::String(s) => xml.push_str(&format!(
                    "<c r=\"{reference}\" t=\"inlineStr\"><is><t xml:space=\"preserve\">{}</t></is></c>",
                    xml_text(s)
                )),
                Value::Object(obj) => {
                    // Explicit formula cells only: {"formula": "SUM(B2:B3)"}.
                    // A plain string starting with "=" stays text, so data
                    // copied from untrusted sources cannot become a formula.
                    if let Some(formula) = obj.get("formula").and_then(Value::as_str) {
                        xml.push_str(&format!(
                            "<c r=\"{reference}\"><f>{}</f></c>",
                            xml_text(formula.trim_start_matches('='))
                        ));
                    }
                }
                Value::Array(_) => {}
            }
        }
        xml.push_str("</row>");
    }
    xml.push_str("</sheetData></worksheet>");
    xml
}

fn xlsx(args: &Value) -> Result<Generated, String> {
    let sheets = args
        .get("sheets")
        .and_then(Value::as_array)
        .filter(|s| !s.is_empty())
        .ok_or("xlsx requires a non-empty `sheets` array")?;
    if sheets.len() > 32 {
        return Err("at most 32 sheets".into());
    }
    let mut names = Vec::new();
    let mut sheet_parts: Vec<(String, String)> = Vec::new();
    let mut total_rows = 0usize;
    for (i, sheet) in sheets.iter().enumerate() {
        let name = sheet
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("Sheet")
            .chars()
            .filter(|c| !matches!(c, '[' | ']' | ':' | '*' | '?' | '/' | '\\'))
            .take(31)
            .collect::<String>();
        let name = if name.trim().is_empty() {
            format!("Sheet{}", i + 1)
        } else {
            name
        };
        let rows: Vec<Vec<Value>> = sheet
            .get("rows")
            .and_then(Value::as_array)
            .ok_or("each sheet requires a `rows` array")?
            .iter()
            .map(|row| {
                row.as_array()
                    .map(|cells| cells.iter().take(MAX_COLS).cloned().collect())
                    .unwrap_or_else(|| vec![row.clone()])
            })
            .collect();
        total_rows += rows.len();
        if total_rows > MAX_ROWS {
            return Err(format!("at most {MAX_ROWS} rows in total"));
        }
        names.push(name);
        sheet_parts.push((
            format!("xl/worksheets/sheet{}.xml", i + 1),
            sheet_xml(&rows),
        ));
    }
    let mut content_types = format!(
        "{XML_DECL}<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">\
         <Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>\
         <Default Extension=\"xml\" ContentType=\"application/xml\"/>\
         <Override PartName=\"/xl/workbook.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/>"
    );
    let mut workbook = format!(
        "{XML_DECL}<workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" \
         xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><sheets>"
    );
    let mut rels = format!(
        "{XML_DECL}<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">"
    );
    for (i, name) in names.iter().enumerate() {
        content_types.push_str(&format!(
            "<Override PartName=\"/xl/worksheets/sheet{}.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/>",
            i + 1
        ));
        workbook.push_str(&format!(
            "<sheet name=\"{}\" sheetId=\"{}\" r:id=\"rId{}\"/>",
            xml_text(name),
            i + 1,
            i + 1
        ));
        rels.push_str(&format!(
            "<Relationship Id=\"rId{}\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet{}.xml\"/>",
            i + 1,
            i + 1
        ));
    }
    content_types.push_str("</Types>");
    workbook.push_str("</sheets></workbook>");
    rels.push_str("</Relationships>");
    let root_rels = format!(
        "{XML_DECL}<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">\
         <Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/></Relationships>"
    );
    let mut entries: Vec<(&str, &[u8])> = vec![
        ("[Content_Types].xml", content_types.as_bytes()),
        ("_rels/.rels", root_rels.as_bytes()),
        ("xl/workbook.xml", workbook.as_bytes()),
        ("xl/_rels/workbook.xml.rels", rels.as_bytes()),
    ];
    for (path, xml) in &sheet_parts {
        entries.push((path.as_str(), xml.as_bytes()));
    }
    Ok(Generated {
        bytes: zip_store(&entries),
        warning: None,
    })
}

// ---------- docx ----------

struct Section {
    heading: String,
    paragraphs: Vec<String>,
    table: Option<(Vec<String>, Vec<Vec<String>>)>,
}

fn sections(args: &Value) -> Result<Vec<Section>, String> {
    let raw = args.get("sections").and_then(Value::as_array);
    let mut out = Vec::new();
    if let Some(raw) = raw {
        if raw.len() > MAX_SECTIONS {
            return Err(format!("at most {MAX_SECTIONS} sections"));
        }
        for item in raw {
            let table = item.get("table").map(|t| {
                let headers = strings(t.get("headers"));
                let rows = t
                    .get("rows")
                    .and_then(Value::as_array)
                    .map(|rows| {
                        rows.iter()
                            .take(MAX_ROWS)
                            .map(|row| {
                                row.as_array()
                                    .map(|cells| {
                                        cells.iter().take(MAX_COLS).map(cell_text).collect()
                                    })
                                    .unwrap_or_default()
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                (headers, rows)
            });
            out.push(Section {
                heading: item
                    .get("heading")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                paragraphs: strings(item.get("paragraphs")),
                table,
            });
        }
    }
    if out.is_empty() {
        // Convenience shape: title + plain text body.
        let body = args.get("text").and_then(Value::as_str).unwrap_or_default();
        out.push(Section {
            heading: String::new(),
            paragraphs: body.lines().map(str::to_owned).collect(),
            table: None,
        });
    }
    for section in &out {
        check_text(&section.heading)?;
        for p in &section.paragraphs {
            check_text(p)?;
        }
    }
    Ok(out)
}

fn cell_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn docx(args: &Value) -> Result<Generated, String> {
    let title = args
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or_default();
    check_text(title)?;
    let mut body = String::new();
    if !title.is_empty() {
        body.push_str(&format!(
            "<w:p><w:pPr><w:pStyle w:val=\"Title\"/></w:pPr><w:r><w:t xml:space=\"preserve\">{}</w:t></w:r></w:p>",
            xml_text(title)
        ));
    }
    for section in sections(args)? {
        if !section.heading.is_empty() {
            body.push_str(&format!(
                "<w:p><w:pPr><w:pStyle w:val=\"Heading1\"/></w:pPr><w:r><w:t xml:space=\"preserve\">{}</w:t></w:r></w:p>",
                xml_text(&section.heading)
            ));
        }
        for paragraph in &section.paragraphs {
            body.push_str(&format!(
                "<w:p><w:r><w:t xml:space=\"preserve\">{}</w:t></w:r></w:p>",
                xml_text(paragraph)
            ));
        }
        if let Some((headers, rows)) = &section.table {
            body.push_str("<w:tbl><w:tblPr><w:tblStyle w:val=\"TableGrid\"/></w:tblPr>");
            let mut emit_row = |cells: &[String], bold: bool| {
                body.push_str("<w:tr>");
                for cell in cells {
                    body.push_str(&format!(
                        "<w:tc><w:p><w:r>{}<w:t xml:space=\"preserve\">{}</w:t></w:r></w:p></w:tc>",
                        if bold { "<w:rPr><w:b/></w:rPr>" } else { "" },
                        xml_text(cell)
                    ));
                }
                body.push_str("</w:tr>");
            };
            if !headers.is_empty() {
                emit_row(headers, true);
            }
            for row in rows {
                emit_row(row, false);
            }
            body.push_str("</w:tbl>");
        }
    }
    let document = format!(
        "{XML_DECL}<w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"><w:body>{body}\
         <w:sectPr><w:pgSz w:w=\"11906\" w:h=\"16838\"/><w:pgMar w:top=\"1440\" w:bottom=\"1440\" w:left=\"1440\" w:right=\"1440\"/></w:sectPr></w:body></w:document>"
    );
    let styles = format!(
        "{XML_DECL}<w:styles xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\">\
         <w:style w:type=\"paragraph\" w:default=\"1\" w:styleId=\"Normal\"><w:name w:val=\"Normal\"/></w:style>\
         <w:style w:type=\"paragraph\" w:styleId=\"Title\"><w:name w:val=\"Title\"/><w:basedOn w:val=\"Normal\"/>\
         <w:rPr><w:b/><w:sz w:val=\"56\"/></w:rPr></w:style>\
         <w:style w:type=\"paragraph\" w:styleId=\"Heading1\"><w:name w:val=\"heading 1\"/><w:basedOn w:val=\"Normal\"/>\
         <w:pPr><w:spacing w:before=\"360\" w:after=\"120\"/></w:pPr><w:rPr><w:b/><w:sz w:val=\"36\"/></w:rPr></w:style>\
         <w:style w:type=\"table\" w:styleId=\"TableGrid\"><w:name w:val=\"Table Grid\"/><w:tblPr><w:tblBorders>\
         <w:top w:val=\"single\" w:sz=\"4\"/><w:left w:val=\"single\" w:sz=\"4\"/><w:bottom w:val=\"single\" w:sz=\"4\"/>\
         <w:right w:val=\"single\" w:sz=\"4\"/><w:insideH w:val=\"single\" w:sz=\"4\"/><w:insideV w:val=\"single\" w:sz=\"4\"/>\
         </w:tblBorders></w:tblPr></w:style></w:styles>"
    );
    let content_types = format!(
        "{XML_DECL}<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">\
         <Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>\
         <Default Extension=\"xml\" ContentType=\"application/xml\"/>\
         <Override PartName=\"/word/document.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml\"/>\
         <Override PartName=\"/word/styles.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml\"/></Types>"
    );
    let root_rels = format!(
        "{XML_DECL}<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">\
         <Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"word/document.xml\"/></Relationships>"
    );
    let doc_rels = format!(
        "{XML_DECL}<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">\
         <Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles\" Target=\"styles.xml\"/></Relationships>"
    );
    Ok(Generated {
        bytes: zip_store(&[
            ("[Content_Types].xml", content_types.as_bytes()),
            ("_rels/.rels", root_rels.as_bytes()),
            ("word/document.xml", document.as_bytes()),
            ("word/styles.xml", styles.as_bytes()),
            ("word/_rels/document.xml.rels", doc_rels.as_bytes()),
        ]),
        warning: None,
    })
}

// ---------- pptx ----------

fn pptx_text_box(
    id: u32,
    name: &str,
    x: i64,
    y: i64,
    cx: i64,
    cy: i64,
    paragraphs: &str,
) -> String {
    format!(
        "<p:sp><p:nvSpPr><p:cNvPr id=\"{id}\" name=\"{name}\"/><p:cNvSpPr><a:spLocks noGrp=\"1\"/></p:cNvSpPr><p:nvPr/></p:nvSpPr>\
         <p:spPr><a:xfrm><a:off x=\"{x}\" y=\"{y}\"/><a:ext cx=\"{cx}\" cy=\"{cy}\"/></a:xfrm>\
         <a:prstGeom prst=\"rect\"><a:avLst/></a:prstGeom></p:spPr>\
         <p:txBody><a:bodyPr wrap=\"square\"><a:normAutofit/></a:bodyPr><a:lstStyle/>{paragraphs}</p:txBody></p:sp>"
    )
}

fn pptx_paragraph(text: &str, size: u32, bold: bool, bullet: bool) -> String {
    format!(
        "<a:p><a:pPr lvl=\"0\">{}</a:pPr><a:r><a:rPr lang=\"zh-TW\" sz=\"{size}\"{}/><a:t>{}</a:t></a:r></a:p>",
        if bullet {
            "<a:buChar char=\"•\"/>"
        } else {
            "<a:buNone/>"
        },
        if bold { " b=\"1\"" } else { "" },
        xml_text(text)
    )
}

fn pptx(args: &Value) -> Result<Generated, String> {
    let slides = args
        .get("slides")
        .and_then(Value::as_array)
        .filter(|s| !s.is_empty())
        .ok_or("pptx requires a non-empty `slides` array")?;
    if slides.len() > MAX_SLIDES {
        return Err(format!("at most {MAX_SLIDES} slides"));
    }
    let mut slide_parts: Vec<(String, String)> = Vec::new();
    for (i, slide) in slides.iter().enumerate() {
        let title = slide
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default();
        check_text(title)?;
        let bullets = strings(slide.get("bullets"));
        for bullet in &bullets {
            check_text(bullet)?;
        }
        let title_box = pptx_text_box(
            2,
            "Title",
            457_200,
            274_638,
            11_275_200,
            1_143_000,
            &pptx_paragraph(title, 4000, true, false),
        );
        let bullet_paragraphs: String = bullets
            .iter()
            .map(|b| pptx_paragraph(b, 2400, false, true))
            .collect();
        let body_box = pptx_text_box(
            3,
            "Content",
            457_200,
            1_600_200,
            11_275_200,
            4_800_600,
            if bullet_paragraphs.is_empty() {
                "<a:p/>"
            } else {
                &bullet_paragraphs
            },
        );
        let xml = format!(
            "{XML_DECL}<p:sld xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" \
             xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" \
             xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\">\
             <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>\
             <p:grpSpPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"0\" cy=\"0\"/><a:chOff x=\"0\" y=\"0\"/><a:chExt cx=\"0\" cy=\"0\"/></a:xfrm></p:grpSpPr>\
             {title_box}{body_box}</p:spTree></p:cSld></p:sld>"
        );
        slide_parts.push((format!("ppt/slides/slide{}.xml", i + 1), xml));
    }
    let count = slides.len();
    let mut content_types = format!(
        "{XML_DECL}<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">\
         <Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>\
         <Default Extension=\"xml\" ContentType=\"application/xml\"/>\
         <Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/>\
         <Override PartName=\"/ppt/slideMasters/slideMaster1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml\"/>\
         <Override PartName=\"/ppt/slideLayouts/slideLayout1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml\"/>\
         <Override PartName=\"/ppt/theme/theme1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.theme+xml\"/>"
    );
    let mut slide_ids = String::new();
    let mut pres_rels = format!(
        "{XML_DECL}<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">\
         <Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster\" Target=\"slideMasters/slideMaster1.xml\"/>"
    );
    for i in 0..count {
        content_types.push_str(&format!(
            "<Override PartName=\"/ppt/slides/slide{}.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slide+xml\"/>",
            i + 1
        ));
        slide_ids.push_str(&format!(
            "<p:sldId id=\"{}\" r:id=\"rId{}\"/>",
            256 + i,
            i + 2
        ));
        pres_rels.push_str(&format!(
            "<Relationship Id=\"rId{}\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide\" Target=\"slides/slide{}.xml\"/>",
            i + 2,
            i + 1
        ));
    }
    content_types.push_str("</Types>");
    pres_rels.push_str("</Relationships>");
    let presentation = format!(
        "{XML_DECL}<p:presentation xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" \
         xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" \
         xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\">\
         <p:sldMasterIdLst><p:sldMasterId id=\"2147483648\" r:id=\"rId1\"/></p:sldMasterIdLst>\
         <p:sldIdLst>{slide_ids}</p:sldIdLst><p:sldSz cx=\"12192000\" cy=\"6858000\"/></p:presentation>"
    );
    let root_rels = format!(
        "{XML_DECL}<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">\
         <Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"ppt/presentation.xml\"/></Relationships>"
    );
    let master = format!(
        "{XML_DECL}<p:sldMaster xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" \
         xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" \
         xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\">\
         <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>\
         <p:grpSpPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"0\" cy=\"0\"/><a:chOff x=\"0\" y=\"0\"/><a:chExt cx=\"0\" cy=\"0\"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld>\
         <p:clrMap bg1=\"lt1\" tx1=\"dk1\" bg2=\"lt2\" tx2=\"dk2\" accent1=\"accent1\" accent2=\"accent2\" accent3=\"accent3\" accent4=\"accent4\" accent5=\"accent5\" accent6=\"accent6\" hlink=\"hlink\" folHlink=\"folHlink\"/>\
         <p:sldLayoutIdLst><p:sldLayoutId id=\"2147483649\" r:id=\"rId1\"/></p:sldLayoutIdLst>\
         <p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>"
    );
    let master_rels = format!(
        "{XML_DECL}<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">\
         <Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/>\
         <Relationship Id=\"rId2\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme\" Target=\"../theme/theme1.xml\"/></Relationships>"
    );
    let layout = format!(
        "{XML_DECL}<p:sldLayout xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" \
         xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" \
         xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\" type=\"blank\">\
         <p:cSld name=\"Blank\"><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>\
         <p:grpSpPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"0\" cy=\"0\"/><a:chOff x=\"0\" y=\"0\"/><a:chExt cx=\"0\" cy=\"0\"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld></p:sldLayout>"
    );
    let layout_rels = format!(
        "{XML_DECL}<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">\
         <Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster\" Target=\"../slideMasters/slideMaster1.xml\"/></Relationships>"
    );
    let slide_rels = layout_rels.clone();
    let theme = format!(
        "{XML_DECL}<a:theme xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" name=\"Office Theme\">\
         <a:themeElements><a:clrScheme name=\"Office\">\
         <a:dk1><a:sysClr val=\"windowText\" lastClr=\"000000\"/></a:dk1><a:lt1><a:sysClr val=\"window\" lastClr=\"FFFFFF\"/></a:lt1>\
         <a:dk2><a:srgbClr val=\"44546A\"/></a:dk2><a:lt2><a:srgbClr val=\"E7E6E6\"/></a:lt2>\
         <a:accent1><a:srgbClr val=\"4472C4\"/></a:accent1><a:accent2><a:srgbClr val=\"ED7D31\"/></a:accent2>\
         <a:accent3><a:srgbClr val=\"A5A5A5\"/></a:accent3><a:accent4><a:srgbClr val=\"FFC000\"/></a:accent4>\
         <a:accent5><a:srgbClr val=\"5B9BD5\"/></a:accent5><a:accent6><a:srgbClr val=\"70AD47\"/></a:accent6>\
         <a:hlink><a:srgbClr val=\"0563C1\"/></a:hlink><a:folHlink><a:srgbClr val=\"954F72\"/></a:folHlink></a:clrScheme>\
         <a:fontScheme name=\"Office\"><a:majorFont><a:latin typeface=\"Calibri\"/><a:ea typeface=\"Microsoft JhengHei\"/></a:majorFont>\
         <a:minorFont><a:latin typeface=\"Calibri\"/><a:ea typeface=\"Microsoft JhengHei\"/></a:minorFont></a:fontScheme>\
         <a:fmtScheme name=\"Office\"><a:fillStyleLst><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill>\
         <a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill></a:fillStyleLst>\
         <a:lnStyleLst><a:ln w=\"9525\"><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill></a:ln>\
         <a:ln w=\"9525\"><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill></a:ln>\
         <a:ln w=\"9525\"><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill></a:ln></a:lnStyleLst>\
         <a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle>\
         <a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>\
         <a:bgFillStyleLst><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill>\
         <a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill></a:bgFillStyleLst>\
         </a:fmtScheme></a:themeElements></a:theme>"
    );
    let mut entries: Vec<(&str, &[u8])> = vec![
        ("[Content_Types].xml", content_types.as_bytes()),
        ("_rels/.rels", root_rels.as_bytes()),
        ("ppt/presentation.xml", presentation.as_bytes()),
        ("ppt/_rels/presentation.xml.rels", pres_rels.as_bytes()),
        ("ppt/slideMasters/slideMaster1.xml", master.as_bytes()),
        (
            "ppt/slideMasters/_rels/slideMaster1.xml.rels",
            master_rels.as_bytes(),
        ),
        ("ppt/slideLayouts/slideLayout1.xml", layout.as_bytes()),
        (
            "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
            layout_rels.as_bytes(),
        ),
        ("ppt/theme/theme1.xml", theme.as_bytes()),
    ];
    let rel_paths: Vec<String> = (0..count)
        .map(|i| format!("ppt/slides/_rels/slide{}.xml.rels", i + 1))
        .collect();
    for (path, xml) in &slide_parts {
        entries.push((path.as_str(), xml.as_bytes()));
    }
    for path in &rel_paths {
        entries.push((path.as_str(), slide_rels.as_bytes()));
    }
    Ok(Generated {
        bytes: zip_store(&entries),
        warning: None,
    })
}

// ---------- pdf (WinAnsi text) ----------

fn winansi(text: &str, replaced: &mut usize) -> Vec<u8> {
    let mut out = Vec::new();
    for c in text.chars() {
        let byte = match c {
            '\u{20}'..='\u{7e}' | '\u{a0}'..='\u{ff}' => c as u32,
            '€' => 0x80,
            '‚' => 0x82,
            '„' => 0x84,
            '…' => 0x85,
            '‘' => 0x91,
            '’' => 0x92,
            '“' => 0x93,
            '”' => 0x94,
            '•' => 0x95,
            '–' => 0x96,
            '—' => 0x97,
            '\t' => 0x20,
            _ => {
                *replaced += 1;
                b'?' as u32
            }
        };
        out.push(byte as u8);
    }
    out
}

fn pdf_escape(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    for &b in bytes {
        match b {
            b'(' | b')' | b'\\' => {
                out.push(b'\\');
                out.push(b);
            }
            0x20..=0x7e => out.push(b),
            _ => out.extend_from_slice(format!("\\{b:03o}").as_bytes()),
        }
    }
    out
}

fn wrap(text: &str, width: usize) -> Vec<String> {
    let mut lines = Vec::new();
    for raw in text.lines() {
        if raw.chars().count() <= width {
            lines.push(raw.to_owned());
            continue;
        }
        let mut current = String::new();
        for word in raw.split_whitespace() {
            if !current.is_empty() && current.chars().count() + 1 + word.chars().count() > width {
                lines.push(std::mem::take(&mut current));
            }
            if word.chars().count() > width {
                // Long unbroken token: hard-split on char boundaries.
                let mut rest = word;
                while rest.chars().count() > width {
                    let cut = rest
                        .char_indices()
                        .nth(width)
                        .map(|(i, _)| i)
                        .unwrap_or(rest.len());
                    lines.push(rest[..cut].to_owned());
                    rest = &rest[cut..];
                }
                current = rest.to_owned();
            } else {
                if !current.is_empty() {
                    current.push(' ');
                }
                current.push_str(word);
            }
        }
        lines.push(current);
    }
    if lines.is_empty() {
        lines.push(String::new());
    }
    lines
}

fn pdf(args: &Value) -> Result<Generated, String> {
    let title = args
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or_default();
    check_text(title)?;
    // (text, font size, leading)
    let mut lines: Vec<(String, u32)> = Vec::new();
    if !title.is_empty() {
        for line in wrap(title, 60) {
            lines.push((line, 20));
        }
        lines.push((String::new(), 11));
    }
    for section in sections(args)? {
        if !section.heading.is_empty() {
            lines.push((String::new(), 11));
            for line in wrap(&section.heading, 72) {
                lines.push((line, 15));
            }
        }
        for paragraph in &section.paragraphs {
            for line in wrap(paragraph, 92) {
                lines.push((line, 11));
            }
            lines.push((String::new(), 11));
        }
        if let Some((headers, rows)) = &section.table {
            if !headers.is_empty() {
                for line in wrap(&headers.join(" | "), 92) {
                    lines.push((line, 11));
                }
            }
            for row in rows {
                for line in wrap(&row.join(" | "), 92) {
                    lines.push((line, 11));
                }
            }
            lines.push((String::new(), 11));
        }
    }
    const LINES_PER_PAGE: usize = 46;
    let pages: Vec<&[(String, u32)]> = lines.chunks(LINES_PER_PAGE).collect();
    let pages = if pages.is_empty() {
        vec![&[][..]]
    } else {
        pages
    };
    let mut replaced = 0usize;
    // Objects: 1 catalog, 2 pages, 3 font, then per page: page + content.
    let mut objects: Vec<Vec<u8>> = Vec::new();
    let kids: Vec<String> = (0..pages.len())
        .map(|i| format!("{} 0 R", 4 + i * 2))
        .collect();
    objects.push(b"<< /Type /Catalog /Pages 2 0 R >>".to_vec());
    objects.push(
        format!(
            "<< /Type /Pages /Kids [{}] /Count {} >>",
            kids.join(" "),
            pages.len()
        )
        .into_bytes(),
    );
    objects.push(
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
            .to_vec(),
    );
    for (page_index, page_lines) in pages.iter().enumerate() {
        let content_id = 5 + page_index * 2;
        objects.push(
            format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] \
                 /Resources << /Font << /F1 3 0 R >> >> /Contents {content_id} 0 R >>"
            )
            .into_bytes(),
        );
        let mut stream = Vec::new();
        let mut y = 790i32;
        for (text, size) in page_lines.iter() {
            if !text.is_empty() {
                stream.extend_from_slice(format!("BT /F1 {size} Tf 56 {y} Td (").as_bytes());
                stream.extend_from_slice(&pdf_escape(&winansi(text, &mut replaced)));
                stream.extend_from_slice(b") Tj ET\n");
            }
            y -= (*size as i32) + 6;
        }
        let mut content = format!("<< /Length {} >>\nstream\n", stream.len()).into_bytes();
        content.extend_from_slice(&stream);
        content.extend_from_slice(b"endstream");
        objects.push(content);
    }
    let mut out = b"%PDF-1.4\n".to_vec();
    let mut offsets = Vec::new();
    for (i, object) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n", i + 1).as_bytes());
        out.extend_from_slice(object);
        out.extend_from_slice(b"\nendobj\n");
    }
    let xref = out.len();
    out.extend_from_slice(format!("xref\n0 {}\n", objects.len() + 1).as_bytes());
    out.extend_from_slice(b"0000000000 65535 f \n");
    for offset in &offsets {
        out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
            objects.len() + 1
        )
        .as_bytes(),
    );
    Ok(Generated {
        bytes: out,
        warning: (replaced > 0).then(|| {
            format!(
                "{replaced} character(s) are outside the PDF WinAnsi encoding (e.g. CJK) and were replaced with '?'. Use docx or html for CJK text."
            )
        }),
    })
}

// ---------- html report with SVG chart ----------

fn chart_svg(args: &Value) -> Result<String, String> {
    let Some(chart) = args.get("chart") else {
        return Ok(String::new());
    };
    let labels = strings(chart.get("labels"));
    let series = chart
        .get("series")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if labels.is_empty() || series.is_empty() || labels.len() > 200 || series.len() > 8 {
        return Err("chart requires 1-200 labels and 1-8 series".into());
    }
    let kind = chart.get("type").and_then(Value::as_str).unwrap_or("bar");
    if !matches!(kind, "bar" | "line") {
        return Err("chart type must be bar or line".into());
    }
    let values: Vec<(String, Vec<f64>)> = series
        .iter()
        .map(|s| {
            (
                s.get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                s.get("values")
                    .and_then(Value::as_array)
                    .map(|v| {
                        v.iter()
                            .map(|n| n.as_f64().filter(|x| x.is_finite()).unwrap_or(0.0))
                            .collect()
                    })
                    .unwrap_or_default(),
            )
        })
        .collect();
    let max = values
        .iter()
        .flat_map(|(_, v)| v.iter().copied())
        .fold(0.0f64, f64::max);
    let min = values
        .iter()
        .flat_map(|(_, v)| v.iter().copied())
        .fold(0.0f64, f64::min);
    let (width, height, pad) = (880.0f64, 420.0f64, 56.0f64);
    let plot_w = width - pad * 2.0;
    let plot_h = height - pad * 2.0;
    let span = if (max - min).abs() < f64::EPSILON {
        1.0
    } else {
        max - min
    };
    let y = |v: f64| pad + plot_h - (v - min) / span * plot_h;
    let colors = [
        "#4472c4", "#ed7d31", "#70ad47", "#ffc000", "#5b9bd5", "#a5a5a5", "#264478", "#9e480e",
    ];
    let mut svg = format!(
        "<svg viewBox=\"0 0 {width} {height}\" role=\"img\" style=\"max-width:100%;height:auto\">"
    );
    svg.push_str(&format!(
        "<line x1=\"{pad}\" y1=\"{}\" x2=\"{}\" y2=\"{}\" stroke=\"#888\"/>",
        y(0.0f64.clamp(min, max)),
        width - pad,
        y(0.0f64.clamp(min, max))
    ));
    svg.push_str(&format!(
        "<text x=\"4\" y=\"{}\" font-size=\"12\">{max}</text><text x=\"4\" y=\"{}\" font-size=\"12\">{min}</text>",
        pad + 4.0,
        height - pad
    ));
    let group_w = plot_w / labels.len() as f64;
    for (i, label) in labels.iter().enumerate() {
        let x = pad + group_w * (i as f64 + 0.5);
        svg.push_str(&format!(
            "<text x=\"{x:.1}\" y=\"{}\" font-size=\"12\" text-anchor=\"middle\">{}</text>",
            height - pad + 18.0,
            esc(label)
        ));
    }
    for (s, (name, vals)) in values.iter().enumerate() {
        let color = colors[s % colors.len()];
        if kind == "bar" {
            let bar_w = group_w * 0.8 / values.len() as f64;
            for (i, v) in vals.iter().take(labels.len()).enumerate() {
                let x = pad + group_w * i as f64 + group_w * 0.1 + bar_w * s as f64;
                let top = y(v.max(0.0f64.clamp(min, max)));
                let bottom = y(v.min(0.0f64.clamp(min, max)));
                svg.push_str(&format!(
                    "<rect x=\"{x:.1}\" y=\"{top:.1}\" width=\"{bar_w:.1}\" height=\"{:.1}\" fill=\"{color}\"><title>{} {}: {v}</title></rect>",
                    (bottom - top).max(1.0),
                    esc(name),
                    esc(&labels[i])
                ));
            }
        } else {
            let points: Vec<String> = vals
                .iter()
                .take(labels.len())
                .enumerate()
                .map(|(i, v)| format!("{:.1},{:.1}", pad + group_w * (i as f64 + 0.5), y(*v)))
                .collect();
            svg.push_str(&format!(
                "<polyline fill=\"none\" stroke=\"{color}\" stroke-width=\"2.5\" points=\"{}\"/>",
                points.join(" ")
            ));
            for (i, v) in vals.iter().take(labels.len()).enumerate() {
                svg.push_str(&format!(
                    "<circle cx=\"{:.1}\" cy=\"{:.1}\" r=\"3.5\" fill=\"{color}\"><title>{} {}: {v}</title></circle>",
                    pad + group_w * (i as f64 + 0.5),
                    y(*v),
                    esc(name),
                    esc(&labels[i])
                ));
            }
        }
        svg.push_str(&format!(
            "<text x=\"{}\" y=\"{}\" font-size=\"13\" fill=\"{color}\">■ {}</text>",
            pad + 130.0 * s as f64,
            24.0,
            esc(name)
        ));
    }
    svg.push_str("</svg>");
    Ok(svg)
}

fn html(args: &Value) -> Result<Generated, String> {
    let title = args
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("Report");
    check_text(title)?;
    let mut body = format!("<h1>{}</h1>", esc(title));
    body.push_str(&chart_svg(args)?);
    for section in sections(args)? {
        if !section.heading.is_empty() {
            body.push_str(&format!("<h2>{}</h2>", esc(&section.heading)));
        }
        for paragraph in &section.paragraphs {
            body.push_str(&format!("<p>{}</p>", esc(paragraph)));
        }
        if let Some((headers, rows)) = &section.table {
            body.push_str("<table>");
            if !headers.is_empty() {
                body.push_str("<thead><tr>");
                for header in headers {
                    body.push_str(&format!("<th>{}</th>", esc(header)));
                }
                body.push_str("</tr></thead>");
            }
            body.push_str("<tbody>");
            for row in rows {
                body.push_str("<tr>");
                for cell in row {
                    body.push_str(&format!("<td>{}</td>", esc(cell)));
                }
                body.push_str("</tr>");
            }
            body.push_str("</tbody></table>");
        }
    }
    // Sheets render as tables too, so one payload can feed xlsx and html.
    if let Some(sheets) = args.get("sheets").and_then(Value::as_array) {
        for sheet in sheets {
            if let Some(name) = sheet.get("name").and_then(Value::as_str) {
                body.push_str(&format!("<h2>{}</h2>", esc(name)));
            }
            body.push_str("<table><tbody>");
            if let Some(rows) = sheet.get("rows").and_then(Value::as_array) {
                for row in rows.iter().take(MAX_ROWS) {
                    body.push_str("<tr>");
                    if let Some(cells) = row.as_array() {
                        for cell in cells.iter().take(MAX_COLS) {
                            body.push_str(&format!("<td>{}</td>", esc(&cell_text(cell))));
                        }
                    }
                    body.push_str("</tr>");
                }
            }
            body.push_str("</tbody></table>");
        }
    }
    let page = format!(
        "<!DOCTYPE html>\n<html lang=\"zh-Hant\"><head><meta charset=\"utf-8\">\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\
         <title>{}</title><style>\
         body{{font-family:system-ui,'Microsoft JhengHei',sans-serif;max-width:920px;margin:2rem auto;padding:0 1rem;line-height:1.6;color:#1a1a1a}}\
         table{{border-collapse:collapse;margin:1rem 0}}th,td{{border:1px solid #bbb;padding:.35rem .6rem;text-align:left}}\
         th{{background:#eef2f8}}@media print{{body{{margin:0}}}}\
         @media (prefers-color-scheme:dark){{body{{background:#161b22;color:#dde6ef}}th{{background:#1f2937}}th,td{{border-color:#39424f}}}}\
         </style></head><body>{body}</body></html>\n",
        esc(title)
    );
    Ok(Generated {
        bytes: page.into_bytes(),
        warning: None,
    })
}

pub fn generate(format: &str, args: &Value) -> Result<Generated, String> {
    let generated = match format {
        "xlsx" => xlsx(args)?,
        "pptx" => pptx(args)?,
        "docx" => docx(args)?,
        "pdf" => pdf(args)?,
        "html" => html(args)?,
        other => return Err(format!("unsupported document format: {other}")),
    };
    if generated.bytes.len() > MAX_OUTPUT_BYTES {
        return Err("generated document exceeds 8 MiB".into());
    }
    Ok(generated)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn unzip_names(bytes: &[u8]) -> Vec<(String, Vec<u8>)> {
        // Walk local file headers of stored entries.
        let mut out = Vec::new();
        let mut pos = 0usize;
        while pos + 30 <= bytes.len() && &bytes[pos..pos + 4] == b"PK\x03\x04" {
            let size = u32::from_le_bytes(bytes[pos + 18..pos + 22].try_into().unwrap()) as usize;
            let name_len =
                u16::from_le_bytes(bytes[pos + 26..pos + 28].try_into().unwrap()) as usize;
            let name = String::from_utf8(bytes[pos + 30..pos + 30 + name_len].to_vec()).unwrap();
            let data = bytes[pos + 30 + name_len..pos + 30 + name_len + size].to_vec();
            assert_eq!(
                crc32(&data),
                u32::from_le_bytes(bytes[pos + 14..pos + 18].try_into().unwrap())
            );
            out.push((name, data));
            pos += 30 + name_len + size;
        }
        out
    }

    #[test]
    fn xlsx_is_a_valid_package_with_typed_cells() {
        let out = generate(
            "xlsx",
            &json!({"sheets":[{"name":"銷售","rows":[["品項","數量","金額"],["蘋果",10,350],["香蕉",20,360],["合計",null,{"formula":"SUM(C2:C3)"}],["=cmd",true,null]]}]}),
        )
        .unwrap();
        let parts = unzip_names(&out.bytes);
        let names: Vec<&str> = parts.iter().map(|(n, _)| n.as_str()).collect();
        assert_eq!(
            names,
            [
                "[Content_Types].xml",
                "_rels/.rels",
                "xl/workbook.xml",
                "xl/_rels/workbook.xml.rels",
                "xl/worksheets/sheet1.xml"
            ]
        );
        let sheet = String::from_utf8(parts[4].1.clone()).unwrap();
        assert!(sheet.contains("蘋果") && sheet.contains("<v>350</v>"));
        assert!(sheet.contains("<f>SUM(C2:C3)</f>"));
        // A string starting with "=" stays text, never a formula.
        assert!(sheet.contains(">=cmd</t>") && !sheet.contains("<f>cmd</f>"));
        assert!(sheet.contains("t=\"b\"><v>1</v>"));
    }

    #[test]
    fn docx_and_pptx_packages_carry_the_content() {
        let doc = generate(
            "docx",
            &json!({"title":"季度報告","sections":[{"heading":"摘要","paragraphs":["營收成長 <10%> & 穩定"],
                "table":{"headers":["季","營收"],"rows":[["Q1",100],["Q2",120]]}}]}),
        )
        .unwrap();
        let parts = unzip_names(&doc.bytes);
        let document = parts
            .iter()
            .find(|(n, _)| n == "word/document.xml")
            .map(|(_, d)| String::from_utf8(d.clone()).unwrap())
            .unwrap();
        assert!(document.contains("季度報告") && document.contains("&lt;10%&gt; &amp;"));
        assert!(document.contains("TableGrid"));

        let deck = generate(
            "pptx",
            &json!({"slides":[{"title":"第一頁","bullets":["重點一","重點二"]},{"title":"第二頁","bullets":[]}]}),
        )
        .unwrap();
        let parts = unzip_names(&deck.bytes);
        let names: Vec<&str> = parts.iter().map(|(n, _)| n.as_str()).collect();
        assert!(names.contains(&"ppt/slides/slide2.xml"));
        assert!(names.contains(&"ppt/slideMasters/slideMaster1.xml"));
        let slide1 = parts
            .iter()
            .find(|(n, _)| n == "ppt/slides/slide1.xml")
            .map(|(_, d)| String::from_utf8(d.clone()).unwrap())
            .unwrap();
        assert!(slide1.contains("第一頁") && slide1.contains("重點二"));
    }

    #[test]
    fn pdf_pages_and_winansi_warning() {
        let out = generate(
            "pdf",
            &json!({"title":"Report","sections":[{"heading":"Summary","paragraphs":["Revenue grew (10%) \\ steadily."]}]}),
        )
        .unwrap();
        assert!(out.bytes.starts_with(b"%PDF-1.4"));
        assert!(out.warning.is_none());
        let text = String::from_utf8_lossy(&out.bytes);
        assert!(text.contains("/Count 1") && text.contains("Revenue grew \\(10%\\)"));

        let cjk = generate("pdf", &json!({"text":"中文內容"})).unwrap();
        assert!(cjk.warning.unwrap().contains("WinAnsi"));
    }

    #[test]
    fn html_report_escapes_and_charts() {
        let out = generate(
            "html",
            &json!({"title":"<script>alert(1)</script>",
                "chart":{"type":"bar","labels":["Q1","Q2"],"series":[{"name":"營收","values":[100,120]}]},
                "sections":[{"heading":"說明","paragraphs":["a & b"]}]}),
        )
        .unwrap();
        let page = String::from_utf8(out.bytes).unwrap();
        assert!(!page.contains("<script>alert"));
        assert!(page.contains("&lt;script&gt;") && page.contains("<svg") && page.contains("<rect"));
        assert!(page.contains("營收"));
    }

    #[test]
    fn rejects_bad_input() {
        assert!(generate("exe", &json!({})).is_err());
        assert!(generate("xlsx", &json!({})).is_err());
        assert!(generate("pptx", &json!({"slides":[]})).is_err());
        assert!(generate("html", &json!({"chart":{"labels":[],"series":[]}})).is_err());
    }
}
