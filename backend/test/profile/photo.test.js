import test from 'node:test';
import assert from 'node:assert/strict';
import { imageKind } from '../../src/modules/profile/routes.js';

const png = Buffer.concat([Buffer.from([0x89]), Buffer.from('PNG\r\n\x1a\n'), Buffer.alloc(20)]);
const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]);
const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(10)]);

test('a profile photo is recognised by its bytes, not its name', () => {
  assert.equal(imageKind(png)?.mime, 'image/png');
  assert.equal(imageKind(jpg)?.mime, 'image/jpeg');
  assert.equal(imageKind(webp)?.mime, 'image/webp');
  /* A script or a document renamed to .jpg is refused. */
  assert.equal(imageKind(Buffer.from('<?php echo 1; ?> padding padding')), null);
  assert.equal(imageKind(Buffer.from('%PDF-1.7 padding padding padding')), null);
  assert.equal(imageKind(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">')), null);
  assert.equal(imageKind(Buffer.alloc(4)), null);
  assert.equal(imageKind(undefined), null);
});
