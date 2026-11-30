import assert from 'node:assert/strict';
import { test } from 'node:test';
import { statementAttachmentHref, statementDownloadTarget, statementImageAttachmentName, sanitizeStatementHtml } from '@cwnupaa/proctor-shared';
import { attachmentDisposition } from '../src/lib/statement-download';

test('Hydro, relative and HTTP download links retain filenames while ordinary links remain references', () => {
  for (const href of ['file://data.zip', 'data.zip', './data.zip', '/d/Problems/p/42/file/data.zip', 'https://judge.example.test/d/Problems/p/42/file/data.zip']) {
    assert.deepEqual(statementDownloadTarget(href), { name: 'data.zip' });
  }
  assert.deepEqual(statementDownloadTarget('file://%E6%A0%B7%E4%BE%8B%20%E6%95%B0%E6%8D%AE.zip'), { name: '样例 数据.zip' });
  const url = 'https://storage.example.test/download/data.zip?signature=value';
  assert.deepEqual(statementDownloadTarget(url), { name: 'data.zip', url });
  for (const href of ['#input', 'https://example.test/help', '/contest/problems/42', 'mailto:test@example.test', 'javascript:alert(1)', 'file:///etc/passwd', 'file://%2Fetc%2Fpasswd', '//evil.example.test/file.zip', 'file://..', 'file://bad%00.zip']) assert.equal(statementDownloadTarget(href), null);
});

test('HTML and Markdown attachment links can be rewritten before URL sanitization without enabling executable schemes', () => {
  const safe = sanitizeStatementHtml('<a href="file://data.zip" onclick="steal()">下载</a><a href="javascript:alert(1)">坏链接</a>', {
    rewriteLinkUrl: href => statementAttachmentHref(href, '42'),
  });
  assert.match(safe, /href="\/api\/problems\/42\/file\/data.zip\?download=1"/);
  assert.doesNotMatch(safe, /file:|javascript:|onclick/);
  assert.match(attachmentDisposition('样例 数据.zip'), /filename\*=UTF-8''/);
  assert.doesNotMatch(attachmentDisposition('a\r\nb.zip'), /[\r\n]/);
});

test('legacy Hydro image URLs and relative paths identify the same imported attachment', () => {
  for (const source of ['file://figure.svg', './figure.svg', '/d/Problems/p/42/file/figure.svg', 'https://judge.example.test/d/Problems/p/42/file/figure.svg']) {
    assert.equal(statementImageAttachmentName(source), 'figure.svg');
  }
  for (const source of ['https://example.test/images/figure.svg', '//example.test/figure.svg', 'data:image/png;base64,AAAA', 'blob:fixture']) {
    assert.equal(statementImageAttachmentName(source), '');
  }
});
