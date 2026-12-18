/**
 * Install assets: manifest, icon set and the `index.html` install links.
 *
 * The manifest is what makes an install a real standalone app instead of a
 * bookmark, so a wrong `start_url`, a missing icon or an absolute URL under the
 * GitHub Pages subpath (`/neoweb/`) breaks the install without any visible
 * error in the app. These tests pin the contract:
 *
 * - required manifest fields, no version/orientation/screenshots;
 * - every icon is a real PNG whose IHDR dimensions match its name and the
 *   manifest `sizes`, and a maskable 512 icon is present;
 * - the maskable art stays inside the 80 % safe circle and the canvas is
 *   full bleed, the Apple icon has no alpha channel, and the `any` icons keep
 *   the transparent rounded square;
 * - `index.html` links the manifest, the SVG favicon and the touch icon, and
 *   carries the standalone meta, all with relative URLs.
 *
 * A minimal PNG reader (signature, IHDR, IDAT, filters 0–4) keeps this a
 * zero-dependency test: the files are our own 8-bit non-interlaced PNGs.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const manifestPath = path.join(publicDir, 'manifest.webmanifest');
const indexPath = fileURLToPath(new URL('../index.html', import.meta.url));

const read = (relative) => readFileSync(path.join(publicDir, relative));
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const indexHtml = readFileSync(indexPath, 'utf8');

const BACKGROUND = [0x05, 0x05, 0x06];

/** Absolute or protocol-relative URL: never valid under the relative base. */
const isAbsoluteUrl = (value) =>
  /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i.test(value);

function assertRelative(value, what) {
  assert.equal(typeof value, 'string', `${what} must be a string`);
  assert.ok(value.length > 0, `${what} must not be empty`);
  assert.ok(!isAbsoluteUrl(value), `${what} must be relative, got ${value}`);
}

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/**
 * Decode an 8-bit PNG into rows of RGB/RGBA bytes.
 *
 * Throws on anything unexpected instead of guessing: our generator writes
 * non-interlaced, 8-bit, colour type 2 (RGB) or 6 (RGBA) files only.
 */
function decodePng(buffer, label) {
  assert.ok(
    buffer.subarray(0, 8).equals(PNG_SIGNATURE),
    `${label}: missing PNG signature`,
  );

  let offset = 8;
  let header;
  const data = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    const body = buffer.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === 'IHDR') {
      header = {
        width: body.readUInt32BE(0),
        height: body.readUInt32BE(4),
        bitDepth: body[8],
        colorType: body[9],
        compression: body[10],
        filter: body[11],
        interlace: body[12],
      };
    } else if (type === 'IDAT') {
      data.push(body);
    } else if (type === 'IEND') {
      break;
    }
  }

  assert.ok(header, `${label}: missing IHDR`);
  assert.equal(header.bitDepth, 8, `${label}: expected 8-bit pixels`);
  assert.equal(header.compression, 0, `${label}: unexpected compression`);
  assert.equal(header.filter, 0, `${label}: unexpected filter method`);
  assert.equal(header.interlace, 0, `${label}: unexpected interlacing`);

  const channels = header.colorType === 6 ? 4 : header.colorType === 2 ? 3 : 0;
  assert.ok(
    channels > 0,
    `${label}: unsupported colour type ${header.colorType} (expected 2 or 6)`,
  );

  const raw = inflateSync(Buffer.concat(data));
  const stride = header.width * channels;
  const pixels = Buffer.alloc(header.height * stride);
  let input = 0;
  for (let y = 0; y < header.height; y += 1) {
    const filter = raw[input];
    input += 1;
    const row = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? pixels[row + x - channels] : 0;
      const up = y > 0 ? pixels[row - stride + x] : 0;
      const upLeft = y > 0 && x >= channels ? pixels[row - stride + x - channels] : 0;
      let predictor = 0;
      if (filter === 1) predictor = left;
      else if (filter === 2) predictor = up;
      else if (filter === 3) predictor = Math.floor((left + up) / 2);
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      } else {
        assert.equal(filter, 0, `${label}: unknown scanline filter ${filter}`);
      }
      pixels[row + x] = (raw[input + x] + predictor) & 0xff;
    }
    input += stride;
  }

  return { ...header, channels, pixels };
}

