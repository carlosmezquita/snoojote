import { expect, spyOn, test } from 'bun:test';
import { createCanvas, loadImage } from 'canvas';
import captcha, { CAPTCHA_CHARACTERS } from '../src/features/moderation/services/CaptchaService.js';

test('renders a full-sized, distinct glyph for every CAPTCHA character in the PNG', async () => {
    const random = spyOn(Math, 'random').mockReturnValue(0.5);
    try {
        const glyphs = new Set<string>();
        const challengeLength = 5;
        for (let offset = 0; offset < CAPTCHA_CHARACTERS.length; offset += challengeLength) {
            const text = CAPTCHA_CHARACTERS.slice(offset, offset + challengeLength);
            const png = await captcha.drawCaptchaImage(text.padEnd(challengeLength, text[0]));
            const image = await loadImage(png);
            expect([image.width, image.height]).toEqual([400, 150]);
            const ctx = createCanvas(image.width, image.height).getContext('2d');
            ctx.drawImage(image, 0, 0);

            const slotWidth = 48;
            const firstSlot = (image.width - challengeLength * slotWidth) / 2;
            for (let index = 0; index < text.length; index++) {
                const slot = ctx.getImageData(
                    firstSlot + index * slotWidth,
                    0,
                    slotWidth,
                    image.height,
                );
                const rows: string[] = [];
                let left = slotWidth;
                let right = -1;
                for (let y = 0; y < slot.height; y++) {
                    let row = '';
                    for (let x = 0; x < slot.width; x++) {
                        const pixel = (y * slot.width + x) * 4;
                        const white =
                            slot.data[pixel] >= 240 &&
                            slot.data[pixel + 1] >= 240 &&
                            slot.data[pixel + 2] >= 240;
                        row += white ? '#' : '.';
                        if (white) {
                            left = Math.min(left, x);
                            right = Math.max(right, x);
                        }
                    }
                    if (row.includes('#')) rows.push(row);
                }

                expect(rows.length, text[index]).toBeGreaterThanOrEqual(35);
                expect(right - left + 1, text[index]).toBeGreaterThanOrEqual(20);
                const glyph = rows.map((row) => row.slice(left, right + 1)).join('\n');
                expect(glyphs.has(glyph), text[index]).toBe(false);
                glyphs.add(glyph);
            }
        }
    } finally {
        random.mockRestore();
    }
});
