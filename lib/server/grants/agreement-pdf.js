// ============================================================================
// PDF of an accepted grant agreement, attached to the signer's confirmation
// email (agreements.js#sendConfirmation).
//
// Rendered from the acceptance's stored snapshot (the exact markdown that was
// hashed — the legally operative text), followed by a "Record of electronic
// acceptance" page: who accepted, when, from where, and the SHA-256
// fingerprints that let anyone check the text against the archived record.
//
// Uses pdfkit with the standard PDF fonts (Helvetica), so no font files are
// needed; those fonts cover Latin-1 text, and any other character is printed
// as "?" (the stored record and its hash keep the exact text).
// ============================================================================
import { marked } from 'marked';

const FONT = 'Helvetica', BOLD = 'Helvetica-Bold', OBLIQUE = 'Helvetica-Oblique',
      BOLD_OBLIQUE = 'Helvetica-BoldOblique', MONO = 'Courier';
const TEXT = '#222222', MUTED = '#666666', RULE = '#bbbbbb';

// Keep what the standard fonts can draw (WinAnsi): ASCII, Latin-1 and common
// typographic punctuation; anything else becomes "?".
const WIN_ANSI_EXTRA = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
const printable = s => String(s == null ? '' : s).replace(/[\t]/g, ' ').replace(/[^\n\x20-\x7E\xA0-\xFF]/g,
    ch => WIN_ANSI_EXTRA.includes(ch) ? ch : '?');

const decode = s => String(s).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'");

// Flatten inline tokens into styled runs.
function runs(tokens, style = {}) {
    const out = [];
    for (const t of tokens || []) {
        if (t.type === 'strong') out.push(...runs(t.tokens, { ...style, bold: true }));
        else if (t.type === 'em') out.push(...runs(t.tokens, { ...style, italic: true }));
        else if (t.type === 'codespan') out.push({ text: decode(t.text), ...style, mono: true });
        else if (t.type === 'br') out.push({ text: '\n', ...style });
        else if (t.type === 'link') out.push(...runs(t.tokens, style));
        else if (t.tokens) out.push(...runs(t.tokens, style));
        else out.push({ text: decode(t.text != null ? t.text : t.raw || ''), ...style });
    }
    return out;
}

const fontFor = r => r.mono ? MONO : r.bold && r.italic ? BOLD_OBLIQUE : r.bold ? BOLD : r.italic ? OBLIQUE : FONT;

function writeRuns(doc, rs, { size = 10.5, indent = 0, color = TEXT, lineGap = 2.5 } = {}) {
    const width = doc.page.width - doc.page.margins.left - doc.page.margins.right - indent;
    const x = doc.page.margins.left + indent;
    // Split into lines at hard breaks: pdfkit ignores a lone "\n" inside a
    // chain of continued text, so each line is written as its own chain.
    const lines = [[]];
    for (const r of rs) {
        String(r.text).split('\n').forEach((piece, i) => {
            if (i > 0) lines.push([]);
            if (piece) lines[lines.length - 1].push({ ...r, text: piece });
        });
    }
    for (const line of lines) {
        const list = line.length ? line : [{ text: ' ' }];
        list.forEach((r, i) => {
            doc.font(fontFor(r)).fontSize(size).fillColor(color);
            const opts = { continued: i < list.length - 1, lineGap, width };
            if (i === 0) doc.text(printable(r.text), x, doc.y, opts);
            else doc.text(printable(r.text), opts);
        });
    }
}

function renderBlocks(doc, tokens, indent = 0) {
    for (const t of tokens) {
        switch (t.type) {
            case 'heading': {
                const size = t.depth === 1 ? 17 : t.depth === 2 ? 12.5 : 11;
                // Keep a heading with what follows it; keep the Acceptance section
                // (statement + signature block) together on one page.
                const need = /^acceptance$/i.test(t.text.trim()) ? 240 : t.depth <= 2 ? 120 : 70;
                if (doc.y + need > doc.page.height - doc.page.margins.bottom) doc.addPage();
                doc.moveDown(t.depth === 1 ? 0.2 : 0.6);
                writeRuns(doc, runs(t.tokens, { bold: true }), { size, indent });
                doc.moveDown(0.35);
                break;
            }
            case 'paragraph':
                writeRuns(doc, runs(t.tokens), { indent });
                doc.moveDown(0.55);
                break;
            case 'list':
                t.items.forEach((item, i) => {
                    const marker = t.ordered ? ((t.start || 1) + i) + '.' : '•';
                    const inline = item.tokens.filter(x => x.type === 'text' || x.type === 'paragraph')
                        .flatMap(x => runs(x.tokens || [{ type: 'text', text: x.text }]));
                    const y = doc.y;
                    doc.font(FONT).fontSize(10.5).fillColor(TEXT)
                        .text(marker, doc.page.margins.left + indent, y, { width: 18, lineBreak: false });
                    doc.y = y;
                    writeRuns(doc, inline, { indent: indent + 18 });
                    const nested = item.tokens.filter(x => x.type === 'list');
                    if (nested.length) renderBlocks(doc, nested, indent + 18);
                    doc.moveDown(0.25);
                });
                doc.moveDown(0.3);
                break;
            case 'blockquote':
                renderBlocks(doc, t.tokens, indent + 18);
                break;
            case 'hr': {
                const y = doc.y + 4;
                doc.moveTo(doc.page.margins.left, y).lineTo(doc.page.width - doc.page.margins.right, y)
                    .lineWidth(0.6).strokeColor(RULE).stroke();
                doc.y = y + 10;
                break;
            }
            case 'code':
                writeRuns(doc, [{ text: t.text, mono: true }], { size: 9, indent });
                doc.moveDown(0.5);
                break;
            case 'table':
                [t.header, ...t.rows].forEach(row => {
                    writeRuns(doc, row.flatMap((c, i) => [...(i ? [{ text: '  |  ' }] : []), ...runs(c.tokens)]), { indent });
                });
                doc.moveDown(0.5);
                break;
            case 'space':
                break;
            default:
                if (t.text) { writeRuns(doc, [{ text: t.text }], { indent }); doc.moveDown(0.5); }
        }
    }
}