/** Read one pixel as [r, g, b, a?]. */
function pixel(image, x, y) {
  const at = (y * image.width + x) * image.channels;
  const rgba = [...image.pixels.subarray(at, at + image.channels)];
  if (image.channels === 3) rgba.push(0xff);
  return rgba;
}

const icons = new Map(manifest.icons.map((icon) => [icon.src, icon]));

test('the manifest has the required install fields', () => {
  assert.equal(manifest.name, 'neoweb — Neo Geo in the browser');
  assert.equal(manifest.short_name, 'neoweb');
  assert.equal(
    manifest.description,
    'neoweb — a Neo Geo AES/MVS/CD emulator, powered by Geolith, that runs entirely in your browser.',
  );
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.theme_color, '#050506');
  assert.equal(manifest.background_color, '#050506');
});

test('the manifest keeps every URL relative', () => {
  assert.equal(manifest.start_url, '.');
  assert.equal(manifest.scope, '.');
  for (const icon of manifest.icons) assertRelative(icon.src, `icon ${icon.src}`);
});

test('the manifest carries no version, orientation or screenshots', () => {
  for (const key of ['version', 'orientation', 'screenshots']) {
    assert.equal(key in manifest, false, `manifest must not set ${key}`);
  }
});

test('every manifest icon is a real PNG of the declared size', () => {
  assert.ok(manifest.icons.length >= 3, 'expected at least three icons');
  for (const icon of manifest.icons) {
    assert.equal(icon.type, 'image/png', `${icon.src}: type`);
    assert.match(icon.sizes, /^\d+x\d+$/, `${icon.src}: sizes`);

    const buffer = read(icon.src);
    const image = decodePng(buffer, icon.src);
    const [width, height] = icon.sizes.split('x').map(Number);
    assert.equal(
      `${image.width}x${image.height}`,
      icon.sizes,
      `${icon.src}: IHDR does not match the manifest sizes`,
    );
    assert.equal(width, height, `${icon.src}: icons must be square`);
    assert.ok(
      icon.src.endsWith(`-${width}.png`),
      `${icon.src}: file name does not match the declared size`,
    );
  }
});

