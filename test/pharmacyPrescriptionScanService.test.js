'use strict';

const { MAX_PRESCRIPTION_SCAN_BYTES, scanFileDetails } = require('../services/pharmacyPrescriptionScanService');

describe('pharmacy prescription scan validation', () => {
  it('detects PDF, PNG, and JPEG content and hashes the bytes', () => {
    const files = [
      { name: 'rx.pdf', content: Buffer.from('%PDF-1.7 test') , mime: 'application/pdf' },
      { name: 'rx.png', content: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]), mime: 'image/png' },
      { name: 'rx.jpg', content: Buffer.from([0xff, 0xd8, 0xff, 0x01, 0x00]), mime: 'image/jpeg' },
    ];
    for (const file of files) {
      const result = scanFileDetails({ originalname: file.name, buffer: file.content });
      expect(result).toMatchObject({ fileName: file.name, mimeType: file.mime, fileSize: file.content.length });
      expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(result.content).toEqual(file.content);
    }
  });

  it('rejects invalid content and files larger than 10 MB', () => {
    expect(() => scanFileDetails({ originalname: 'rx.pdf', buffer: Buffer.from('not a scan') }))
      .toThrow(expect.objectContaining({ code: 'PHARMACY_PRESCRIPTION_SCAN_INVALID' }));
    expect(() => scanFileDetails({ originalname: 'large.pdf', buffer: Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(MAX_PRESCRIPTION_SCAN_BYTES)]) }))
      .toThrow(expect.objectContaining({ code: 'PHARMACY_PRESCRIPTION_SCAN_TOO_LARGE' }));
  });

  it('sanitizes supplied file names before storing metadata', () => {
    const result = scanFileDetails({ originalname: '..\\private\nrx.pdf', buffer: Buffer.from('%PDF-1.7') });
    expect(result.fileName).toBe('private_rx.pdf');
  });
});