function field(doc, label, value, { mono = false } = {}) {
    doc.font(BOLD).fontSize(9.5).fillColor(MUTED).text(label, { lineGap: 1 });
    doc.font(mono ? MONO : FONT).fontSize(mono ? 9 : 10.5).fillColor(TEXT)
        .text(printable(value == null || value === '' ? '—' : String(value)), { lineGap: 2 });
    doc.moveDown(0.45);
}

/**
 * Build the PDF. `record` is the stored acceptance row (snapshot, hashes,
 * signer, timestamp, …); `versionLabel` is the agreement version's label.
 * Resolves to a Buffer.
 */
export async function agreementPdf(record, { versionLabel } = {}) {
    const { default: PDFDocument } = await import('pdfkit');
    const doc = new PDFDocument({
        size: 'LETTER', margins: { top: 60, bottom: 66, left: 64, right: 64 }, bufferPages: true,
        info: { Title: 'Grant Agreement — ' + printable(record.grantee_org_legal_name),
                Author: 'Ergatas', Subject: 'Accepted grant agreement ' + (versionLabel || ''),
                Keywords: 'record ' + record.record_id },
    });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    const done = new Promise((resolve, reject) => { doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });

    renderBlocks(doc, marked.lexer(record.agreement_document_snapshot || '', { breaks: true }));

    // ---- record of electronic acceptance ----
    doc.addPage();
    writeRuns(doc, [{ text: 'Record of electronic acceptance', bold: true }], { size: 15 });
    doc.moveDown(0.3);
    writeRuns(doc, [{ text: 'The agreement on the preceding pages was accepted electronically, as recorded below. ' +
        'The record is kept unalterable by Ergatas and in a write-once archive.' }], { size: 10, color: MUTED });
    doc.moveDown(0.8);
    field(doc, 'Organization', record.grantee_org_legal_name + (record.grantee_country ? ' (' + record.grantee_country + ')' : ''));
    field(doc, 'Accepted by', [record.signer_full_name, record.signer_title].filter(Boolean).join(', '));
    field(doc, 'Signer email', record.signer_email + (record.email_verified ? ' (verified)' : ''));
    field(doc, 'Signature', 'Typed name: ' + (record.typed_signature || record.signer_full_name));
    field(doc, 'Accepted at (UTC)', record.timestamp_utc);
    field(doc, 'Agreement version', versionLabel || record.agreement_version_id);
    field(doc, 'Account', [record.submitter_name, record.submitter_email].filter(Boolean).join(' — ') +
        ' (login id ' + record.submitter_external_user_id + ')');
    field(doc, 'IP address / browser', [record.ip_address, record.user_agent].filter(Boolean).join(' — '));
    field(doc, 'Affirmed (checked boxes)', (record.assent_checkbox_text || []).map(t => '[x] ' + t).join('\n'));
    field(doc, 'Reference (record id)', record.record_id, { mono: true });
    field(doc, 'Agreement text SHA-256', record.agreement_document_hash, { mono: true });
    field(doc, 'Acceptance record SHA-256', record.content_hash, { mono: true });
    doc.moveDown(0.4);
    writeRuns(doc, [{ text: 'To verify: the SHA-256 hash of the agreement text (UTF-8) equals the agreement text hash ' +
        'above, and the same values appear in the confirmation email and in the archived record.' }],
        { size: 9, color: MUTED });

    // ---- footer on every page ----
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        // Text below the bottom margin makes pdfkit start a new page; lift the
        // margin while drawing the footer, then put it back.
        const bottom = doc.page.margins.bottom;
        doc.page.margins.bottom = 0;
        const y = doc.page.height - bottom + 24;
        doc.font(FONT).fontSize(8).fillColor(MUTED).text(
            printable('Grant Agreement — ' + record.grantee_org_legal_name + ' — ' + (versionLabel || '') +
                '   ·   Ref ' + String(record.record_id).slice(0, 8) + '   ·   Page ' + (i + 1) + ' of ' + range.count),
            doc.page.margins.left, y,
            { width: doc.page.width - doc.page.margins.left - doc.page.margins.right, align: 'center', lineBreak: false });
        doc.page.margins.bottom = bottom;
    }
    doc.end();
    return done;
}

/** A file name for the attachment, e.g. Grant-Agreement-Hope-Clinic-Kenya-v1.0.pdf */
export function agreementPdfName(record, versionLabel) {
    const slug = s => String(s || '').normalize('NFKD').replace(/[^\w.-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
    return 'Grant-Agreement-' + slug(record.grantee_org_legal_name) + (versionLabel ? '-' + slug(versionLabel) : '') + '.pdf';
}