test('a 512 maskable icon is present and inside the safe circle', () => {
  const maskable = manifest.icons.filter((icon) =>
    (icon.purpose ?? '').includes('maskable'),
  );
  assert.equal(maskable.length, 1, 'expected exactly one maskable icon');
  assert.equal(maskable[0].sizes, '512x512');

  const image = decodePng(read(maskable[0].src), maskable[0].src);
  const centre = image.width / 2;
  const safeRadius = 0.4 * image.width;

  // Full bleed: the outer ring must be background, not transparent or white.
  for (let x = 0; x < image.width; x += 1) {
    for (const y of [0, image.height - 1]) {
      assert.deepEqual(
        pixel(image, x, y).slice(0, 3),
        BACKGROUND,
        `${maskable[0].src}: row ${y} is not the background colour`,
      );
    }
  }
  for (let y = 0; y < image.height; y += 1) {
    for (const x of [0, image.width - 1]) {
      assert.deepEqual(
        pixel(image, x, y).slice(0, 3),
        BACKGROUND,
        `${maskable[0].src}: column ${x} is not the background colour`,
      );
    }
  }

  // Every non-background pixel must sit inside the 80 % safe circle, or a
  // launcher mask can cut part of the mark off. Count the mark's colours in the
  // same pass: the ring and safe-circle checks alone pass on an all-background
  // image, so a blank regeneration must still fail here.
  //
  // The joystick's white shaft is a small part of the art: the current maskable
  // icon measures 1.14 % white, 4.81 % gold ball, 5.91 % base slab and 2.41 %
  // rim. The bounds sit well below those numbers and an all-background image
  // still fails every one of them.
  const INK = [0xf4, 0xf4, 0xf6].join();
  const ACCENT = [0xf0, 0xb2, 0x1a].join();
  const BASE = [0x1d, 0x1d, 0x25].join();
  const RIM = [0x3a, 0x3a, 0x48].join();
  let inkPixels = 0;
  let accentPixels = 0;
  let basePixels = 0;
  let rimPixels = 0;
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      const [r, g, b] = pixel(image, x, y);
      if (r === BACKGROUND[0] && g === BACKGROUND[1] && b === BACKGROUND[2]) {
        continue;
      }
      const colour = [r, g, b].join();
      if (colour === INK) inkPixels += 1;
      else if (colour === ACCENT) accentPixels += 1;
      else if (colour === BASE) basePixels += 1;
      else if (colour === RIM) rimPixels += 1;
      const distance = Math.hypot(x + 0.5 - centre, y + 0.5 - centre);
      assert.ok(
        distance <= safeRadius,
        `${maskable[0].src}: art pixel (${x}, ${y}) is ${distance.toFixed(
          1,
        )} px from the centre, outside the ${safeRadius} px safe circle`,
      );
    }
  }

  const total = image.width * image.height;
  assert.ok(
    inkPixels > total * 0.004,
    `${maskable[0].src}: only ${inkPixels} of ${total} pixels are the white shaft — the icon looks blank`,
  );
  assert.ok(
    accentPixels > total * 0.015,
    `${maskable[0].src}: only ${accentPixels} of ${total} pixels are the gold ball`,
  );
  assert.ok(
    basePixels > total * 0.02,
    `${maskable[0].src}: only ${basePixels} of ${total} pixels are the base slab`,
  );
  assert.ok(
    rimPixels > total * 0.005,
    `${maskable[0].src}: only ${rimPixels} of ${total} pixels are the base rim`,
  );
});

test('the Apple touch icon is square and opaque', () => {
  const touch = manifest.icons.find((icon) =>
    icon.src.includes('apple-touch-icon'),
  );
  // The touch icon is linked from index.html, not from the manifest.
  assert.equal(touch, undefined, 'the touch icon is not a manifest icon');

  const buffer = read('icons/apple-touch-icon-180.png');
  const image = decodePng(buffer, 'apple-touch-icon-180.png');
  assert.equal(image.width, 180);
  assert.equal(image.height, 180);
  assert.equal(
    image.colorType,
    2,
    'the Apple touch icon must not carry an alpha channel',
  );

  // iOS applies its own rounded mask: no transparent corners, full bleed.
  for (const [x, y] of [
    [0, 0],
    [179, 0],
    [0, 179],
    [179, 179],
  ]) {
    assert.deepEqual(
      pixel(image, x, y),
      [...BACKGROUND, 0xff],
      `Apple icon corner (${x}, ${y}) is not the background colour`,
    );
  }

  // The mark itself must be there: background, shaft white, gold ball, base and
  // rim in one image.
  const colours = new Set();
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      colours.add(pixel(image, x, y).join());
    }
  }
  for (const [name, rgb] of [
    ['background', BACKGROUND],
    ['white', [0xf4, 0xf4, 0xf6]],
    ['gold', [0xf0, 0xb2, 0x1a]],
    ['base', [0x1d, 0x1d, 0x25]],
    ['rim', [0x3a, 0x3a, 0x48]],
  ]) {
    assert.ok(
      colours.has([...rgb, 0xff].join()),
      `the Apple icon has no ${name} pixels`,
    );
  }
});

test('the rounded any icons keep transparent corners', () => {
  for (const size of [192, 512]) {
    const src = `icons/icon-${size}.png`;
    assert.ok(icons.has(src), `manifest is missing ${src}`);
    const image = decodePng(read(src), src);
    assert.equal(image.channels, 4, `${src}: expected an alpha channel`);
    for (const [x, y] of [
      [0, 0],
      [size - 1, 0],
      [0, size - 1],
      [size - 1, size - 1],
    ]) {
      assert.equal(
        pixel(image, x, y)[3],
        0,
        `${src}: corner (${x}, ${y}) must be transparent outside the rounded square`,
      );
    }
    // Middle of the white shaft, opaque white: the mark is actually drawn.
    const x = Math.floor(size * 0.5);
    const y = Math.floor(size * 0.53);
    assert.deepEqual(
      pixel(image, x, y),
      [0xf4, 0xf4, 0xf6, 0xff],
      `${src}: expected the white shaft at (${x}, ${y})`,
    );
  }
});

