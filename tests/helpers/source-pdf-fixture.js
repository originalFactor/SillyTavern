export function createSourcePdfFixture({ pages = ['First PDF page', 'Second PDF page'] } = {}) {
    const name = 'source-two-page.pdf';
    const fontId = pages.length + 3;
    const streams = pages.map(text => `BT /F1 18 Tf 72 720 Td (${text.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)')}) Tj ET\n`);
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        `<< /Type /Pages /Kids [${pages.map((_, index) => `${index + 3} 0 R`).join(' ')}] /Count ${pages.length} >>`,
        ...pages.map((_, index) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${fontId + index + 1} 0 R >>`),
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
        ...streams.map(stream => `<< /Length ${Buffer.byteLength(stream, 'ascii')} >>\nstream\n${stream}endstream`),
    ];
    let document = '%PDF-1.4\n';
    const offsets = [0];
    for (const [index, object] of objects.entries()) {
        offsets.push(Buffer.byteLength(document, 'ascii'));
        document += `${index + 1} 0 obj\n${object}\nendobj\n`;
    }
    const xref = Buffer.byteLength(document, 'ascii');
    document += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
    document += offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
    document += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    const bytes = Buffer.from(document, 'ascii');
    return { name, base64: bytes.toString('base64'), size: bytes.length, pages: pages.length, expected: pages.join('\n') };
}
