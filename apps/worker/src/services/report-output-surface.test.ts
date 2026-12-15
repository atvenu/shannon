import assert from 'node:assert/strict';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  ASSEMBLED_REPORT_FILENAME,
  ASSEMBLED_REPORT_PDF_FILENAME,
  FINAL_REPORT_MD_FILENAME,
  FINAL_REPORT_PDF_FILENAME,
  SARIF_FILENAME,
} from '../paths.js';
import type { ActivityLogger } from '../types/activity-logger.js';
import { surfaceReportOutputs } from './report-output-surface.js';

const silentLogger: ActivityLogger = { info() {}, warn() {}, error() {} };

async function deliverablesWithAllReports(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'deliverables-'));
  await writeFile(path.join(dir, ASSEMBLED_REPORT_FILENAME), '# report');
  await writeFile(path.join(dir, ASSEMBLED_REPORT_PDF_FILENAME), '%PDF');
  await writeFile(path.join(dir, SARIF_FILENAME), '{}');
  return dir;
}

test('prefixes every surfaced report with the file name prefix', async () => {
  const deliverablesDir = await deliverablesWithAllReports();
  const customerDir = await mkdtemp(path.join(os.tmpdir(), 'customer-'));

  const result = await surfaceReportOutputs({
    deliverablesDir,
    customerDir,
    logger: silentLogger,
    fileNamePrefix: 'acme-admin-2026-01-15',
  });

  const expected = [
    `acme-admin-2026-01-15-${FINAL_REPORT_MD_FILENAME}`,
    `acme-admin-2026-01-15-${FINAL_REPORT_PDF_FILENAME}`,
    `acme-admin-2026-01-15-${SARIF_FILENAME}`,
  ];
  assert.deepEqual([...result.surfaced].sort(), [...expected].sort());
  assert.deepEqual((await readdir(customerDir)).sort(), [...expected].sort());
});

test('keeps the standard report names without a prefix', async () => {
  const deliverablesDir = await deliverablesWithAllReports();
  const customerDir = await mkdtemp(path.join(os.tmpdir(), 'customer-'));

  await surfaceReportOutputs({ deliverablesDir, customerDir, logger: silentLogger });

  assert.deepEqual(
    (await readdir(customerDir)).sort(),
    [FINAL_REPORT_MD_FILENAME, FINAL_REPORT_PDF_FILENAME, SARIF_FILENAME].sort(),
  );
});

test('removes an unverifiable prefixed PDF and leaves other runs untouched', async () => {
  const deliverablesDir = await deliverablesWithAllReports();
  const customerDir = await mkdtemp(path.join(os.tmpdir(), 'customer-'));
  const stalePdf = `ws-a-${FINAL_REPORT_PDF_FILENAME}`;
  const otherRunPdf = `ws-b-${FINAL_REPORT_PDF_FILENAME}`;
  await writeFile(path.join(customerDir, stalePdf), '%PDF stale');
  await writeFile(path.join(customerDir, otherRunPdf), '%PDF other run');

  const result = await surfaceReportOutputs({
    deliverablesDir,
    customerDir,
    logger: silentLogger,
    fileNamePrefix: 'ws-a',
    pdfVerification: { canonicalReportSha256: 'unused', provenance: null },
  });

  assert.deepEqual(result.removedStale, [stalePdf]);
  const remaining = await readdir(customerDir);
  assert.ok(!remaining.includes(stalePdf));
  assert.ok(remaining.includes(otherRunPdf));
  assert.ok(remaining.includes(`ws-a-${FINAL_REPORT_MD_FILENAME}`));
});