test('icon.svg is the vector source of the mark', () => {
  const svg = read('icons/icon.svg').toString('utf8');
  assert.match(svg, /<svg[^>]*viewBox="0 0 512 512"/);
  assert.match(svg, /fill="#050506"/, 'missing the background colour');
  assert.match(svg, /fill="#f4f4f6"/, 'missing the white shaft');
  assert.match(svg, /fill="#f0b21a"/, 'missing the gold ball');
  assert.match(svg, /fill="#1d1d25"/, 'missing the base slab');
  assert.match(svg, /fill="#3a3a48"/, 'missing the base rim');
  // No fonts, no embedded rasters, no gradients: the mark stays flat shapes.
  assert.doesNotMatch(svg, /<text\b|font-family|<image\b|Gradient/i);
});

/** Attributes of every `<link>`/`<meta>` tag in index.html. */
const attributesOf = (tag) => {
  const attributes = {};
  for (const [, name, value] of tag.matchAll(/([\w-]+)="([^"]*)"/g)) {
    attributes[name] = value;
  }
  return attributes;
};

const headLinks = [...indexHtml.matchAll(/<link\b[^>]*>/g)].map(([tag]) =>
  attributesOf(tag),
);
const headMetas = [...indexHtml.matchAll(/<meta\b[^>]*>/g)].map(([tag]) =>
  attributesOf(tag),
);

/** Content of a `<meta name="…">` tag, or undefined. */
const metaContent = (name) =>
  headMetas.find((meta) => meta.name === name)?.content;

test('index.html links the manifest, the favicon and the touch icon', () => {
  const manifestLink = headLinks.find((link) => link.rel === 'manifest');
  assert.ok(manifestLink, 'index.html has no manifest link');
  assert.equal(manifestLink.href, './manifest.webmanifest');

  const svgIcon = headLinks.find(
    (link) => link.rel === 'icon' && link.type === 'image/svg+xml',
  );
  assert.ok(svgIcon, 'index.html has no SVG favicon');
  assert.equal(svgIcon.href, './icons/icon.svg');

  const touchIcon = headLinks.find((link) => link.rel === 'apple-touch-icon');
  assert.ok(touchIcon, 'index.html has no apple-touch-icon');
  assert.equal(touchIcon.href, './icons/apple-touch-icon-180.png');

  for (const link of headLinks) {
    if (link.rel === 'manifest' || link.rel === 'apple-touch-icon' || link.rel === 'icon') {
      assertRelative(link.href, `<link rel="${link.rel}">`);
    }
  }
});

test('every linked install asset exists', () => {
  const linked = headLinks
    .filter((link) =>
      ['manifest', 'apple-touch-icon', 'icon'].includes(link.rel),
    )
    .map((link) => link.href.replace(/^\.\//, ''));
  assert.ok(linked.length >= 3, 'expected the icon, touch icon and manifest');
  for (const href of linked) {
    assert.ok(read(href).length > 0, `${href} is empty or missing`);
  }
});

test('index.html carries the standalone meta for iOS and Android', () => {
  assert.equal(metaContent('mobile-web-app-capable'), 'yes');
  assert.equal(metaContent('apple-mobile-web-app-capable'), 'yes');
  assert.equal(metaContent('apple-mobile-web-app-title'), 'neoweb');
  assert.equal(metaContent('apple-mobile-web-app-status-bar-style'), 'black');

  // The existing head stays: viewport, theme colour and description.
  assert.match(indexHtml, /viewport-fit=cover/);
  assert.equal(metaContent('theme-color'), manifest.theme_color);
  assert.equal(metaContent('description'), manifest.description);
});
